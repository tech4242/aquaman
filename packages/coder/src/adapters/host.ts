/**
 * What the rest of aquaman-coder needs to know about one agent. An adapter is
 * a folder with one of these: `setup.ts` reads and writes the agent's
 * settings, `hook.ts` its form of events and answers, `index.ts` this object.
 * What happens to a command is decided in `decision.ts`, for all of them.
 */

import type { HookContext } from '../decision.js';
import type { FileChange, Json } from './settings-file.js';

export interface Check { name: string; ok: boolean; detail?: string; fix?: string }
export interface Problem { text: string; fix?: string }

export interface Host {
  title: string;
  /** Its answer to one hook event. An error blocks the call where the agent can do that. */
  answer: (event: any, ctx?: HookContext) => Promise<object | null>;
  /** The files setup writes; only those of programs that are used here. */
  paths: () => string[];
  /** Every program of it that is used here has the hook. */
  installed: () => boolean;
  /** Where the agent is several programs: one of them has the hook. */
  some?: () => boolean;
  install: (opts?: { failClosed?: boolean }) => FileChange[];
  uninstall: () => FileChange[];
  /** The file in a project it reads instructions from, and the folder it reads skills from. */
  instructions: 'CLAUDE.md' | 'AGENTS.md';
  skills: (home: string) => string;
  /** What only a person can do before it works. `fresh`: the hook was written just now. */
  steps: (now: { hook: boolean; fresh: boolean }) => string[];
  /** Said once after setup. */
  note?: () => string;
  /** Why it gets no keys although the hook is in its settings. */
  problem?: (settings: Json[]) => Problem | undefined;
  /** For doctor, when it is connected. `folders` are those of the person's projects. */
  checks: (folders: string[]) => Check[];
}

export const restart = (title: string): string => `restart ${title} (or start a new session) so it loads the hooks`;

/** For those whose sandbox has no setting that opens one socket. */
export const sandboxAsks = (title: string): string =>
  `A command that ${title} runs in its sandbox cannot reach aquaman, so it runs without the project's keys and says so. The agent can then run it outside the sandbox, which you are asked about.`;
