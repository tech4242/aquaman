/**
 * Copilot CLI's form of the hook (https://docs.github.com/en/copilot/reference/hooks-reference).
 *   - Under the event names in capitals the shell tool is called `Bash`, and
 *     the answer has Copilot's own fields: `modifiedArgs` stands in for all of
 *     the arguments, `modifiedResult` for what the model gets of a call that
 *     succeeded.
 *   - No `permissionDecision` leaves the question to the host.
 *   - Nothing before a call tells the agent something without refusing it, so
 *     a command that runs without credentials runs without a word.
 *   - A hook that ends with an error refuses the call (see `setup.ts`); one
 *     that takes too long lets it through.
 */

import { clean, decide, firstDir, type HookContext } from '../../decision.js';

export interface CopilotEvent {
  hook_event_name?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_result?: { text_result_for_llm?: unknown };
}

export async function copilot(event: CopilotEvent, ctx: HookContext = {}): Promise<object | null> {
  if (event.hook_event_name === 'PostToolUse') {
    const text = event.tool_result?.text_result_for_llm;
    const found = typeof text === 'string' ? clean(text) : null;
    return found && { modifiedResult: { resultType: 'success', textResultForLlm: found.output } };
  }
  const input = event.tool_input as Record<string, unknown> | null | undefined;
  const cwd = firstDir(event.cwd);
  if (event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'Bash' || typeof input !== 'object' || !input || !cwd) return null;
  const v = await decide('copilot', input['command'], cwd, ctx);
  if (!v) return null;
  if ('deny' in v) return { permissionDecision: 'deny', permissionDecisionReason: v.deny };
  return 'run' in v ? { modifiedArgs: { ...input, command: v.run } } : null;
}
