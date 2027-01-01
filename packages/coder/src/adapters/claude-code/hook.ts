/**
 * Claude Code's form of the hook (https://code.claude.com/docs/en/hooks).
 *   - PreToolUse sets no variables, so a command gets its keys by being
 *     rewritten through `updatedInput`. No `permissionDecision` goes with it:
 *     whether the command runs is the host's question to the person.
 *   - Monitor runs a shell command too, and takes a rewritten one the same way.
 *   - PostToolUse fires for a call that succeeded, for every tool, and
 *     `updatedToolOutput` replaces what the model gets. The output of a call
 *     that failed cannot be replaced by any hook.
 */

import { clean, decide, type HookContext } from '../../decision.js';

export interface HookEvent {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  cwd?: string;
}

/** Grok Build's terminal program takes the same answers under another tool name. */
export async function claudeCode(event: HookEvent, ctx: HookContext = {}, agent: 'claude-code' | 'grok-build' = 'claude-code', shells = ['Bash', 'Monitor']): Promise<object | null> {
  const say = (out: object): object => ({ hookSpecificOutput: { hookEventName: event.hook_event_name, ...out } });
  if (event.hook_event_name === 'PostToolUse') {
    const found = clean(event.tool_response);
    return found && say({
      updatedToolOutput: found.output,
      additionalContext: `aquaman: redacted secret patterns from this tool's output (${found.summary}) before it reached the transcript. ` +
        `The underlying data still exists at its source — treat it as sensitive.`,
    });
  }
  if (event.hook_event_name !== 'PreToolUse' || !shells.includes(event.tool_name ?? '')) return null;
  const v = await decide(agent, event.tool_input?.['command'], event.cwd || process.cwd(), ctx);
  if (!v) return null;
  if ('deny' in v) return say({ permissionDecision: 'deny', permissionDecisionReason: v.deny });
  return say({
    ...('run' in v ? { updatedInput: { ...event.tool_input, command: v.run } } : {}),
    ...(v.tell ? { additionalContext: v.tell } : {}),
  });
}
