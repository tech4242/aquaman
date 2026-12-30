/**
 * Claude Code setup — writes the hook configuration into
 * `~/.claude/settings.json` so Claude Code invokes aquaman-coder on
 * each tool call.
 *
 * On macOS it also allowlists the aquaman proxy socket for Claude Code's
 * sandbox. The sandbox denies every Unix-socket connect by default,
 * so a sandboxed `aquaman-coder exec` fails with EPERM before it can reach
 * the broker. `sandbox.network.allowUnixSockets` takes exact socket paths
 * (directories match as a prefix; globs don't work) and Claude Code merges
 * list settings across scopes. We add exactly our socket: never the directory,
 * never `allowAllUnixSockets`, never `sandbox.enabled`. On Linux/WSL2 the
 * list is ignored (seccomp can't filter by path), so setup leaves the sandbox
 * alone and doctor explains the tradeoff.
 *
 * Never overwrites unrelated keys. Atomic write via .tmp + rename.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { addHook, hasAquaman, readSettings, runsAquaman, withoutAquaman, writeSettings } from '../settings-file.js';
import { defaultSocketPath } from '../../broker-client.js';

export interface ClaudeSettings {
  hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ type: 'command'; command: string; onFailure?: 'block' | 'continue' }> }>>;
  apiKeyHelper?: string;
  [key: string]: unknown;
}

/** Where Claude Code keeps the person's settings and skills. */
export function claudeDir(home: string = os.homedir()): string {
  return process.env['CLAUDE_CONFIG_DIR'] || path.join(home, '.claude');
}

export function defaultSettingsPath(): string {
  return path.join(claudeDir(), 'settings.json');
}

export interface SetupOptions {
  settingsPath?: string;
  hookCommand?: string;
  /** Proxy socket to allowlist for the sandbox. Default: defaultSocketPath(). */
  socketPath?: string;
  /** Override for tests. Default: process.platform. */
  platform?: NodeJS.Platform;
  /**
   * Set `onFailure: "block"` on the PreToolUse hook,
   * so a hook that cannot start or times out blocks the tool call instead of
   * letting it run unwrapped. Opt-in: with it set, an uninstalled or broken
   * `aquaman` blocks every tool call until the hook is removed. `false`
   * removes the field again; `undefined` leaves the entry as it is.
   */
  failClosed?: boolean;
}

/** Does the installed PreToolUse hook block the tool call when it fails? */
export function claudeHookFailsClosed(settingsPath: string = defaultSettingsPath()): boolean {
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as ClaudeSettings;
    return (settings.hooks?.['PreToolUse'] ?? []).some((g) => g.hooks?.some((h) => runsAquaman(h) && h.onFailure === 'block'));
  } catch {
    return false;
  }
}

