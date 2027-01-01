/**
 * Stdio entry point: one JSON event on stdin, the agent's answer on stdout
 * with exit status 0, or an error on stderr with 2, which blocks the call in
 * Claude Code, Codex and the Grok Build app.
 */

import type { HookContext } from './decision.js';
import { HOSTS, type CodingAgent } from './hosts.js';

export async function runHook(agent: CodingAgent, ctx: HookContext = {}): Promise<number> {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  try {
    let event: unknown;
    try { event = JSON.parse(stdin); } catch (err) { throw new Error(`malformed hook input: ${(err as Error).message}`); }
    const answer = await HOSTS[agent].answer(event, ctx);
    if (answer) process.stdout.write(JSON.stringify(answer));
    return 0;
  } catch (err) {
    process.stderr.write(`aquaman-coder: hook failed: ${(err as Error).message}\n`);
    return 2;
  }
}
