/**
 * Antigravity hook handler. Run with its terminal program `agy` 1.6.5 and a
 * stand-in model; its documentation says the app and the IDE read the same
 * hooks.
 *   - Sends `hookEventName`, `cwd` and `toolCall: { name, args }`; the shell
 *     tool is `run_command` with its command in `CommandLine`.
 *   - `overwrite` is merged into the arguments, so only `CommandLine` is
 *     sent. Permission rules see the rewritten command, so it keeps the
 *     original after an `exit` (`withPermissionTail()`): a deny rule held
 *     with it and did not without it.
 *   - No `decision` leaves the question to the host. `auto_approve` answers
 *     it for the person and is never sent.
 *   - A refusal is `decision: "deny"` with exit status 0. Any other exit
 *     status, a timeout and output that is not JSON let the call through.
 *   - `overwriteResult` replaces what the model gets of any tool's output.
 *   - PreToolUse has no field that tells the agent something without
 *     refusing the call, so a command that runs without credentials runs
 *     without a word.
 */

import { redact } from 'aquaman-proxy';
import { handlePreToolUse, type HookContext, type HookEvent } from '../claude-code/hook.js';

export interface AntigravityEvent {
  hookEventName?: string;
  cwd?: string;
  workspacePaths?: unknown;
  toolCall?: { name?: string; args?: Record<string, unknown> };
  result?: unknown;
}

export async function handleAntigravityHook(event: AntigravityEvent, ctx: HookContext = {}): Promise<Record<string, unknown> | null> {
  if (event.hookEventName === 'PostToolUse') {
    if (typeof event.result !== 'string' || process.env['AQUAMAN_DISABLE_OUTPUT_REWRITE'] === '1') return null;
    const { output, findings } = redact(event.result);
    return findings.length > 0 ? { overwriteResult: output } : null;
  }
  if (event.hookEventName !== 'PreToolUse' || event.toolCall?.name !== 'run_command') return null;
  const roots = Array.isArray(event.workspacePaths) ? event.workspacePaths : [];
  const cwd = [event.cwd, ...roots].find((d): d is string => typeof d === 'string' && d.startsWith('/'));
  if (!cwd) return null;
  const asBash: HookEvent = { tool_name: 'Bash', tool_input: { command: event.toolCall.args?.['CommandLine'] }, cwd };
  const out = (await handlePreToolUse(asBash, { ...ctx, host: 'antigravity' }))?.hookSpecificOutput;
  if (out?.['permissionDecision'] === 'deny') return { decision: 'deny', reason: out['permissionDecisionReason'] };
  const command = (out?.['updatedInput'] as { command?: unknown } | undefined)?.command;
  return typeof command === 'string' ? { overwrite: { CommandLine: command } } : null;
}
