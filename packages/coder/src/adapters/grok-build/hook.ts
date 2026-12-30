/**
 * Grok Build hook handler, for its two programs. One command serves both; the
 * spelling of the event name says which one asks, and each is answered in its
 * own form.
 *
 * Terminal program `grok` (run on 2.0.31 with a stand-in model):
 *   - Sends `hook_event_name: "PreToolUse"`, `tool_name:
 *     "run_terminal_command"`, `tool_input: { command, description }`, `cwd`.
 *   - `hookSpecificOutput.updatedInput` replaces the whole input: one that
 *     lacks `description` is refused by the tool, so everything is sent back.
 *   - Its permission rules see the rewritten command, as Claude Code's do, so
 *     the rewrite keeps the original after an `exit` (`withPermissionTail()`).
 *     A deny rule on the original held with it and did not without it.
 *   - `updatedToolOutput` replaces what the model gets when it has the shape
 *     of the `tool_response` the hook was sent.
 *   - A hook that fails or times out lets the call through.
 *
 * App (read in the code of 3.36.19 and the documentation, not run):
 *   - Sends `hook_event_name: "preToolUse"`, `tool_name: "Shell"`,
 *     `tool_input: { command, cwd }`, `workspace_roots`.
 *   - Takes `permission`, `user_message`, `agent_message`, `updated_input`
 *     and `additional_context`; one of the wrong type blocks the call, so
 *     nothing else is sent. No `permission` leaves the question to the app.
 *   - Shell output cannot be replaced, so the handler warns.
 */

import { redact, redactDeep } from 'aquaman-proxy';
import { handlePostToolUse, handlePreToolUse, type HookContext, type HookDecision, type HookEvent } from '../claude-code/hook.js';

/** What the app sends beside the fields it shares with the others. */
interface AppEvent extends HookEvent { workspace_roots?: unknown; tool_output?: unknown }

export async function handleGrokHook(event: HookEvent, ctx: HookContext = {}): Promise<HookDecision | Record<string, unknown> | null> {
  switch (event.hook_event_name) {
    case 'PreToolUse':
      if (event.tool_name !== 'run_terminal_command') return null;
      return handlePreToolUse({ ...event, tool_name: 'Bash' }, { ...ctx, host: 'grok-build' });
    case 'PostToolUse':
      return handlePostToolUse(event, ctx);
    case 'preToolUse':
      return appPreToolUse(event as AppEvent, ctx);
    case 'postToolUse':
      return appPostToolUse(event as AppEvent);
    default:
      return null;
  }
}

async function appPreToolUse(event: AppEvent, ctx: HookContext): Promise<Record<string, unknown> | null> {
  if (event.tool_name !== 'Shell') return null;
  const input = event.tool_input ?? {};
  const roots = Array.isArray(event.workspace_roots) ? event.workspace_roots : [];
  const cwd = [input['cwd'], input['working_directory'], event.cwd, ...roots].find((d): d is string => typeof d === 'string' && d.startsWith('/'));
  // The handler would otherwise take the directory it runs in, which is the app's.
  if (!cwd) return null;
  const out = (await handlePreToolUse({ tool_name: 'Bash', tool_input: input, cwd }, { ...ctx, host: 'grok-build' }))?.hookSpecificOutput;
  if (!out) return null;
  if (out['permissionDecision'] === 'deny') {
    return { permission: 'deny', user_message: out['permissionDecisionReason'], agent_message: out['permissionDecisionReason'] };
  }
  return {
    ...(out['updatedInput'] ? { updated_input: out['updatedInput'] } : {}),
    ...(out['additionalContext'] ? { additional_context: out['additionalContext'] } : {}),
  };
}

function appPostToolUse(event: AppEvent): Record<string, unknown> | null {
  const out = event.tool_output ?? event.tool_response;
  if (out === undefined || out === null) return null;
  const { findings } = typeof out === 'string' ? redact(out) : redactDeep(out);
  if (findings.length === 0) return null;
  return {
    additional_context:
      `aquaman: this command's output contained secret patterns (${findings.map((f) => `${f.kind}×${f.count}`).join(', ')}). ` +
      `They were not removed. Treat the output as sensitive and do not repeat those values.`,
  };
}
