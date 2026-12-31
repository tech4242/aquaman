/**
 * Hermes integration (v0.13.0+)
 *
 * Detects a local Hermes install and wires it to the aquaman loopback
 * listener: provider base URLs and a placeholder key, stored as Hermes
 * environment settings. Hermes owns its `.env`, so the settings are stored by
 * running `hermes config set` and looked up with `hermes config get`, for the
 * profile Hermes selects or the one named, and aquaman neither edits nor reads
 * the file. Unlike the OpenClaw path there is
 * no in-process plugin doing fetch interception — Hermes is a foreign (Python)
 * host, so the contract is purely: loopback listener on the proxy side +
 * native env vars on the Hermes side. See config-writer.ts for the path/auth
 * rationale.
 */

import * as os from 'node:os';
import { spawn } from 'node:child_process';
import {
  HERMES_SUPPORTED_SERVICES,
  generateHermesEnv,
  formatHermesEnvForDisplay,
  formatHermesConfigSetCommands,
  getHermesEnvPath,
  hermesConfigGetArgs,
  hermesConfigSetArgs,
  hermesConfigSetWritesEnv,
  hermesEnvWiring,
  hermesProfileArgs,
  hermesRealKeysInEnv,
  hermesWiredServices,
  parseHermesConfigGet,
  type HermesStoredValue,
} from './config-writer.js';
import { isOurAddress, isVendorAddress } from '../move/openclaw-routes.js';
import type { HermesConfig } from '../core/index.js';
import { helperEnv } from '../core/credentials/vault-cli.js';

export interface HermesInfo {
  installed: boolean;
  /** `x.y.z`. Not there when Hermes does not know its own version, which it reads with git. */
  version?: string;
  /** What to call it in a message. */
  label?: string;
  path?: string;
}

export interface HermesIntegrationOptions {
  /** Loopback listener port the env vars should point at. */
  port: number;
  /** Loopback token used as the placeholder api_key. */
  token: string;
  /** Loopback host. Defaults to 127.0.0.1. */
  host?: string;
  /** Services to wire (only anthropic/openai are emitted today). */
  services: string[];
  /** Hermes integration config (configMethod, binaryPath). */
  config?: HermesConfig;
}

/**
 * What became of storing the settings in Hermes.
 *
 * `applied`: Hermes was asked for every setting afterwards and has each one.
 * `own` names the providers left alone, because Hermes sends their requests to
 * an address of the person's own (a local model, a gateway).
 * `manual`: nothing was run, and `commands` or `lines` is what a person does
 * instead (`not_installed`: no Hermes program; `old_hermes`: its
 * `config set` would put some settings in `config.yaml`).
 * `refused`: nothing was stored, because Hermes holds a real provider key that
 * `hermes config set` would replace.
 * `failed`: a Hermes command failed, Hermes could not be asked what it holds,
 * or a setting is not there afterwards.
 * Settings before the failing one are stored.
 */
export type HermesApplyResult =
  | { status: 'applied'; envPath: string; set: string[]; own: string[] }
  | { status: 'manual'; reason: 'not_installed' | 'old_hermes'; envPath: string; version?: string }
  | { status: 'refused'; envPath: string; realKeys: string[] }
  | { status: 'failed'; envPath: string; set: string[]; key?: string; detail: string };

/** One run of the Hermes program: exit code and what it printed, never thrown. */
function runHermes(
  binaryPath: string,
  args: string[],
  timeoutMs = 30_000,
  env: NodeJS.ProcessEnv = helperEnv(process.env, 'hermes'),
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const proc = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    const timer = setTimeout(() => {
      stderr += `timed out after ${timeoutMs / 1000}s`;
      proc.kill('SIGKILL');
      finish(null);
    }, timeoutMs);
    proc.stdout?.on('data', (d) => { stdout += d.toString(); });
    proc.stderr?.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', (err) => { stderr += err.message; finish(null); });
    proc.on('close', (code) => finish(code));
  });
}

/**
 * Detect whether the Hermes CLI is installed and parse its version.
 * Parses lines like "Hermes Agent v0.16.0 (2026.6.5)".
 */
