/**
 * Codex setup: writes PreToolUse + PostToolUse hooks for the shell
 * tool into `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`).
 *
 * Read in openai/codex and run on 0.180.0:
 *   - hooks.json is `{ "hooks": { "<Event>": [ { matcher, hooks: [handler] } ] } }`
 *     and Codex rejects unknown fields, so nothing else is written into it.
 *   - The shell tool's hook name is `Bash`; a bare word matcher is exact.
 *   - `timeout` is in seconds (default 600). Handlers must not be `async`,
 *     because async hooks cannot rewrite input.
 *   - A new or changed user hook does NOT run until trusted: Codex records
 *     `[hooks.state."<path>:<event>:<group>:<handler>"] trusted_hash` in
 *     config.toml after the user approves it in the startup hook review. We do
 *     not write that entry ourselves (the hash covers Codex's normalized form,
 *     which we would have to reproduce exactly), so setup tells the user to
 *     approve on the next launch, and doctor reports whether they have.
 *
 * Never overwrites unrelated entries. Atomic write via .tmp + rename.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { addHook, changeSettings, readSettings, runsAquaman, withoutAquaman, type FileChange, type Json } from '../settings-file.js';

export const CODEX_HOOK_COMMAND = 'aquaman-coder hook --host codex';

export function codexHome(): string {
  const env = process.env['CODEX_HOME'];
  return env && env.length > 0 ? env : path.join(os.homedir(), '.codex');
}

export function defaultCodexHooksPath(): string {
  return path.join(codexHome(), 'hooks.json');
}

export interface CodexSetupOptions {
  hooksPath?: string;
  hookCommand?: string;
}

export function installCodexHooks(opts: CodexSetupOptions = {}): FileChange {
  return changeSettings(opts.hooksPath ?? defaultCodexHooksPath(), (data) => {
    data['hooks'] ??= {};
    for (const event of ['PreToolUse', 'PostToolUse']) {
      addHook(data['hooks'], event, { matcher: 'Bash', hooks: [{ type: 'command', command: opts.hookCommand ?? CODEX_HOOK_COMMAND, timeout: 30 }] });
    }
  });
}

export function uninstallCodexHooks(opts: CodexSetupOptions = {}): FileChange {
  return changeSettings(opts.hooksPath ?? defaultCodexHooksPath(), (data) => {
    if (!data['hooks']) return;
    withoutAquaman(data['hooks']);
    if (Object.keys(data['hooks']).length === 0) delete data['hooks'];
  });
}

export interface CodexHookStatus {
  installed: boolean;
  /**
   * Codex has recorded a trust entry for our PreToolUse handler. `false` means
   * the hook is installed but will not run until approved in Codex's startup
   * review. A trust entry for an older version of the handler shows as
   * trusted here but as "modified" in Codex; the review prompts again then.
   */
  trusted: boolean;
  /** Hooks, or this one, are switched off in config.toml. */
  off?: string;
}

export function codexHookStatus(
  hooksPath: string = defaultCodexHooksPath(),
  configPath: string = path.join(codexHome(), 'config.toml'),
): CodexHookStatus {
  let data: Json | null = null;
  try {
    data = readSettings(hooksPath);
  } catch {
    return { installed: false, trusted: false };
  }
  const groups: Json[] = data?.['hooks']?.['PreToolUse'] ?? [];
  let suffix: string | null = null;
  groups.forEach((g, gi) => g['hooks']?.forEach((h: unknown, hi: number) => {
    if (suffix === null && runsAquaman(h)) suffix = `:pre_tool_use:${gi}:${hi}`;
  }));
  if (suffix === null) return { installed: false, trusted: false };
  // Codex records trust under the real path of hooks.json, whichever way CODEX_HOME spells it.
  let realHooksPath = hooksPath;
  try { realHooksPath = fs.realpathSync(hooksPath); } catch { /* as given */ }

  let config = '';
  try {
    config = fs.readFileSync(configPath, 'utf-8');
  } catch { /* no config.toml: nothing trusted yet */ }
  const keys = [hooksPath, realHooksPath].map((p) => p + suffix);
  let parsed: Record<string, any>;
  try { parsed = parseToml(config); } catch { return { installed: true, trusted: false }; }
  const state = keys.map((k) => parsed['hooks']?.state?.[k]).find((s) => s !== undefined);
  const off = parsed['features']?.hooks === false ? `[features] hooks = false in ${configPath}`
    : state?.enabled === false ? `it is switched off in ${configPath}. Switch it on in Codex with /hooks` : undefined;
  return { installed: true, trusted: typeof state?.trusted_hash === 'string' && !off, ...(off ? { off } : {}) };
}

export interface CodexSandboxStatus {
  /** The rewritten command can reach the proxy socket from Codex's sandbox. */
  ok: boolean;
  /** What in config.toml decided it, in one line. */
  detail: string;
}

/**
 * Does `$CODEX_HOME/config.toml` let a sandboxed command connect to the proxy
 * socket? Reads the file only; a `-c` override, `--permission-profile` or a
 * layered `-p` profile on the command line can still change the answer.
 *
 * Run on macOS, last on 0.180.0: only a `default_permissions` profile with
 * `network.enabled = true` reaches the socket, and it opens every Unix socket;
 * a `unix_sockets` entry is not consulted. Legacy `sandbox_mode` reaches it
 * with `danger-full-access`, and with `workspace-write` and `network_access`.
 *
 * Anything this cannot read or does not recognise is `ok: false`: a doctor
 * line must not be green over a property it did not establish.
 */
export function codexSandboxStatus(
  configPath: string = path.join(codexHome(), 'config.toml'),
): CodexSandboxStatus {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { ok: false, detail: `${configPath} does not exist, so Codex uses its default sandbox, which blocks the proxy socket` }
      : { ok: false, detail: `cannot read ${configPath} (${(err as Error).message}), so the sandbox setting is unknown` };
  }
  let config: Record<string, unknown>;
  try {
    config = parseToml(raw) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, detail: `cannot parse ${configPath} (${(err as Error).message.split('\n')[0]}), so the sandbox setting is unknown` };
  }

  const table = (v: unknown): Record<string, unknown> | undefined =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

  const profileName = config['default_permissions'];
  if (typeof profileName === 'string' && profileName.length > 0) {
    if (profileName.startsWith(':')) {
      return { ok: false, detail: `default_permissions = "${profileName}" is a built-in profile; none is known to allow the proxy socket` };
    }
    const profile = table(table(config['permissions'])?.[profileName]);
    if (!profile) {
      return { ok: false, detail: `default_permissions = "${profileName}" but [permissions.${profileName}] is not defined` };
    }
    const network = table(profile['network']);
    if (network?.['enabled'] !== true) {
      return { ok: false, detail: `[permissions.${profileName}.network] does not set enabled = true, so Unix-socket connects are denied` };
    }
    return { ok: true, detail: `permissions profile "${profileName}" enables network, which lets its commands reach every Unix socket` };
  }

  const mode = config['sandbox_mode'];
  if (mode === 'danger-full-access') {
    return { ok: true, detail: 'sandbox_mode = "danger-full-access": commands are not sandboxed' };
  }
  if (mode === 'workspace-write' && table(config['sandbox_workspace_write'])?.['network_access'] === true) {
    return { ok: true, detail: 'sandbox_workspace_write.network_access = true lets commands reach the proxy socket' };
  }
  return { ok: false, detail: `${configPath} has no permissions profile with network enabled, so the sandbox blocks the proxy socket` };
}