export interface SetupResult {
  path: string;
  changed: boolean;
  before: ClaudeSettings | null;
  after: ClaudeSettings;
  /**
   * What happened to the sandbox socket allowance: `added` / `present` on
   * macOS, `removed` / `absent` on uninstall, `unsupported-platform` on
   * Linux/WSL2 (where allowUnixSockets is ignored).
   */
  sandboxSocket: 'added' | 'present' | 'removed' | 'absent' | 'unsupported-platform';
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** realpath that tolerates a missing leaf (the socket only exists while the daemon runs). */
function realpathLoose(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

/**
 * Does one `allowUnixSockets` entry cover `socketPath`? The sandbox's rule is
 * `(remote unix-socket (subpath <entry>))`, matched against the socket's real
 * path: the entry covers the path itself or anything beneath it, after `~`
 * expansion. The entry has to be spelled as the real path. One that reaches
 * the socket through a symlink does not open it (run on Claude Code 2.1.332:
 * the entry worked only once every symlink in it was resolved), so it does
 * not count here either. Globs are not patterns there and do not count.
 */
export function socketAllowedByEntry(entry: string, socketPath: string): boolean {
  if (typeof entry !== 'string' || entry.length === 0 || /[*?[]/.test(entry)) return false;
  const want = realpathLoose(socketPath);
  // Trim trailing slashes without a regex: /\/+$/ backtracks polynomially on
  // an entry ending in many slashes, and entries come from a settings file
  // (CodeQL js/polynomial-redos).
  let have = path.resolve(expandHome(entry));
  while (have.length > 1 && have.endsWith('/')) have = have.slice(0, -1);
  return want === have || want.startsWith(have + '/');
}

type SandboxNetwork = { allowUnixSockets?: unknown; allowAllUnixSockets?: unknown; [k: string]: unknown };

function sandboxNetwork(settings: ClaudeSettings): SandboxNetwork | undefined {
  const sandbox = settings.sandbox as { network?: SandboxNetwork } | undefined;
  return sandbox && typeof sandbox === 'object' ? sandbox.network : undefined;
}

export interface SandboxSocketStatus {
  /** Some settings file turns the sandbox on. */
  sandboxEnabled: boolean;
  /** Connects to the socket are permitted on this platform by the merged settings. */
  socketAllowed: boolean;
  /** Which files were read (existing ones only). */
  sources: string[];
}

/**
 * Merge the sandbox bits of several Claude Code settings files the way Claude
 * Code does for these keys (lists concatenate, booleans: any true wins for
 * `enabled` / `allowAllUnixSockets`) and decide whether the proxy socket is
 * reachable from sandboxed commands on `platform`.
 */
export function sandboxSocketStatus(
  settingsFiles: string[],
  socketPath: string = defaultSocketPath(),
  platform: NodeJS.Platform = process.platform,
): SandboxSocketStatus {
  let sandboxEnabled = false;
  let allowAll = false;
  const entries: string[] = [];
  const sources: string[] = [];
  for (const file of settingsFiles) {
    let parsed: ClaudeSettings;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as ClaudeSettings;
    } catch {
      continue;
    }
    sources.push(file);
    const sandbox = parsed.sandbox as { enabled?: unknown } | undefined;
    if (sandbox && typeof sandbox === 'object' && sandbox.enabled === true) sandboxEnabled = true;
    const net = sandboxNetwork(parsed);
    if (net?.allowAllUnixSockets === true) allowAll = true;
    if (Array.isArray(net?.allowUnixSockets)) entries.push(...(net!.allowUnixSockets as string[]));
  }
  const socketAllowed =
    allowAll || (platform === 'darwin' && entries.some((e) => socketAllowedByEntry(e, socketPath)));
  return { sandboxEnabled, socketAllowed, sources };
}

/**
 * Ensure ~/.claude/settings.json has PreToolUse + PostToolUse hooks
 * pointing at `aquaman-coder hook`. The hook runs on every tool call, so it
 * names the binary itself; `aquaman coder hook` reaches the same code through
 * a second process and is still recognised as installed.
 */
const HOOK_COMMAND = 'aquaman-coder hook';

/** Whether the settings file runs the aquaman hook that hands out keys, in either spelling. */
export function claudeCodeHooksInstalled(settingsPath: string = defaultSettingsPath()): boolean {
  try {
    return hasAquaman(readSettings(settingsPath)?.['hooks']?.['PreToolUse']);
  } catch {
    return false;
  }
}

export function installClaudeCodeHooks(opts: SetupOptions = {}): SetupResult {
  const settingsPath = opts.settingsPath ?? defaultSettingsPath();
  const hookCommand = opts.hookCommand ?? HOOK_COMMAND;

  const before = readSettings(settingsPath) as ClaudeSettings | null;
  const settings: ClaudeSettings = before ? structuredClone(before) : {};
  settings.hooks = settings.hooks ?? {};

  for (const event of ['PreToolUse', 'PostToolUse']) {
    addHook(settings.hooks, event, { matcher: '*', hooks: [{ type: 'command', command: hookCommand }] });
  }

  // Fail-closed switch on our PreToolUse handler only: PostToolUse runs after
  // the tool, so blocking there withholds nothing.
  if (opts.failClosed !== undefined) {
    for (const group of settings.hooks['PreToolUse'] ?? []) {
      for (const h of group.hooks ?? []) {
        if (!runsAquaman(h)) continue;
        if (opts.failClosed) h.onFailure = 'block';
        else delete h.onFailure;
      }
    }
  }

  // Sandbox socket allowance (macOS only; see the header comment).
  const platform = opts.platform ?? process.platform;
  const socketPath = opts.socketPath ?? defaultSocketPath();
  let sandboxSocket: SetupResult['sandboxSocket'] = 'unsupported-platform';
  if (platform === 'darwin') {
    const existing = sandboxNetwork(settings);
    const list = Array.isArray(existing?.allowUnixSockets) ? (existing!.allowUnixSockets as string[]) : [];
    if (existing?.allowAllUnixSockets === true || list.some((e) => socketAllowedByEntry(e, socketPath))) {
      sandboxSocket = 'present';
    } else {
      const sandbox = (settings.sandbox && typeof settings.sandbox === 'object' ? settings.sandbox : {}) as Record<string, unknown>;
      const network = (sandbox.network && typeof sandbox.network === 'object' ? sandbox.network : {}) as Record<string, unknown>;
      // The real path: an entry that reaches the socket through a symlink does not open it.
      network.allowUnixSockets = [...list, realpathLoose(socketPath)];
      sandbox.network = network;
      settings.sandbox = sandbox;
      sandboxSocket = 'added';
    }
  }

  const after = settings;
  const changed = JSON.stringify(before) !== JSON.stringify(after);

  if (changed) {
    writeSettings(settingsPath, after);
  }

  return { path: settingsPath, changed, before, after, sandboxSocket };
}

/**
 * Remove aquaman coder hooks from settings.json (matches both legacy
 * `aquaman-coder hook` and canonical `aquaman coder hook` forms).
 */
export function uninstallClaudeCodeHooks(opts: SetupOptions = {}): SetupResult {
  const settingsPath = opts.settingsPath ?? defaultSettingsPath();

  if (!fs.existsSync(settingsPath)) {
    return { path: settingsPath, changed: false, before: null, after: {}, sandboxSocket: 'absent' };
  }

  const before = readSettings(settingsPath) as ClaudeSettings;
  const settings = structuredClone(before);

  if (settings.hooks) {
    withoutAquaman(settings.hooks);
    if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  }

  // Remove only the exact socket entry setup adds; leave user-written entries
  // (directories, other sockets, allowAllUnixSockets) alone. Prune containers
  // only when this removal emptied them.
  const socketPath = opts.socketPath ?? defaultSocketPath();
  let sandboxSocket: SetupResult['sandboxSocket'] = 'absent';
  const net = sandboxNetwork(settings);
  // The entry setup wrote is the socket's real path; one written before that was the path as given.
  const ours = new Set([socketPath, realpathLoose(socketPath)]);
  if (Array.isArray(net?.allowUnixSockets) && (net!.allowUnixSockets as string[]).some((e) => ours.has(e))) {
    const remaining = (net!.allowUnixSockets as string[]).filter((e) => !ours.has(e));
    const sandbox = settings.sandbox as Record<string, unknown>;
    if (remaining.length > 0) {
      net!.allowUnixSockets = remaining;
    } else {
      delete net!.allowUnixSockets;
      if (Object.keys(net!).length === 0) delete sandbox.network;
      if (Object.keys(sandbox).length === 0) delete settings.sandbox;
    }
    sandboxSocket = 'removed';
  }

  const changed = JSON.stringify(before) !== JSON.stringify(settings);
  if (changed) {
    writeSettings(settingsPath, settings);
  }

  return { path: settingsPath, changed, before, after: settings, sandboxSocket };
}
