/**
 * Antigravity's form of the hook. Its terminal program `agy`, the app
 * and the IDE read the same hooks.
 *   - The shell tool is `run_command` with its command in `CommandLine`, and
 *     `overwrite` is merged into the arguments.
 *   - No `decision` leaves the question to the host. `auto_approve` answers
 *     it for the person and is never sent.
 *   - A refusal is `decision: "deny"` with exit status 0. Any other exit
 *     status, a timeout and output that is not JSON let the call through.
 *   - `overwriteResult` replaces what the model gets of any tool's output.
 *   - Nothing before a call tells the agent something without refusing it, so
 *     a command that runs without credentials runs without a word.
 */

import { clean, decide, firstDir, type HookContext } from '../../decision.js';

export interface AntigravityEvent {
  hookEventName?: string;
  cwd?: string;
  workspacePaths?: unknown;
  toolCall?: { name?: string; args?: Record<string, unknown> };
  result?: unknown;
}

export async function antigravity(event: AntigravityEvent, ctx: HookContext = {}): Promise<object | null> {
  if (event.hookEventName === 'PostToolUse') {
    const found = typeof event.result === 'string' ? clean(event.result) : null;
    return found && { overwriteResult: found.output };
  }
  // The tool names the folder it runs the command in, which need not be the session's.
  const cwd = firstDir(event.toolCall?.args?.['Cwd'], event.cwd, event.workspacePaths);
  if (event.hookEventName !== 'PreToolUse' || event.toolCall?.name !== 'run_command' || !cwd) return null;
  const v = await decide('antigravity', event.toolCall.args?.['CommandLine'], cwd, ctx);
  if (!v) return null;
  if ('deny' in v) return { decision: 'deny', reason: v.deny };
  return 'run' in v ? { overwrite: { CommandLine: v.run } } : null;
}
