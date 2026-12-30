/**
 * Starting a vault's command-line tool (`bw`, `op`, `keeper`) and the other
 * programs aquaman starts.
 *
 * A vault tool is found once, when the store is made, and started by that
 * absolute path from then on, so a file that appears earlier on PATH while
 * the process runs is not picked up. Every program is started with an
 * environment that lists what it is given.
 */

import { spawn, spawnSync } from 'node:child_process';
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
const HELPER_PREFIXES: readonly string[] = ['AQUAMAN_', 'OPENCLAW_', 'HERMES_', 'CLAWHUB_', 'CODEX_', 'CLAUDE_', 'GROK_', 'npm_config_', 'NPM_CONFIG_', 'NVM_', 'UV_', 'PIP_', 'VIRTUAL_ENV', 'SUDO_USER'];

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

/** Vaults whose tool can ask the person for each read, so they are read only when somebody asked for that. */
export const VAULT_READ_CAN_PROMPT: ReadonlySet<string> = new Set(['1password', 'bitwarden', 'keeper']);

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

/** The vault's tool has more work waiting than it is given. */
export const VAULT_BUSY_CODE = 'vault_busy';
/** The vault's tool did not finish in the time it is given, and was stopped. */
export const VAULT_TOOL_TIMEOUT_CODE = 'vault_tool_timeout';
/** The vault's tool asked a person to approve the read, and the prompt was dismissed or not answered. */
export const VAULT_PROMPT_DISMISSED_CODE = 'vault_prompt_dismissed';

/**
 * The vault could not be asked right now, for a reason that says nothing
 * about what it holds: too many reads are waiting for its tool, or the tool
 * did not finish. Never "not found", and never cached.
 */
export class VaultToolError extends Error {
  constructor(readonly code: typeof VAULT_BUSY_CODE | typeof VAULT_TOOL_TIMEOUT_CODE | typeof VAULT_PROMPT_DISMISSED_CODE, message: string, readonly fix: string) {
    super(message);
    this.name = 'VaultToolError';
  }
}

/** True for a `VaultToolError`, also one that crossed a module boundary. */
export function isVaultToolError(err: unknown): err is Error & { code: string; fix: string } {
  const code = (err as { code?: unknown } | null)?.code;
  return err instanceof Error && (code === VAULT_BUSY_CODE || code === VAULT_TOOL_TIMEOUT_CODE || code === VAULT_PROMPT_DISMISSED_CODE);
}

/** How long a vault tool is given before it is stopped. A person may be answering its prompt, so the default is minutes. */
export const VAULT_TOOL_TIMEOUT_MS = 120_000;

export function vaultToolTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const set = Number(env['AQUAMAN_VAULT_TOOL_TIMEOUT_MS']);
  return Number.isInteger(set) && set >= 100 && set <= 3_600_000 ? set : VAULT_TOOL_TIMEOUT_MS;
}

export interface ToolRun {
  /** The exit status, or null when the tool was ended by a signal. */
  status: number | null;
  stdout: string;
  stderr: string;
  /** The tool could not be started, or printed more than it may. */
  error?: Error;
}

export interface ToolRunOptions {
  env: NodeJS.ProcessEnv;
  /** Written to the tool's standard input, which is then closed. */
  input?: string;
  /** `ignore`: the tool gets no standard input at all, so one that would ask there fails at once. */
  stdin?: 'ignore';
  timeoutMs?: number;
  maxBuffer?: number;
  /**
   * `false`: the tool stays in this process's session and keeps its terminal.
   * 1Password's `op` ties a Touch ID approval to the terminal it runs in, so
   * in a session of its own every run asks again. At the timeout only the
   * tool itself is stopped. Default `true`: the tool leads a group of its own,
   * which is stopped whole.
   */
  ownGroup?: boolean;
}

/** The tools that are running, and whether each leads a group of its own, so none outlives this process. */
const running = new Map<number, boolean>();
let exitHookSet = false;