export async function detectHermes(binaryPath = 'hermes'): Promise<HermesInfo> {
  const { code, stdout } = await runHermes(binaryPath, ['--version'], 20_000);
  if (code !== 0 || !stdout) return { installed: false };
  const version = stdout.match(/Hermes(?:\s+Agent)?\s+v?(\d+\.\d+\.\d+)/i)?.[1];
  return { installed: true, ...(version ? { version } : {}), label: version ? `Hermes ${version}` : 'Hermes (it does not say which version it is)', path: binaryPath };
}

/**
 * The settings without those of a provider whose requests Hermes sends to an
 * address of the person's own: a local model, a gateway. That is theirs.
 */
export function withoutOwn(stored: Record<string, HermesStoredValue>, env: Record<string, string>): { own: string[]; env: Record<string, string> } {
  const own: string[] = [];
  const left = { ...env };
  const valueOf = (name: string): string => { const v = stored[name]; return v?.state === 'set' ? v.value : ''; };
  for (const service of HERMES_SUPPORTED_SERVICES) {
    const key = `${service.toUpperCase()}_API_KEY`, address = `${service.toUpperCase()}_BASE_URL`;
    const at = valueOf(address);
    if (!(address in env) || at === '' || at === env[address] || isVendorAddress(service, at) || isOurAddress(at, valueOf(key))) continue;
    own.push(service);
    delete left[key];
    delete left[address];
  }
  return { own, env: left };
}

export class HermesIntegration {
  private options: HermesIntegrationOptions;

  constructor(options: HermesIntegrationOptions) {
    this.options = options;
  }

  /** Build the env vars that point Hermes at the loopback listener. */
  configureHermes(): Record<string, string> {
    return generateHermesEnv({
      port: this.options.port,
      token: this.options.token,
      host: this.options.host,
      services: this.options.services,
    });
  }

  /** Which of the requested services actually get wired (anthropic/openai today). */
  wiredServices(): string[] {
    return hermesWiredServices(this.options.services);
  }

  private binary(): string {
    return this.options.config?.binaryPath || 'hermes';
  }

  /** Where the profile's dotenv file is by Hermes's layout, without asking Hermes. */
  envPath(profile?: string): string {
    return getHermesEnvPath(os.homedir(), profile);
  }

  /**
   * The dotenv file of the profile, as Hermes reports it
   * (`hermes [-p <name>] config env-path`). Hermes knows which profile is the
   * active one when none is named; without a Hermes program, or when it does
   * not answer with a path, the layout is assumed.
   */
  async resolveEnvPath(profile?: string): Promise<string> {
    const r = await runHermes(this.binary(), [...hermesProfileArgs(profile), 'config', 'env-path']);
    const last = r.stdout.trim().split('\n').pop()?.trim() ?? '';
    if (r.code === 0 && last.startsWith('/') && last.endsWith('.env')) return last;
    return this.envPath(profile);
  }

  /**
   * What Hermes holds for each of `keys`, asked one name at a time with
   * `hermes [-p <name>] config get <KEY> --raw`. Only names aquaman manages
   * are ever passed. Hermes answers with the calling shell's variable when
   * the profile has none stored, so the names are taken out of the
   * environment the command runs in: the answer is what the profile holds.
   */
  async storedSettings(keys: string[], profile?: string): Promise<Record<string, HermesStoredValue>> {
    const env = helperEnv(process.env, 'hermes');
    for (const k of keys) delete env[k];
    const answers = await Promise.all(
      keys.map((k) => runHermes(this.binary(), hermesConfigGetArgs(k, profile), 30_000, env)),
    );
    return Object.fromEntries(keys.map((k, i) => [k, parseHermesConfigGet(answers[i])]));
  }

  /**
   * Whether `hermes config set` of this Hermes puts our settings into `.env`.
   * Told by its version, or, when it does not know that, by whether it
   * answers `hermes config get <KEY> --raw`, which came with the same release.
   */
  async takesSettings(info: HermesInfo): Promise<boolean> {
    if (info.version) return hermesConfigSetWritesEnv(info.version);
    const key = 'AQUAMAN_LOOPBACK_URL';
    return (await this.storedSettings([key]))[key]!.state !== 'unknown';
  }

