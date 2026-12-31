/**
 * Configuration loader and validator for aquaman
 *
 * Focused on credential isolation features:
 * - Credential proxy settings
 * - Enterprise backend configuration
 * - Audit logging configuration
 * - OpenClaw integration settings
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { LoopbackConfig, WrapperConfig } from '../types.js';
import { AGENT_HOSTS, type AgentHost } from '../credentials/agent-access.js';

const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.aquaman');
const CONFIG_FILE = 'config.yaml';

/** Default loopback TCP port for the opt-in Hermes listener. */
export const DEFAULT_LOOPBACK_PORT = 8585;

/** Default TTL for the daemon's in-memory credential cache (v0.13.1+). */
export const DEFAULT_CACHE_TTL_SECONDS = 900;

/**
 * Backends where the cache defaults ON: every read has a per-access cost
 * (1Password: a biometric prompt per `op` spawn in desktop-app mode;
 * Bitwarden: ~1-2s `bw` spawn; Vault: an HTTP round-trip; Keeper: a
 * Commander spawn that logs in and syncs the vault). The remaining
 * backends are already fast (keychain) or cache internally for the daemon
 * lifetime (keepassxc, systemd-creds, encrypted-file), so the default there
 * is OFF — an explicit cacheTtlSeconds still applies to any backend.
 */
export const CACHED_BY_DEFAULT_BACKENDS: ReadonlyArray<WrapperConfig['credentials']['backend']> =
  ['1password', 'bitwarden', 'vault', 'keeper'];

/**
 * Resolve the effective credential-cache TTL (seconds) for daemon contexts.
 * Explicit credentials.cacheTtlSeconds always wins (0 = disabled); otherwise
 * the backend-conditional default above.
 */
export function resolveCacheTtl(config: WrapperConfig): number {
  const explicit = config.credentials.cacheTtlSeconds;
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  return CACHED_BY_DEFAULT_BACKENDS.includes(config.credentials.backend)
    ? DEFAULT_CACHE_TTL_SECONDS
    : 0;
}

/**
 * Generate an unguessable token for the loopback listener. Presented by the
 * agent host as the provider api_key; the proxy strips it and injects the real
 * credential. Prefixed so it's recognizable in `~/.hermes/.env` and logs.
 */
/** Every generated loopback token starts with this, so it is recognizable. */
export const LOOPBACK_TOKEN_PREFIX = 'aqm_lb_';

export function generateLoopbackToken(): string {
  return LOOPBACK_TOKEN_PREFIX + crypto.randomBytes(24).toString('hex');
}

const LOOPBACK_TOKEN = /^aqm_lb_[0-9a-f]{48}$/;

/** The token this agent host presents: its own, or the shared one when it was set up without. */
export function agentToken(loopback: LoopbackConfig | undefined, host: AgentHost): string | undefined {
  return loopback?.[`${host}Token`] || loopback?.token;
}

/** The listener's settings with a token of its own for this agent host, kept if there is one. */
export function withAgentToken<T extends Partial<LoopbackConfig>>(loopback: T, host: AgentHost): T {
  return { ...loopback, [`${host}Token`]: loopback[`${host}Token`] || generateLoopbackToken() };
}

/**
 * The agent hosts' own tokens as config.yaml has them now, so that a host set
 * up while the proxy runs is known at once. The file is read again when it
 * changed. One that is empty or does not parse at the moment (it is being written) leaves
 * the tokens as they were; anything not made by `generateLoopbackToken` is
 * not a token.
 */
export function agentTokensIn(file: string): () => Partial<Record<AgentHost, string>> {
  let stamp = '';
  let known: Partial<Record<AgentHost, string>> = {};
  return () => {
    let now: string;
    try { const s = fs.statSync(file); now = `${s.ino} ${s.size} ${s.mtimeMs}`; } catch { return known; }
    if (now === stamp) return known;
    try {
      const config = parseYaml(fs.readFileSync(file, 'utf-8')) as { loopback?: Record<string, unknown> } | null;
      if (config === null) return known;
      const loopback = config.loopback;
      known = Object.fromEntries(AGENT_HOSTS.flatMap((h) => {
        const token = loopback?.[`${h}Token`];
        return typeof token === 'string' && LOOPBACK_TOKEN.test(token) ? [[h, token]] : [];
      }));
      stamp = now;
    } catch { /* read again next time */ }
    return known;
  };
}