/** The processes below `pid`, read from the process table: a tool kept in this session has no group of its own to stop. */
function descendantsOf(pid: number): number[] {
  const table = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin' }, timeout: 5000 });
  if (table.status !== 0 || typeof table.stdout !== 'string') return [];
  const children = new Map<number, number[]>();
  for (const line of table.stdout.split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(child) || !Number.isInteger(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  const next = [pid];
  while (next.length > 0) {
    for (const child of children.get(next.pop()!) ?? []) {
      if (found.includes(child) || child === process.pid) continue;
      found.push(child);
      next.push(child);
    }
  }
  return found;
}

function stopTool(pid: number, ownGroup: boolean): void {
  // A tool started as the leader of a group of its own: what it started goes with it.
  if (ownGroup) { try { process.kill(-pid, 'SIGKILL'); return; } catch { /* fall through to the tool itself */ } }
  // Read before the tool is stopped: once it is gone its children belong to another parent.
  const below = descendantsOf(pid);
  for (const p of [pid, ...below]) { try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ } }
}

/**
 * Start a vault's tool and wait for it without holding up the process: every
 * other request is served while the tool runs. A tool that has not finished
 * after `timeoutMs` is stopped together with everything it started, and the
 * call fails with `vault_tool_timeout`. Any other outcome is returned as the
 * tool left it, for the store to read.
 */
export function runTool(command: string, args: readonly string[], opts: ToolRunOptions): Promise<ToolRun> {
  const timeoutMs = opts.timeoutMs ?? vaultToolTimeoutMs();
  const maxBuffer = opts.maxBuffer ?? 10 * 1024 * 1024;
  const ownGroup = opts.ownGroup !== false;
  if (!exitHookSet) {
    exitHookSet = true;
    process.on('exit', () => { for (const [pid, ownGroup] of running) stopTool(pid, ownGroup); });
  }
  return new Promise<ToolRun>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        env: opts.env,
        stdio: [opts.stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: ownGroup,
      });
    } catch (err) {
      resolve({ status: null, stdout: '', stderr: '', error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    const pid = child.pid;
    if (pid !== undefined) running.set(pid, ownGroup);
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    let size = 0;
    let settled = false;
    let failure: Error | undefined;
    let timedOut = false;
    // The run ends here and now, not when the tool's output closes: something
    // the tool started outside its group can hold that open for as long as it lives.
    const stop = (): void => {
      if (pid !== undefined) stopTool(pid, ownGroup); else child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
      finish(null);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    timer.unref?.();
    const take = (into: Buffer[]) => (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBuffer) {
        failure ??= new Error('the tool printed more than is read');
        stop();
        return;
      }
      into.push(chunk);
    };
    function finish(status: number | null, error?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pid !== undefined) running.delete(pid);
      if (timedOut) {
        reject(new VaultToolError(
          VAULT_TOOL_TIMEOUT_CODE,
          `The vault's tool (${path.basename(command)}) did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped`,
          'Check that the vault\'s tool is signed in and answers by itself, then try again. Run: aquaman doctor',
        ));
        return;
      }
      resolve({
        status,
        stdout: Buffer.concat(out).toString('utf-8'),
        stderr: Buffer.concat(errOut).toString('utf-8'),
        ...(error ?? failure ? { error: error ?? failure } : {}),
      });
    }
    child.stdout!.on('data', take(out));
    child.stderr!.on('data', take(errOut));
    child.on('error', (err) => finish(null, err));
    child.on('close', (status) => finish(status));
    if (child.stdin) {
      // A tool that exits without reading leaves a closed pipe behind; that is its answer, not a failure of ours.
      child.stdin.on('error', () => { /* the exit status says what happened */ });
      child.stdin.end(opts.input ?? '');
    }
  });
}

/** How many reads may wait for a vault's tool before the next is refused. */
export const TOOL_QUEUE_MAX = 64;

/**
 * One tool process per vault at a time: these tools prompt a person and keep
 * session state in files, and were never meant to run side by side. What
 * arrives meanwhile waits its turn, up to `max`; past that the call fails
 * with `vault_busy`, so work cannot be piled up without end.
 */
export class ToolQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  constructor(private readonly max: number = TOOL_QUEUE_MAX) {}

  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.waiting >= this.max) {
      return Promise.reject(new VaultToolError(
        VAULT_BUSY_CODE,
        `${this.max} reads are already waiting for the vault's tool`,
        'Try again in a moment. If this persists, check that the vault\'s tool answers: aquaman doctor',
      ));
    }
    this.waiting++;
    const next = this.tail.then(() => {
      this.waiting--;
      return task();
    });
    this.tail = next.catch(() => { /* the caller has the error; the next in line still runs */ });
    return next;
  }
}