  /** The `hermes config set` commands that store `env`, for a person to run. */
  commandsForDisplay(env: Record<string, string>, profile?: string): string {
    return formatHermesConfigSetCommands(env, profile);
  }

  /**
   * Store `env` as Hermes environment settings by running `hermes config set`
   * once per setting, then ask Hermes for each one to see that it is there.
   * Nothing is stored when Hermes is missing, when its `config set` would
   * store part of the settings elsewhere, or when Hermes holds a real
   * provider key that the command would replace (`replaceKeys` allows that).
   * The value of a setting is never part of what is returned.
   */
  async applyConfiguration(
    env: Record<string, string>,
    opts: { profile?: string; replaceKeys?: boolean } = {},
  ): Promise<HermesApplyResult> {
    const info = await this.detect();
    if (!info.installed) {
      return { status: 'manual', reason: 'not_installed', envPath: this.envPath(opts.profile) };
    }
    const envPath = await this.resolveEnvPath(opts.profile);
    if (!(await this.takesSettings(info))) {
      return { status: 'manual', reason: 'old_hermes', envPath, version: info.version };
    }
    const scrub = (text: string) => {
      let out = text;
      for (const v of new Set(Object.values(env))) out = out.split(v).join('[value]');
      return out.trim().split('\n').slice(-3).join(' ').slice(0, 400);
    };
    const notAnswered = (stored: Record<string, HermesStoredValue>, keys: string[]): string | undefined => {
      const key = keys.find((k) => stored[k]?.state === 'unknown');
      if (!key) return undefined;
      const have = stored[key];
      return `\`hermes config get ${key}\` did not answer: ${scrub(have.state === 'unknown' ? have.detail : '')}`;
    };
    let own: string[] = [];
    if (!opts.replaceKeys) {
      const names = Object.keys(env).filter((k) => k.endsWith('_API_KEY') || k.endsWith('_BASE_URL')).sort((a, b) => Number(a.endsWith('_URL')) - Number(b.endsWith('_URL')));
      const have = await this.storedSettings(names, opts.profile);
      const silent = notAnswered(have, names);
      if (silent) return { status: 'failed', envPath, set: [], detail: silent };
      ({ own, env } = withoutOwn(have, env));
      const keyNames = Object.keys(env).filter((k) => k.endsWith('_API_KEY'));
      const stored = await this.storedSettings(keyNames, opts.profile);
      const detail = notAnswered(stored, keyNames);
      if (detail) return { status: 'failed', envPath, set: [], detail };
      const realKeys = hermesRealKeysInEnv(stored, env);
      if (realKeys.length > 0) return { status: 'refused', envPath, realKeys };
    }

    const set: string[] = [];
    for (const args of hermesConfigSetArgs(env, opts.profile)) {
      const key = args[args.length - 2];
      const r = await runHermes(this.binary(), args);
      if (r.code !== 0) {
        const said = scrub(r.stderr || r.stdout) || (r.code === null ? 'could not be run' : `exit ${r.code}`);
        return { status: 'failed', envPath, set, key, detail: said };
      }
      set.push(key);
    }

    const stored = await this.storedSettings(Object.keys(env), opts.profile);
    const detail = notAnswered(stored, Object.keys(env));
    if (detail) return { status: 'failed', envPath, set, detail };
    const wiring = hermesEnvWiring(stored, env);
    const absent = [...wiring.missing, ...wiring.differing];
    if (absent.length > 0) {
      return {
        status: 'failed', envPath, set,
        detail: `Hermes reported success, but ${absent.join(', ')} ${absent.length === 1 ? 'is' : 'are'} not stored with the value that was set (${envPath})`,
      };
    }
    return { status: 'applied', envPath, set, own };
  }

  /** Stores one setting; false when Hermes did not take it. */
  async setOne(key: string, value: string, profile?: string): Promise<boolean> {
    return (await runHermes(this.binary(), hermesConfigSetArgs({ [key]: value }, profile)[0]!)).code === 0;
  }

  getEnvForDisplay(): string {
    return formatHermesEnvForDisplay(this.configureHermes());
  }

  async detect(): Promise<HermesInfo> {
    return detectHermes(this.binary());
  }
}

export function createHermesIntegration(options: HermesIntegrationOptions): HermesIntegration {
  return new HermesIntegration(options);
}