/**
 * True for a value aquaman itself wrote into a host's config as a stand-in
 * for a credential: the static placeholder, an `aquaman://` reference, or a
 * loopback token. None of them work against the vendor API, so tools that
 * hunt for plaintext credentials must not report them as findings.
 */
export function isAquamanPlaceholder(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return (
    value === 'aquaman-proxy-managed' ||
    value.startsWith('aquaman://') ||
    value.startsWith(LOOPBACK_TOKEN_PREFIX)
  );
}

export function getConfigDir(): string {
  return process.env['AQUAMAN_CONFIG_DIR'] || DEFAULT_CONFIG_DIR;
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), CONFIG_FILE);
}

export function expandPath(p: string): string {
  if (p.startsWith('~')) {
    return path.join(os.homedir(), p.slice(1));
  }
  if (p.includes('${HOME}')) {
    return p.replace('${HOME}', os.homedir());
  }
  return p;
}

export function getDefaultConfig(): WrapperConfig {
  return {
    credentials: {
      backend: 'keychain',
      proxiedServices: ['anthropic', 'openai', 'slack', 'discord', 'github'],
      vaultMountPath: 'secret'
    },
    audit: {
      enabled: true,
      logDir: path.join(getConfigDir(), 'audit')
    },
    services: {
      configPath: path.join(getConfigDir(), 'services.yaml')
    },
    openclaw: {
      autoLaunch: true,
      configMethod: 'env'
    },
    loopback: {
      enabled: false,
      port: DEFAULT_LOOPBACK_PORT,
      host: '127.0.0.1'
    },
    hermes: {
      configMethod: 'dotenv'
    },
    broker: {
      enabled: true,
      allowedRefs: []
    }
  };
}

/**
 * The configuration as config.yaml holds it, merged with the defaults and
 * with no environment override applied. This is the form a command that
 * writes the file back must start from: loadConfig() adds values that exist
 * only in the environment (the encryption password, a Vault token, a
 * loopback token), and saving its result would write them to disk.
 */
export function loadStoredConfig(): WrapperConfig {
  const configPath = getConfigPath();
  const defaultConfig = getDefaultConfig();

  if (!fs.existsSync(configPath)) {
    return defaultConfig;
  }
  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    const userConfig = parseYaml(content) as Partial<WrapperConfig>;
    return mergeConfig(defaultConfig, userConfig);
  } catch {
    console.error(`Warning: Failed to load config from ${configPath}, using defaults`);
    return defaultConfig;
  }
}

/**
 * The same for a command that writes the file back. One that cannot be read is
 * the person's to correct: the defaults saved in its place would take their
 * request policy and declared references away.
 */
export function loadConfigToChange(): WrapperConfig {
  const problem = configFileProblem();
  if (problem) throw new Error(`${problem}. It was left as it is. Correct the file, or move it away to start from the defaults`);
  return loadStoredConfig();
}

/**
 * Why the config file cannot be used, or null when it can (or does not exist).
 * `loadStoredConfig()` answers an unreadable file with the defaults, which is
 * right for a command that only reports; for a process that serves it would
 * mean running without the request policy, the declared references and the
 * listener settings the person wrote. Serving commands ask this first.
 */
export function configFileProblem(): string | null {
  const read = readServingConfig();
  return 'problem' in read ? read.problem : null;
}

/**
 * The config for a process that serves, or why the file cannot be used. The
 * file is read once: what is checked and what is served are the same bytes,
 * so a file that is replaced between a check and a second read cannot put
 * settings in force that were never checked.
 */
