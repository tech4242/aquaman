/**
 * The other half of `aquaman move hermes` and `aquaman move openclaw`: once
 * the keys are in the vault, the host is pointed at the proxy the way its own
 * project expects. Hermes stores the settings itself (`hermes config set`),
 * OpenClaw applies the change itself (`openclaw config patch`), and each has
 * aquaman's plugin from its own catalog. Nothing here opens or writes a
 * host's `.env`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getConfigDir, loadConfig } from '../core/index.js';
import { findOnPath, helperEnv } from '../core/credentials/vault-cli.js';
import { createHermesIntegration, detectHermes } from '../hermes/integration.js';
import { hermesConfigSetWritesEnv, hermesProfileArgs, HERMES_CONFIG_SET_ENV_MIN } from '../hermes/config-writer.js';
import { applyOpenClawPatch, configHasIncludes, configMergePatch, openclawConfigReadOnly, openclawPaths, openclawProfileArgs } from '../openclaw/config-file.js';
import { pluginInstallNeedsCapabilityConsent } from '../openclaw/integration.js';
import { supportsSecretRefIntegrations, wireSecretRefProviders } from '../openclaw/secretref.js';
import { wireChannelRouting } from '../openclaw/channel-routing.js';
import { decideResolverCommand, resolverCommandDeps } from '../openclaw/resolver-command.js';
import { isVendorAddress, VENDOR_ADDRESS } from '../move/openclaw-routes.js';
import type { HostName } from '../move/hosts.js';

export type HostStep = { ok: true; note?: string } | { ok: false; error: string; fix?: string };

/** The host's own command that installs aquaman's plugin from the host's catalog. */
export function pluginInstall(host: HostName, profile?: string, version?: string | null): string[] {
  return host === 'hermes'
    ? ['hermes', ...hermesProfileArgs(profile), 'plugins', 'install', 'aquaman', '--enable']
    : ['openclaw', ...openclawProfileArgs(profile), 'plugins', 'install', pluginInstallNeedsCapabilityConsent(version) ? 'clawhub:aquaman-plugin' : 'aquaman-plugin'];
}

function openclawVersion(): string | null {
  if (process.env['AQUAMAN_OPENCLAW_VERSION']) return process.env['AQUAMAN_OPENCLAW_VERSION'];
  try {
    return execFileSync('openclaw', ['--version'], { stdio: 'pipe', encoding: 'utf-8', timeout: 20_000, env: helperEnv(process.env, 'openclaw') }).trim().split('\n').pop()!.trim();
  } catch { return null; }
}

const pluginDir = (profile?: string): string => path.join(openclawPaths(profile).stateDir, 'extensions', 'aquaman-plugin');

/** The file the host keeps its settings in, as the host has it in this terminal. */
export async function hostFile(host: HostName, profile?: string): Promise<string> {
  if (host === 'openclaw') return openclawPaths(profile).configPath;
  return createHermesIntegration({ port: 0, token: '', services: [], config: loadConfig().hermes }).resolveEnvPath(profile);
}

/** Whether the host can be pointed at the proxy at all. Asked before a person is, so that no yes is for a move that cannot finish. */
export async function hostReady(host: HostName, profile?: string): Promise<HostStep> {
  if (host === 'hermes') {
    const info = await detectHermes(loadConfig().hermes?.binaryPath || 'hermes');
    if (!info.installed) return { ok: false, error: 'The hermes program did not start, and only Hermes changes its settings', fix: 'See that `hermes --version` works, then run this again' };
    if (!hermesConfigSetWritesEnv(info.version)) return { ok: false, error: `Hermes ${info.version} cannot store these settings itself`, fix: `Update Hermes to ${HERMES_CONFIG_SET_ENV_MIN} or later` };
    return { ok: true };
  }
  if (!findOnPath('openclaw')) return { ok: false, error: 'There is no openclaw program on your PATH, and only OpenClaw changes its settings' };
  const version = openclawVersion();
  if (!supportsSecretRefIntegrations(version)) return { ok: false, error: `OpenClaw ${version ?? 'of an unknown version'} cannot take a key by reference`, fix: 'Update OpenClaw to 2026.6.5 or later' };
  const readOnly = openclawConfigReadOnly();
  if (readOnly) return { ok: false, error: `${readOnly} is set, so OpenClaw's settings are managed elsewhere` };
  let config: unknown;
  try { config = JSON.parse(fs.readFileSync(openclawPaths(profile).configPath, 'utf-8')); } catch { return { ok: false, error: 'openclaw.json is not there, or cannot be read as it is', fix: 'Run: openclaw doctor --fix' }; }
  if (configHasIncludes(config)) return { ok: false, error: 'openclaw.json is made of several files, and aquaman sees only the first' };
  if (!fs.existsSync(pluginDir(profile))) return { ok: false, error: 'OpenClaw needs aquaman\'s plugin first', fix: `Run: ${pluginInstall('openclaw', profile, version).join(' ')}` };
  return { ok: true };
}

