/**
 * Grok Build setup. Grok Build (formerly Cursor) is two programs that keep
 * their hooks in two files. Setup writes the one of each program that is
 * used here, because `grok` reports the entries of the app's file as errors
 * at every start (it reads that file and does not run it):
 *
 *   - The terminal program `grok` reads every `*.json` in `~/.grok/hooks/`
 *     (`$GROK_HOME/hooks/`), in Claude Code's nested form. The file here is
 *     aquaman's alone. Run on 2.0.31: hooks from the person's own directory
 *     need no trust step, the matcher `Bash` stands for its shell tool, and a
 *     handler without `timeout` is given 5 seconds.
 *   - The app reads `~/.cursor/hooks.json`: `{ version: 1, hooks: {
 *     preToolUse: [{ command, matcher, timeout }] } }`, handlers listed
 *     directly under the event. Read in the code of the app 3.36.19 and its
 *     documentation.
 *
 * Other entries in the app's file are left as they are.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { changeSettings, hasAquaman, readSettings, withoutAquaman, type FileChange } from '../settings-file.js';

export const GROK_HOOK_COMMAND = 'aquaman-coder hook --host grok-build';
const TIMEOUT = 30;

export interface GrokPaths { terminal: string; app: string }

export function grokHookPaths(): GrokPaths {
  return {
    terminal: path.join(process.env['GROK_HOME'] || path.join(os.homedir(), '.grok'), 'hooks', 'aquaman.json'),
    app: path.join(os.homedir(), '.cursor', 'hooks.json'),
  };
}

/** Which of the two is used here, by the folder each keeps its settings in. Neither yet: the terminal program. */
export function grokUsed(paths: GrokPaths = grokHookPaths()): { terminal: boolean; app: boolean } {
  const app = fs.existsSync(path.dirname(paths.app));
  const onPath = (process.env['PATH'] ?? '').split(path.delimiter).some((d) => path.isAbsolute(d) && fs.existsSync(path.join(d, 'grok')));
  return { app, terminal: !app || onPath || fs.existsSync(path.dirname(path.dirname(paths.terminal))) };
}

export function installGrokHooks(paths: GrokPaths = grokHookPaths()): FileChange[] {
  // Both are read before either is written, so a file that cannot be changed leaves the other as it was.
  readSettings(paths.terminal);
  readSettings(paths.app);
  const used = grokUsed(paths);
  return [
    ...(used.terminal ? [changeSettings(paths.terminal, (data) => {
      data['hooks'] ??= {};
      for (const [event, matcher] of [['PreToolUse', 'Bash'], ['PostToolUse', '*']] as const) {
        if (hasAquaman(data['hooks'][event])) continue;
        (data['hooks'][event] ??= []).push({ matcher, hooks: [{ type: 'command', command: GROK_HOOK_COMMAND, timeout: TIMEOUT }] });
      }
    })] : []),
    ...(used.app ? [changeSettings(paths.app, (data) => {
      data['version'] ??= 1;
      data['hooks'] ??= {};
      for (const event of ['preToolUse', 'postToolUse']) {
        if (hasAquaman(data['hooks'][event])) continue;
        (data['hooks'][event] ??= []).push({ command: GROK_HOOK_COMMAND, matcher: 'Shell', timeout: TIMEOUT });
      }
    })] : []),
  ];
}

export function uninstallGrokHooks(paths: GrokPaths = grokHookPaths()): FileChange[] {
  readSettings(paths.terminal);
  readSettings(paths.app);
  return [paths.terminal, paths.app].map((file) => changeSettings(file, (data) => {
    if (!data['hooks']) return;
    const had = JSON.stringify(data['hooks']);
    withoutAquaman(data['hooks']);
    if (JSON.stringify(data['hooks']) === had) return;
    if (Object.keys(data['hooks']).length === 0) delete data['hooks'];
    // What setup made and nobody added to goes as a whole.
    if (Object.keys(data).length === 1 && data['version'] === 1) delete data['version'];
  }, true));
}

export interface GrokHookStatus {
  terminal: boolean;
  app: boolean;
  /** Every program used here has the hook. */
  complete: boolean;
}

export function grokHookStatus(paths: GrokPaths = grokHookPaths()): GrokHookStatus {
  const has = (file: string, event: string): boolean => {
    try { return hasAquaman(readSettings(file)?.['hooks']?.[event]); } catch { return false; }
  };
  const used = grokUsed(paths);
  const terminal = has(paths.terminal, 'PreToolUse'), app = has(paths.app, 'preToolUse');
  return { terminal, app, complete: (terminal || !used.terminal) && (app || !used.app) };
}
