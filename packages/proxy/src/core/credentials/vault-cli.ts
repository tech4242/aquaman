/**
 * Starting a vault's command-line tool (`bw`, `op`, `keeper`) and the other
 * programs aquaman starts.
 *
 * A vault tool is found once, when the store is made, and started by that
 * absolute path from then on, so a file that appears earlier on PATH while
 * the process runs is not picked up. Every program is started with an
 * environment that lists what it is given.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type VaultCli = 'bw' | 'op' | 'keeper';

/**
 * What any program aquaman starts may be given: where things are, how to
 * print, how to reach the network. Nothing here carries a secret of aquaman's
 * or of a vault, and nothing here makes a program load code.
 */
const BASE_NAMES: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', '__CF_USER_TEXT_ENCODING',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
]);
const BASE_PREFIXES: readonly string[] = ['LC_', 'XDG_'];

/** The variables a vault's tool reads for itself, by prefix. Its own secrets are among them: it is the tool they are for. */
const TOOL_PREFIXES: Record<VaultCli, readonly string[]> = {
  bw: ['BW_', 'BITWARDENCLI_'],
  op: ['OP_'],
  keeper: ['KEEPER_', 'KSM_'],
};

/** What the hosts and helpers read for themselves. A name here that looks like a secret is still left out (`looksSecret()`). */
const HELPER_PREFIXES: readonly string[] = ['AQUAMAN_', 'OPENCLAW_', 'HERMES_', 'CLAWHUB_', 'CODEX_', 'CLAUDE_', 'npm_config_', 'NPM_CONFIG_', 'NVM_', 'UV_', 'PIP_', 'VIRTUAL_ENV', 'SUDO_USER'];

/** Variables that make a program load code or change what it runs, whatever list they would otherwise be on. */
export function isLoaderName(name: string): boolean {
  return /^(LD_|DYLD_)/.test(name) ||
    ['NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PYTHONINSPECT', 'PERL5LIB', 'PERL5OPT', 'RUBYOPT', 'RUBYLIB', 'BASH_ENV', 'ENV', 'IFS', 'CDPATH', 'GCONV_PATH', 'OPENSSL_CONF', 'OPENSSL_MODULES'].includes(name) ||
    /^BASH_FUNC_/.test(name);
}

/** A name that says it holds a secret. */
function looksSecret(name: string): boolean {
  return /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|SESSION|AUTH|(^|_)KEY($|_)|APIKEY|PRIVATE/i.test(name) && name !== 'DBUS_SESSION_BUS_ADDRESS';
}

function isBase(name: string): boolean {
  return BASE_NAMES.has(name) || BASE_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * The environment for a vault tool this process starts: a list of what it is
 * given, not of what is taken away. The tool gets the base variables and the
 * ones under its own prefix, so a secret under a name nobody thought of, and
 * a variable that makes a program load code, are not passed on because
 * nothing is that is not listed.
 */
export function vaultCliEnv(tool: VaultCli, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || isLoaderName(name)) continue;
    if (isBase(name) || TOOL_PREFIXES[tool].some((p) => name.startsWith(p))) env[name] = value;
  }
  return env;
}

/**
 * What `which` answered, if it is one absolute path. Anything else (nothing,
 * several lines, a relative path from a relative PATH entry) is not a place
 * to start a program from.
 */
export function pinnedPath(whichStdout: unknown): string | null {
  const text = String(whichStdout ?? '').trim();
  return text.startsWith('/') && !/[\r\n]/.test(text) ? text : null;
}

/** An `AQUAMAN_*` variable that carries a secret: the encrypted-file and KeePassXC passwords, the loopback token, a Vault token. */
function isOwnSecretName(name: string): boolean {
  return name.startsWith('AQUAMAN_') && /PASSWORD|TOKEN|SECRET|KEY/.test(name);
}

/**
 * The environment for a program aquaman starts that is not a vault's tool and
 * has no use for a secret: `aquaman-coder`, `openclaw` and `hermes` asked for
 * their version or handed a setting, `pkg-config`, `systemd-creds`. Like a
 * vault tool's it is a list of what is given: the base variables and the
 * settings these programs read for themselves (`AQUAMAN_CONFIG_DIR`, a host's
 * own state directory, npm's registry), without any whose name says it holds
 * a secret and without loader variables.
 */
export function helperEnv(base: NodeJS.ProcessEnv = process.env, host?: 'openclaw' | 'hermes'): NodeJS.ProcessEnv {
  // A host asked something is given everything under its own prefix, its own token included: that is the host's, as a vault's session is the vault tool's.
  const own = host === 'openclaw' ? 'OPENCLAW_' : host === 'hermes' ? 'HERMES_' : null;
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || isLoaderName(name)) continue;
    if (isBase(name) || (own !== null && name.startsWith(own)) || (HELPER_PREFIXES.some((p) => name.startsWith(p)) && !looksSecret(name))) env[name] = value;
  }
  return env;
}

/**
 * The environment for a command of the person's own that aquaman only passes
 * on (`aquaman coder ...`): everything but aquaman's own secrets, which the
 * command was never meant to hold. Their other variables are theirs to give it.
 */
export function withoutOwnSecrets(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !isOwnSecretName(name)) env[name] = value;
  }
  return env;
}

/**
 * Where a program is, by the PATH of this process, looked up without starting
 * anything: the first absolute PATH entry that holds an executable plain file
 * of that name. Relative entries are skipped, since what they name depends on
 * the directory a command happens to run in. Null when there is none.
 */
export function findOnPath(name: string, pathVar: string | undefined = process.env['PATH']): string | null {
  if (name === '' || name.includes('/')) return null;
  for (const dir of (pathVar ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* not here */ }
  }
  return null;
}
