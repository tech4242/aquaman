/**
 * Copilot CLI setup: a file of aquaman's own in the person's hooks folder,
 * `$COPILOT_HOME/hooks/` (default `~/.copilot/hooks/`). Every file there is
 * read, and hooks in it need no trust step.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { addHook, changeSettings, hasAquaman, readSettings, withoutAquaman, type FileChange } from '../settings-file.js';

/**
 * Copilot refuses a call whose hook ends with an error. A hook in its sandbox
 * cannot read what it needs, and one of an aquaman that was uninstalled cannot
 * start: the command then runs without keys, as with the other agents. A
 * refusal of aquaman's own is an answer and holds.
 */
export const COPILOT_HOOK_COMMAND = 'aquaman-coder hook --host copilot || true';

const copilotDir = (): string => process.env['COPILOT_HOME'] || path.join(os.homedir(), '.copilot');
export const copilotHooksPath = (): string => path.join(copilotDir(), 'hooks', 'aquaman.json');
export const copilotSettingsPath = (): string => path.join(copilotDir(), 'settings.json');

export function installCopilotHooks(file: string = copilotHooksPath()): FileChange {
  return changeSettings(file, (data) => {
    data['version'] ??= 1;
    const events = (data['hooks'] ??= {});
    const hook = { type: 'command', command: COPILOT_HOOK_COMMAND, timeoutSec: 30 };
    addHook(events, 'PreToolUse', { matcher: 'Bash', ...hook });
    addHook(events, 'PostToolUse', hook);
  });
}

export function uninstallCopilotHooks(file: string = copilotHooksPath()): FileChange {
  return changeSettings(file, (data) => {
    if (!hasHook(data)) return;
    withoutAquaman(data['hooks']);
    if (Object.keys(data['hooks']).length === 0) { delete data['hooks']; delete data['version']; }
  }, true);
}

const hasHook = (data: Record<string, any> | null): boolean => hasAquaman(data?.['hooks']?.PreToolUse) || hasAquaman(data?.['hooks']?.PostToolUse);

export function copilotHookInstalled(file: string = copilotHooksPath()): boolean {
  try { return hasAquaman(readSettings(file)?.['hooks']?.PreToolUse); } catch { return false; }
}

const setting = (read: (settings: Record<string, any>) => unknown): boolean => {
  try { return read(readSettings(copilotSettingsPath()) ?? {}) === true; } catch { return false; }
};
/** Its sandbox keeps commands, and this hook, from the proxy's socket. */
export const copilotSandboxOn = (): boolean => setting((s) => s['sandbox']?.enabled);
/** One switch in its settings turns every hook off. */
export const copilotHooksOff = (): boolean => setting((s) => s['disableAllHooks']);
