/**
 * Codex's form of the hook (learn.chatgpt.com/docs/hooks; run on 0.180.0).
 *   - The shell tool reports `tool_name: "Bash"` with its command in
 *     `tool_input.command`, whatever name the model used for it.
 *   - A rewrite is read only beside `permissionDecision: "allow"`, and only
 *     its `command`. An answer Codex does not accept makes it run the original
 *     command, so nothing goes in that is not needed.
 *   - Shell output has no replacement field. With `decision: "block"` after a
 *     call the model gets `reason` in place of the result and the turn goes on.
 */

import { clean, decide, type HookContext } from '../../decision.js';
import type { HookEvent } from '../claude-code/hook.js';

export async function codex(event: HookEvent, ctx: HookContext = {}): Promise<object | null> {
  if (event.hook_event_name === 'PostToolUse') {
    const found = clean(event.tool_response);
    return found && {
      decision: 'block',
      reason: `aquaman: the command ran, and secret patterns (${found.summary}) were removed from its output. The output:\n` +
        (typeof found.output === 'string' ? found.output : JSON.stringify(found.output)),
    };
  }
  if (event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'Bash') return null;
  const v = await decide('codex', event.tool_input?.['command'], event.cwd || process.cwd(), ctx);
  if (!v) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      ...('deny' in v ? { permissionDecision: 'deny', permissionDecisionReason: v.deny }
        : 'run' in v ? { permissionDecision: 'allow', updatedInput: { command: v.run } }
          : { additionalContext: v.tell }),
    },
  };
}
