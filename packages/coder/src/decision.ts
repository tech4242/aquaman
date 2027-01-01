/**
 * What happens to a shell command an agent is about to run, and to the output
 * of a tool: the same for every host. The adapters read the host's event and
 * write the answer in the host's own form, and decide nothing.
 */

import * as fs from 'node:fs';
import { redact, redactDeep } from 'aquaman-proxy';
import { projectAt, ProjectError, parseRef } from './projects.js';
import { BrokerClient, BrokerError } from './broker-client.js';
import type { CodingAgent } from './hosts.js';

export interface HookContext {
  /** Override for testing. Defaults to a client on the default socket. */
  broker?: BrokerClient;
  /** Override projects.yaml path for testing. */
  projectsPath?: string;
}

/** Null: the command is none of aquaman's business and runs as it is. */
export type Verdict =
  | { deny: string }
  /** The command runs as it is; the agent is told why it has no keys. */
  | { tell: string }
  /** The command runs in this form instead. `own`: the agent wrote the wrapper itself, and this is what stands behind it. */
  | { run: string; tell?: string; own?: string }
  | null;

const WRAPPER = 'aquaman-coder exec';
const WRITTEN_WRAPPER = /\baquaman[- ]coder\s+exec\s+(?:(?:--raw|--for(?:\s+|=)[a-z-]+)\s+)*(?:--\s+)?/g;

/**
 * Keep the person's permission rules working on a rewritten command.
 *
 * The hosts match their rules against the text the hook returns, and a rule
 * never looks inside `sh -c '...'` or behind a wrapper: alone, the wrapper
 * would hide the real command from every deny and ask rule. Run on Claude
 * Code, Codex, Grok Build and Antigravity.
 *
 * So the original command stays in the text as its own top-level statement,
 * after an unconditional `exit`. The host splits the text into commands and
 * applies its own matcher to each, from every rule source. The shell never
 * reaches the tail: `exit` is a builtin, runs whether the wrapper succeeded or
 * could not start, and with no argument carries the wrapper's status. (Not
 * `exit $?`: Claude Code refuses to pre-check a command with a variable in it
 * when a rule asks.)
 */
export function withPermissionTail(wrapped: string, original: string): string {
  return `${wrapped}\nexit\n${original}`;
}

/**
 * Whether the command line starts with the `aquaman` or `aquaman-coder`
 * binary. Only the first word is looked at: a command that is not wrapped
 * runs without credentials and under the host's own permission rules, so
 * anything chained after it gains nothing by being here.
 */
export function isAquamanCommand(command: string): boolean {
  return /^\s*(?:aquaman|aquaman-coder)(?:\s|$)/.test(command);
}

/**
 * What runs as it is, because it needs no key: one of aquaman's own commands
 * by itself, except `get`, whose output is a value; and a `cd` by itself,
 * which in a shell of its own would change nothing for the next command.
 */
