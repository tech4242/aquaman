/**
 * Grok Build's two programs. One command serves both; the spelling of the
 * event name says which one asks.
 *
 * Terminal program `grok` (run on 2.0.31 with a stand-in model): Claude
 * Code's form, with the shell tool called `run_terminal_command`. The
 * rewritten input replaces the whole one, and an `updatedToolOutput` needs the
 * shape of the `tool_response` that was sent. A hook that fails or times out
 * lets the call through.
 *
 * App (read in the code of 3.36.19 and the documentation, not run):
 * `preToolUse` for the tool `Shell`. Takes `permission`, `user_message`,
 * `agent_message`, `updated_input` and `additional_context`; one of the wrong
 * type blocks the call. No `permission` leaves the question to the app. Shell
 * output cannot be replaced, so the handler warns.
 */

import { clean, decide, firstDir, type HookContext } from '../../decision.js';
import { claudeCode, type HookEvent } from '../claude-code/hook.js';

interface AppEvent extends HookEvent { workspace_roots?: unknown; tool_output?: unknown }

export async function grokBuild(event: AppEvent, ctx: HookContext = {}): Promise<object | null> {
  if (event.hook_event_name === 'postToolUse') {
    const found = clean(event.tool_output ?? event.tool_response);
    return found && {
      additional_context: `aquaman: this command's output contained secret patterns (${found.summary}). ` +
        `They were not removed. Treat the output as sensitive and do not repeat those values.`,
    };
  }
  if (event.hook_event_name !== 'preToolUse') return claudeCode(event, ctx, 'grok-build', ['run_terminal_command']);

  const input = event.tool_input ?? {};
  const cwd = firstDir(input['cwd'], input['working_directory'], event.cwd, event.workspace_roots);
  if (event.tool_name !== 'Shell' || !cwd) return null;
  const v = await decide('grok-build', input['command'], cwd, ctx);
  if (!v) return null;
  if ('deny' in v) return { permission: 'deny', user_message: v.deny, agent_message: v.deny };
  return {
    ...('run' in v ? { updated_input: { ...input, command: v.run } } : {}),
    ...(v.tell ? { additional_context: v.tell } : {}),
  };
}