/** Points the host at the proxy for these services, whose keys the vault holds. */
export async function wireHost(host: HostName, services: string[], profile?: string): Promise<HostStep> {
  const config = loadConfig();
  const loopback = config.loopback;
  if (!loopback?.enabled || !loopback.token) return { ok: false, error: 'The address the host sends its requests to is not switched on', fix: 'aquaman start' };
  const at = loopback.host || '127.0.0.1';
  if (host === 'hermes') {
    const hermes = createHermesIntegration({ port: loopback.port, token: loopback.token, host: at, services, config: config.hermes });
    // The keys it holds were stored in the vault and read back a moment ago, so they may be replaced.
    const r = await hermes.applyConfiguration(hermes.configureHermes(), { profile, replaceKeys: true });
    if (r.status === 'applied') return { ok: true };
    // The address is stored before the key, so a move that stopped in between left the real key pointed at the proxy.
    const back: boolean[] = [];
    if (r.status === 'failed') for (const s of services) {
      const [address, key] = [`${s.toUpperCase()}_BASE_URL`, `${s.toUpperCase()}_API_KEY`];
      if (r.set.includes(address) && !r.set.includes(key)) back.push(await hermes.setOne(address, VENDOR_ADDRESS[s]!, profile));
    }
    if (back.includes(false)) return { ok: false, error: `${r.status === 'failed' ? r.detail : ''} Its address points at aquaman already and could not be put back`, fix: 'aquaman hermes setup --replace-keys' };
    return { ok: false, error: r.status === 'failed' ? r.detail : 'Hermes did not store the settings', fix: 'aquaman hermes setup --replace-keys' };
  }
  const paths = openclawPaths(profile);
  let before: Record<string, any>;
  try { before = JSON.parse(fs.readFileSync(paths.configPath, 'utf-8')); } catch { return { ok: false, error: 'openclaw.json cannot be read any more' }; }
  const next = structuredClone(before);
  const origin = `http://${at}:${loopback.port}`;
  const providers = services.filter((s) => s !== 'telegram');
  // What stands there is the key that was moved and the vendor's own address: both are the proxy's to replace now.
  for (const s of providers) {
    const provider = next['models']?.providers?.[s];
    if (typeof provider?.apiKey === 'string') delete provider.apiKey;
    if (isVendorAddress(s, provider?.baseUrl)) delete provider.baseUrl;
  }
  if (isVendorAddress('telegram', next['channels']?.telegram?.apiRoot)) delete next['channels'].telegram.apiRoot;
  next['plugins'] ??= {};
  next['plugins'].entries ??= {};
  if (Array.isArray(next['plugins'].allow) && !next['plugins'].allow.includes('aquaman-plugin')) next['plugins'].allow.push('aquaman-plugin');
  const entry = next['plugins'].entries['aquaman-plugin'];
  const already: string[] = Array.isArray(entry?.config?.services) ? entry.config.services : [];
  next['plugins'].entries['aquaman-plugin'] = {
    ...entry, enabled: true,
    config: { ...entry?.config, backend: config.credentials.backend, services: [...new Set([...already, ...providers])] },
  };
  const resolver = decideResolverCommand(paths.stateDir, openclawVersion(), resolverCommandDeps(findOnPath('node') ?? process.execPath));
  if ('problem' in resolver) return { ok: false, error: resolver.problem, fix: resolver.fix };
  const wired = wireSecretRefProviders(next, providers, { loopbackOrigin: origin, ...(resolver.form === 'script' ? { resolverCommand: resolver.command } : {}) });
  if (wired.keptUserBaseUrl.length > 0) {
    return { ok: false, error: `OpenClaw sends ${wired.keptUserBaseUrl.join(' and ')} requests to an address of your own, so its settings were left as they are` };
  }
  if (services.includes('telegram')) {
    const routed = wireChannelRouting(next, { loopbackOrigin: origin, loopbackToken: loopback.token, tokenRef: true, hasVaultCredential: () => true });
    if (!routed.routedChannels.includes('telegram')) return { ok: false, error: 'The Telegram channel is set up in a way aquaman does not change (several accounts, a token file or a server of your own)' };
  }
  const w = await applyOpenClawPatch(configMergePatch(before, next), { patchDir: getConfigDir(), profile, binary: 'openclaw', current: before, configPath: paths.configPath });
  if (w.status === 'applied' || w.status === 'unchanged') return { ok: true, note: 'Restart the OpenClaw gateway so that it reads its new settings' };
  return { ok: false, error: w.status === 'failed' ? w.detail : 'OpenClaw did not take the change', fix: w.command };
}

/** Whether aquaman's plugin is there; for Hermes, by asking Hermes. */
export function pluginPresent(host: HostName, profile?: string): boolean {
  if (host === 'openclaw') return fs.existsSync(pluginDir(profile));
  try {
    const out = execFileSync(loadConfig().hermes?.binaryPath || 'hermes', [...hermesProfileArgs(profile), 'plugins', 'list'], { stdio: 'pipe', encoding: 'utf-8', timeout: 30_000, env: helperEnv(process.env, 'hermes') });
    return /\baquaman\b/.test(out);
  } catch { return false; }
}