const ALONE = /^\s*(?:(?:aquaman|aquaman-coder)(?!\s+get(?:\s|$))|cd)(?:[ \t]+[^;&|<>`$()\n]*)?\s*$/;

/** The shell the hosts run commands in, which knows more than `sh` does. */
const SHELL = ['/bin/bash', '/usr/bin/bash'].some((p) => fs.existsSync(p)) ? 'bash' : 'sh';

/**
 * The text as one word of the shell. A quote in it is written `'"'"'` and not
 * with a backslash: Codex reads the words of a command only when none of them
 * has one, and a rule about a command it cannot read does not hold.
 */
const shellQuote = (s: string): string => `'${s.replaceAll("'", `'"'"'`)}'`;

const wrap = (agent: CodingAgent, command: string): string => withPermissionTail(`${WRAPPER} --for ${agent} -- ${SHELL} -c ${shellQuote(command)}`, command);

export async function decide(agent: CodingAgent, command: unknown, cwd: string, ctx: HookContext = {}): Promise<Verdict> {
  if (typeof command !== 'string' || command === '') return null;

  // The agent put the wrapper there itself: nothing to wrap, but the host's
  // rules have to see the command behind it all the same.
  const inside = command.replace(WRITTEN_WRAPPER, '');
  if (inside !== command) return { run: withPermissionTail(command, inside), own: inside };

  let match: ReturnType<typeof projectAt>;
  try {
    match = projectAt(cwd, ctx.projectsPath);
  } catch (err) {
    // aquaman's own commands are how the file is repaired.
    if (isAquamanCommand(command)) return null;
    const message = (err as Error).message.split('\n')[0];
    // A project of its own that cannot be used stops the commands in it and
    // nowhere else. A file that cannot be read at all says nothing about this
    // directory, so commands run, without credentials.
    if (err instanceof ProjectError) return { deny: `aquaman: ${message}, so this project's credentials cannot be injected. Find it with: aquaman coder doctor` };
    return { tell: `aquaman: its list of projects cannot be read (${message}), so commands run without credentials. Find it with: aquaman coder doctor` };
  }
  const names = Object.keys(match?.config.env ?? {});
  if (!match || names.length === 0 || ALONE.test(command)) return null;

  const broker = ctx.broker ?? new BrokerClient();
  try {
    await broker.health();
  } catch (err) {
    // aquaman's own commands are how the proxy gets started, so a stopped
    // proxy never blocks them, also not in a longer line: they go to the
    // host's normal permission handling.
    if (isAquamanCommand(command)) return null;
    // This hook runs inside the host's sandbox. `exec` meets the same wall,
    // runs the command without its keys and says so.
    if (err instanceof BrokerError && err.code === 'socket_blocked') return { run: wrap(agent, command) };
    // The client's own hint names the foreground command; the one below is the one an agent can use.
    const reason = (err as Error).message.split('Start it with:')[0]!.trim().replace(/\.$/, '');
    return {
      deny: `aquaman: proxy not reachable (${reason}), so this project's credentials ` +
        `cannot be injected. Start it with: aquaman init --agent ${agent}  ` +
        `(aquaman commands are not blocked; \`aquaman daemon\` runs in the foreground, use it in a terminal of your own)`,
    };
  }

  // Only a project with a credential to inject is wrapped. For any other the
  // command runs as the host would have run it, and the agent is told why.
  try {
    const refs = Object.entries(match.config.env).map(([name, ref]) => ({ ...parseRef(ref)!, routed: match.config.routes?.[name] !== undefined }));
    const { available, locked, unapproved = [] } = await broker.availability(refs);
    if (!available.some(Boolean)) {
      const without = `aquaman: this command runs without this project's credentials (${names.join(', ')})`;
      if (locked) {
        return { tell: `${without}, because the vault is locked. Only a person can unlock it: ask the user to run ` +
          `\`aquaman unlock\` in a terminal of their own and enter the vault's master password there. Do not run it yourself; it needs a terminal.` };
      }
      if (unapproved.length > 0) {
        return { tell: `${without}, because a person has not yet approved ${unapproved.join(', ')}. ` +
          `Ask with: ${unapproved.map((r) => `aquaman request ${r}`).join(' && ')} ` +
          `(the user answers a dialog on their machine; you never see the value).` };
      }
      return { tell: `${without}: none of them are in the vault yet. Ask for one with: aquaman request aquaman://<service>/<key> --env <NAME>` };
    }
  } catch (err) {
    // OpenClaw's own proxy is the one that runs. It hands nothing to anyone, so the wrapper would stop every command.
    if (err instanceof BrokerError && err.code === 'broker_disabled') {
      if (isAquamanCommand(command)) return null;
      return { deny: 'aquaman: the proxy that is running serves OpenClaw only, so this project\'s credentials cannot be injected. Start the one that serves both with: aquaman start' };
    }
    // A proxy that cannot answer still gets the wrapper, which stops the
    // command itself when it has nothing to inject.
  }

  return {
    run: wrap(agent, command),
    tell: `aquaman: wrapped command under \`${WRAPPER}\` so credentials (${names.join(', ')}) are injected ` +
      `from the vault only for the duration of this command.`,
  };
}

/** A tool's output with the secrets taken out and what they were, or null when there are none. Text stays text; anything else keeps its shape. */
export function clean(output: unknown): { output: unknown; summary: string } | null {
  if (output === undefined || output === null) return null;
  const r = typeof output === 'string' ? redact(output) : redactDeep(output);
  return r.findings.length === 0 ? null : { output: r.output, summary: r.findings.map((f) => `${f.kind}×${f.count}`).join(', ') };
}

/** The first of these that is an absolute path. A host that names none is left alone: the hook's own directory would be the wrong one. */
export const firstDir = (...dirs: unknown[]): string | undefined => dirs.flat().find((d): d is string => typeof d === 'string' && d.startsWith('/'));