export function readServingConfig(): { config: WrapperConfig } | { problem: string } {
  const configPath = getConfigPath();
  let content: string;
  try {
    content = fs.readFileSync(configPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { config: applyEnvOverrides(getDefaultConfig()) };
    return { problem: `${configPath} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'})` };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch {
    return { problem: `${configPath} is not valid YAML` };
  }
  const problem = parsedConfigProblem(parsed, configPath);
  if (problem) return { problem };
  return { config: applyEnvOverrides(mergeConfig(getDefaultConfig(), (parsed ?? {}) as Partial<WrapperConfig>)) };
}

function parsedConfigProblem(parsed: unknown, configPath: string): string | null {
  if (parsed === null || parsed === undefined) return null;
  if (!isMap(parsed)) return `${configPath} does not hold settings (its top level is not a map)`;
  // A section of the wrong shape is read as if it were empty, and an empty
  // policy allows everything, so the shape is checked and not assumed.
  for (const section of ['credentials', 'audit', 'broker', 'loopback', 'openshell', 'policy']) {
    const value = parsed[section];
    if (value !== undefined && value !== null && !isMap(value)) return `${configPath}: "${section}" is not a map of settings`;
  }
  // A switch written as anything but true or false (`off`, `no`, "false") is text, and text is not `false`: the thing would stay on.
  const driver = isMap(parsed['openshell']) ? parsed['openshell']['driver'] : undefined;
  if (driver !== undefined && driver !== null && !isMap(driver)) return `${configPath}: "openshell.driver" is not a map of settings`;
  for (const [name, section] of [['audit', parsed['audit']], ['broker', parsed['broker']], ['loopback', parsed['loopback']], ['openshell.driver', driver]] as Array<[string, unknown]>) {
    const enabled = isMap(section) ? section['enabled'] : undefined;
    if (enabled !== undefined && enabled !== null && typeof enabled !== 'boolean') return `${configPath}: "${name}.enabled" is neither true nor false`;
  }
  // A limit that is not a whole number above zero would be no limit, or one nothing passes.
  const inFlight = isMap(parsed['loopback']) ? parsed['loopback']['maxRequestsInFlight'] : undefined;
  if (inFlight !== undefined && inFlight !== null && !(typeof inFlight === 'number' && Number.isInteger(inFlight) && inFlight >= 1)) {
    return `${configPath}: "loopback.maxRequestsInFlight" is not a whole number of 1 or more`;
  }
  // Zero or text would be read as "unset" or as no timeout at all.
  const idle = isMap(parsed['credentials']) ? parsed['credentials']['upstreamIdleTimeoutSeconds'] : undefined;
  if (idle !== undefined && idle !== null && !(typeof idle === 'number' && Number.isInteger(idle) && idle >= 1 && idle <= 86400)) {
    return `${configPath}: "credentials.upstreamIdleTimeoutSeconds" is not a whole number of seconds from 1 to 86400`;
  }
  const policy = parsed['policy'];
  if (isMap(policy)) {
    for (const [service, rules] of Object.entries(policy)) {
      const at = `${configPath}: policy for "${service}"`;
      if (!isMap(rules)) return `${at} is not a map`;
      const action = rules['defaultAction'];
      if (action !== undefined && action !== 'allow' && action !== 'deny') return `${at} has a defaultAction that is neither "allow" nor "deny"`;
      const inBody = rules['methodInBody'];
      if (inBody !== undefined && typeof inBody !== 'boolean') return `${at} has a methodInBody that is neither true nor false`;
      const list = rules['rules'];
      if (list !== undefined && !Array.isArray(list)) return `${at} has rules that are not a list`;
      for (const rule of (list as unknown[] | undefined) ?? []) {
        if (!isMap(rule)) return `${at} has a rule that is not a map`;
        // A rule without an action denies, and one without a method or path matches every one; those are read as written.
        if (rule['action'] !== undefined && rule['action'] !== 'allow' && rule['action'] !== 'deny') return `${at} has a rule whose action is neither "allow" nor "deny"`;
        for (const field of ['method', 'path']) {
          if (rule[field] !== undefined && typeof rule[field] !== 'string') return `${at} has a rule whose ${field} is not text`;
        }
      }
    }
  }
  const services = isMap(parsed['credentials']) ? parsed['credentials']['proxiedServices'] : undefined;
  if (services !== undefined && services !== null && !Array.isArray(services)) return `${configPath}: credentials.proxiedServices is not a list`;
  // The same merge the loader does: if it cannot be done, the loader would answer with the defaults.
  try {
    mergeConfig(getDefaultConfig(), parsed as Partial<WrapperConfig>);
  } catch {
    return `${configPath} holds settings that cannot be read`;
  }
  return null;
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadConfig(): WrapperConfig {
  return applyEnvOverrides(loadStoredConfig());
}

export function applyEnvOverrides(config: WrapperConfig): WrapperConfig {
  const env = process.env;

  if (env['AQUAMAN_BACKEND']) {
    const b = env['AQUAMAN_BACKEND'] as WrapperConfig['credentials']['backend'];
    if (['keychain', '1password', 'vault', 'encrypted-file', 'keepassxc', 'systemd-creds', 'bitwarden', 'keeper'].includes(b)) {
      config.credentials.backend = b;
    }
  }

  if (env['AQUAMAN_SERVICES']) {
    config.credentials.proxiedServices = env['AQUAMAN_SERVICES'].split(',').map(s => s.trim()).filter(Boolean);
  }

  if (env['AQUAMAN_ENCRYPTION_PASSWORD']) {
    config.credentials.encryptionPassword = env['AQUAMAN_ENCRYPTION_PASSWORD'];
  }

  if (env['AQUAMAN_AUDIT_ENABLED']) {
    config.audit.enabled = env['AQUAMAN_AUDIT_ENABLED'] === 'true';
  }

  if (env['VAULT_ADDR']) {
    config.credentials.vaultAddress = env['VAULT_ADDR'];
  }

  if (env['VAULT_TOKEN']) {
    config.credentials.vaultToken = env['VAULT_TOKEN'];
  }

  if (env['VAULT_NAMESPACE']) {
    config.credentials.vaultNamespace = env['VAULT_NAMESPACE'];
  }

  if (env['AQUAMAN_BITWARDEN_FOLDER']) {
    config.credentials.bitwardenFolder = env['AQUAMAN_BITWARDEN_FOLDER'];
  }

  if (env['AQUAMAN_BITWARDEN_ORGANIZATION_ID']) {
    config.credentials.bitwardenOrganizationId = env['AQUAMAN_BITWARDEN_ORGANIZATION_ID'];
  }

  if (env['AQUAMAN_BITWARDEN_COLLECTION_ID']) {
    config.credentials.bitwardenCollectionId = env['AQUAMAN_BITWARDEN_COLLECTION_ID'];
  }

  if (env['AQUAMAN_KEEPER_FOLDER_UID']) {
    config.credentials.keeperFolderUid = env['AQUAMAN_KEEPER_FOLDER_UID'];
  }

  if (env['AQUAMAN_KEEPER_CONFIG']) {
    config.credentials.keeperConfigPath = env['AQUAMAN_KEEPER_CONFIG'];
  }

  // Credential-cache TTL override (v0.13.1+). Integer seconds; 0 disables.
  if (env['AQUAMAN_CACHE_TTL']) {
    const t = Number(env['AQUAMAN_CACHE_TTL']);
    if (Number.isInteger(t) && t >= 0) {
      config.credentials.cacheTtlSeconds = t;
    }
  }

  // Loopback listener overrides (opt-in Hermes path). Useful for CI /
  // non-interactive setup where the token is injected from the environment.
  if (env['AQUAMAN_LOOPBACK_ENABLED']) {
    config.loopback = config.loopback ?? { enabled: false, port: DEFAULT_LOOPBACK_PORT, host: '127.0.0.1' };
    config.loopback.enabled = env['AQUAMAN_LOOPBACK_ENABLED'] === 'true';
  }
  if (env['AQUAMAN_LOOPBACK_PORT']) {
    const p = Number(env['AQUAMAN_LOOPBACK_PORT']);
    if (Number.isInteger(p) && p > 0 && p < 65536) {
      config.loopback = config.loopback ?? { enabled: false, port: DEFAULT_LOOPBACK_PORT, host: '127.0.0.1' };
      config.loopback.port = p;
    }
  }
  if (env['AQUAMAN_LOOPBACK_TOKEN']) {
    config.loopback = config.loopback ?? { enabled: false, port: DEFAULT_LOOPBACK_PORT, host: '127.0.0.1' };
    config.loopback.token = env['AQUAMAN_LOOPBACK_TOKEN'];
  }

  // Credential broker switch (v0.15.0+). Only 'false' disables; the broker is
  // still limited to declared refs when on.
  if (env['AQUAMAN_BROKER_ENABLED']) {
    config.broker = config.broker ?? { enabled: true, allowedRefs: [] };
    config.broker.enabled = env['AQUAMAN_BROKER_ENABLED'] !== 'false';
  }

  // OpenShell credential driver switch (v0.17.0+). Off unless 'true'.
  if (env['AQUAMAN_OPENSHELL_DRIVER']) {
    config.openshell = config.openshell ?? { driver: { enabled: false } };
    config.openshell.driver.enabled = env['AQUAMAN_OPENSHELL_DRIVER'] === 'true';
  }

  return config;
}

function mergeConfig(
  base: WrapperConfig,
  override: Partial<WrapperConfig>
): WrapperConfig {
  // Deprecation: ignore encryptionPassword from YAML config (env-var only)
  if (override.credentials && 'encryptionPassword' in override.credentials) {
    console.warn('Warning: credentials.encryptionPassword in config.yaml is deprecated and ignored. Use AQUAMAN_ENCRYPTION_PASSWORD env var instead.');
    const { encryptionPassword: _, ...restCreds } = override.credentials;
    override = { ...override, credentials: restCreds };
  }

  return {
    credentials: {
      ...base.credentials,
      ...override.credentials,
    },
    audit: {
      ...base.audit,
      ...override.audit
    },
    services: {
      ...base.services,
      ...override.services
    },
    openclaw: {
      ...base.openclaw,
      ...override.openclaw
    },
    loopback: override.loopback !== undefined
      ? { ...base.loopback, ...override.loopback } as WrapperConfig['loopback']
      : base.loopback,
    hermes: override.hermes !== undefined
      ? { ...base.hermes, ...override.hermes } as WrapperConfig['hermes']
      : base.hermes,
    broker: override.broker !== undefined
      ? { ...base.broker, ...override.broker } as WrapperConfig['broker']
      : base.broker,
    policy: override.policy !== undefined ? { ...base.policy, ...override.policy } : base.policy,
    openshell: override.openshell !== undefined
      ? { driver: { ...(base.openshell?.driver ?? { enabled: false }), ...override.openshell?.driver } }
      : base.openshell
  };
}

export function ensureConfigDir(): void {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }
}

/** Replaces config.yaml in one step: a running proxy reads it at any moment, and half a file has no tokens in it. */
export function writeConfigText(file: string, text: string): void {
  let target = file;
  try { target = fs.realpathSync(file); } catch {
    // There is none yet, or links to a file that is not there yet: they stay.
    for (let n = 0; n < 10; n++) {
      try { target = path.resolve(path.dirname(target), fs.readlinkSync(target)); } catch { break; }
    }
  }
  const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      // Run as root, the file stays its owner's, whose proxy has to read it. By descriptor: the name is in a folder that owner can change.
      if (process.getuid?.() === 0) {
        const of = fs.statSync(fs.existsSync(target) ? target : path.dirname(target));
        fs.fchownSync(fd, of.uid, of.gid);
      }
      fs.writeFileSync(fd, text, 'utf-8');
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

export function saveConfig(config: WrapperConfig): void {
  ensureConfigDir();
  const configPath = getConfigPath();
  // Never persist the encryption password: it is env-only (AQUAMAN_ENCRYPTION_PASSWORD)
  // and loadConfig() injects it into the in-memory config via applyEnvOverrides().
  // Without this guard, any saveConfig(loadConfig()) round-trip (e.g. a setup
  // command) would leak the password into config.yaml in plaintext.
  const { encryptionPassword: _omit, ...credsToPersist } = config.credentials;
  const sanitized: WrapperConfig = { ...config, credentials: credsToPersist };
  writeConfigText(configPath, stringifyYaml(sanitized));
}
