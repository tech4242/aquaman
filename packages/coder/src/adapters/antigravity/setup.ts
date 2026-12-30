/**
 * Antigravity setup: one named entry in `~/.gemini/config/hooks.json`, the
 * file its app, terminal program and IDE share. Run with the terminal program
 * `agy` 1.6.5: `{ "<name>": { "PreToolUse": [{ matcher, hooks: [...] }] } }`,
 * the matcher is a regular expression over the tool's name, and hooks in this
 * file need no trust step. Entries under other names are left as they are.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { changeSettings, hasAquaman, readSettings, withoutAquaman, type FileChange } from '../settings-file.js';

export const ANTIGRAVITY_HOOK_COMMAND = 'aquaman-coder hook --host antigravity';
const ENTRY = 'aquaman';

export const antigravityHooksPath = (): string => path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
/** Settings of the terminal program; the app keeps its own elsewhere. */
export const antigravitySettingsPath = (): string => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');

export function installAntigravityHooks(file: string = antigravityHooksPath()): FileChange {
  return changeSettings(file, (data) => {
    const entry = (data[ENTRY] ??= {});
    for (const [event, matcher] of [['PreToolUse', 'run_command'], ['PostToolUse', '.*']] as const) {
      if (hasAquaman(entry[event])) continue;
      (entry[event] ??= []).push({ matcher, hooks: [{ type: 'command', command: ANTIGRAVITY_HOOK_COMMAND, timeout: 30 }] });
    }
  });
}

export function uninstallAntigravityHooks(file: string = antigravityHooksPath()): FileChange {
  return changeSettings(file, (data) => {
    for (const [name, entry] of Object.entries(data)) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      const had = Object.keys(entry).length;
      withoutAquaman(entry);
      if (had > 0 && Object.keys(entry).length === 0) delete data[name];
    }
  }, true);
}

export function antigravityHookInstalled(file: string = antigravityHooksPath()): boolean {
  try {
    return Object.values(readSettings(file) ?? {}).some((entry) => hasAquaman(entry?.PreToolUse));
  } catch {
    return false;
  }
}

/** Whether the terminal program's settings turn its sandbox on, which keeps commands from the proxy's socket. */
export function antigravitySandboxOn(file: string = antigravitySettingsPath()): boolean {
  try { return readSettings(file)?.['enableTerminalSandbox'] === true; } catch { return false; }
}
