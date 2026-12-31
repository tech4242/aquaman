/**
 * The agents aquaman-coder works with. One more is a folder under `adapters/`
 * and a line in each of the two lists here.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { host as claudeCode } from './adapters/claude-code/index.js';
import { host as codex } from './adapters/codex/index.js';
import { host as grokBuild } from './adapters/grok-build/index.js';
import { host as antigravity } from './adapters/antigravity/index.js';
import { host as copilot } from './adapters/copilot/index.js';
import type { Check, Host, Problem } from './adapters/host.js';
import { readSettings, type Json } from './adapters/settings-file.js';

export const CODING_AGENTS = ['claude-code', 'codex', 'grok-build', 'antigravity', 'copilot'] as const;
export type CodingAgent = (typeof CODING_AGENTS)[number];
export const isCodingAgent = (name: string): name is CodingAgent => (CODING_AGENTS as readonly string[]).includes(name);

export const HOSTS: Record<CodingAgent, Host> = { 'claude-code': claudeCode, codex, 'grok-build': grokBuild, antigravity, copilot };

/** What `status --json` says of each; the proxy's `aquaman agents`, and so the Mac app, take it from there. */
export interface AgentState {
  name: CodingAgent;
  title: string;
  /** The hook that hands out keys is in the settings; null when they cannot be read. */
  connected: boolean | null;
  /** Why a connected agent gets no keys all the same, or why nothing can be said. */
  problem?: Problem;
  paths: string[];
}

export function agentState(name: CodingAgent): AgentState {
  const host = HOSTS[name];
  const paths = host.paths();
  const settings: Json[] = [];
  for (const file of paths) {
    try { settings.push(readSettings(file) ?? {}); } catch (err) {
      return { name, title: host.title, connected: null, paths, problem: { text: `${(err as Error).message.split('\n')[0]!.replace(/^Existing /, '').slice(0, 300)}. aquaman does not change it` } };
    }
  }
  const connected = (host.some ?? host.installed)();
  const problem = connected ? host.problem?.(settings) : undefined;
  return { name, title: host.title, connected, paths, ...(problem ? { problem } : {}) };
}

/** Doctor's look at the agents: at least one is connected, and each that is gets its keys. */
export function agentChecks(agents: readonly CodingAgent[], folders: string[]): Check[] {
  const states = agents.map(agentState);
  if (states.every((a) => a.connected === false)) {
    // Set up with --no-hooks: nothing is in the agent's settings, on purpose, and the skill says how to run a command.
    if (agents.length > 1 && folders.length > 0 && agents.some((a) => fs.existsSync(path.join(HOSTS[a].skills(os.homedir()), 'aquaman-credentials', 'SKILL.md')))) {
      return [{ name: 'agent hooks', ok: true, detail: 'none, so agents run a command that needs a key as `aquaman-coder exec -- <command>`' }];
    }
    return [{
      name: 'agent hooks', ok: false,
      detail: agents.length === 1 ? `${states[0]!.title} is not connected to aquaman` : 'no coding agent is connected to aquaman',
      fix: agents.length === 1 ? `aquaman agents connect ${agents[0]}` : `aquaman agents connect claude-code   (or: ${CODING_AGENTS.slice(1).join(', ')})`,
    }];
  }
  return states.flatMap((a) => a.connected === null ? [{ name: `${a.title} settings`, ok: false, detail: a.problem!.text }] : a.connected ? HOSTS[a.name].checks(folders) : []);
}
