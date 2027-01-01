/**
 * Approval on Linux: the person's login password, checked by polkit.
 *
 * A dialog drawn by a program the daemon starts (zenity) is shown on whatever
 * display the daemon was started with, and a program running as the user can
 * start the daemon on a display of its own and press Allow there. polkit asks
 * for the account's password through its own setuid helper and PAM, and only
 * that helper can tell polkitd the authentication succeeded, so a program
 * running as the user cannot produce an approval without the password.
 *
 * What it takes: one policy file under /usr/share/polkit-1/actions, written
 * by root (`aquaman polkit install`). polkit has no per-user directory. The
 * file names the users who may pass details, which is how the reference or
 * the address reaches the text the person reads.
 *
 * The daemon checks its own process: `pkcheck --process <pid>,<start>,<uid>
 * --allow-user-interaction`, started by absolute path with a fixed
 * environment (a `DBUS_SYSTEM_BUS_ADDRESS` of the caller's would point it at
 * a bus where anything answers "authorized").
 *
 * Limits, stated wherever this is documented: it proves the password was
 * typed into some polkit agent, not that the person read the text; a program
 * running as the user can register its own agent for the daemon's process,
 * and deny, dismiss or imitate the prompt; an account with no password is
 * approved without a prompt, and the daemon cannot tell.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';

export const PKCHECK = '/usr/bin/pkcheck';
export const PKTTYAGENT = '/usr/bin/pkttyagent';
export const POLKIT_ACTIONS_DIR = '/usr/share/polkit-1/actions';
export const POLKIT_POLICY_FILE = `${POLKIT_ACTIONS_DIR}/sh.aquaman.policy`;
export const POLKIT_INSTALL_FIX = 'Set up approval by password once, as root: sudo aquaman polkit install';

/** The environment of every polkit tool aquaman starts. Nothing is inherited. */
export const POLKIT_ENV: Readonly<Record<string, string>> = Object.freeze({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' });

/**
 * One action per decision, each with wording of its own. `$(name)` is filled
 * by polkit from a detail the daemon passes; the wording holds no character
 * that means something in XML or in Pango markup, which some agents render.
 */
export const POLKIT_ACTIONS = {
  'hand-out': {
    description: 'Let commands be given a stored credential',
    message: 'aquaman: let commands in a project that binds $(ref) be given its value. Other software running as you can then ask aquaman for it. Cancel if you did not expect this.',
    details: ['ref'],
  },
  route: {
    description: 'Let an app use a stored credential through the proxy',
    message: 'aquaman: let an app be routed to $(ref). The app gets a local token and aquaman adds the key to its requests. The app is not given the key. Cancel if you did not expect this.',
    details: ['ref'],
  },
  link: {
    description: 'Read an existing vault item as a credential and hand it out',
    message: 'aquaman: read the vault item $(item) as $(ref), and let commands in a project that binds it be given its value. Cancel if you did not expect this.',
    details: ['ref', 'item'],
  },
  'link-route': {
    description: 'Read an existing vault item as a credential for a routed app',
    message: 'aquaman: read the vault item $(item) as $(ref) for an app routed through the proxy. The app is not given the value. Cancel if you did not expect this.',
    details: ['ref', 'item'],
  },
  'link-only': {
    description: 'Read an existing vault item as a credential the proxy adds',
    message: 'aquaman: read the vault item $(item) as $(ref). The proxy adds it to requests and it is not handed to commands. Cancel if you did not expect this.',
    details: ['ref', 'item'],
  },
  service: {
    description: 'Send credentials to a service that is not built in',
    message: 'aquaman: send the credentials stored for the service $(service) to $(to). Cancel if you did not expect this or do not know the address.',
    details: ['service', 'to'],
  },
  'service-oauth': {
    description: 'Send credentials and a client secret to a service that is not built in',
    message: 'aquaman: send the credentials stored for the service $(service) to $(to), and its client secret to $(token). Cancel if you did not expect this or do not know the addresses.',
    details: ['service', 'to', 'token'],
  },
  'login-item': {
    description: 'Start the aquaman daemon at every login',
    message: 'aquaman: start at every login and keep running in the background, as the command $(run) with the config directory $(config). To remove it later: aquaman service uninstall. Cancel if you did not expect this.',
    details: ['run', 'config'],
  },
  'key-move': {
    description: 'Move a key from a project file into a vault',
    message: 'aquaman: move the key $(name) out of $(file) into $(vault). A local token takes its place and aquaman adds the key to requests to $(service). Cancel if you did not expect this.',
    details: ['name', 'file', 'service', 'vault'],
  },
  'key-restore': {
    description: 'Write a key from the vault back into a project file',
    message: 'aquaman: write the key $(name) back into $(file) as plain text, where every program running as you can read it. Cancel if you did not expect this.',
    details: ['name', 'file'],
  },
  'key-replace': {
    description: 'Replace a stored key with a new one',
    message: 'aquaman: replace the stored key for $(service), used by $(project), with the one just typed. Cancel if you did not expect this.',
    details: ['service', 'project'],
  },
  'agent-on': {
    description: 'Give an agent access to the stored keys again',
    message: 'aquaman: let $(agent) use your stored keys again. You ended its access before. Cancel if you did not expect this.',
    details: ['agent'],
  },
  'vault-add': {
    description: 'Let aquaman use another vault as well',
    message: 'aquaman: use $(vault) as well. Keys that aquaman stored there before are used again, and new keys can be stored there. Cancel if you did not expect this.',
    details: ['vault'],
  },
  'vault-use': {
    description: 'Store new keys in another vault',
    message: 'aquaman: store new keys in $(vault) from now on. Keys that are stored already stay where they are. Cancel if you did not expect this.',
    details: ['vault'],
  },
  'vault-choose': {
    description: 'Store new keys in another place of a vault',
    message: 'aquaman: store new keys in $(vault) from now on. Anyone who can open that place can read the keys in it. Keys that are stored already stay where they are. Cancel if you did not expect this.',
    details: ['vault'],
  },
  'vault-place': {
    description: 'Store new keys in another place of a vault, and move the stored ones there',
    message: 'aquaman: store new keys in $(vault) from now on, and move these stored keys there from $(from): $(keys). Anyone who can open that place can read the keys in it. Cancel if you did not expect this.',
    details: ['vault', 'keys', 'from'],
  },
  'vault-project': {
    description: 'Store the new keys of one project in another place of a vault',
    message: 'aquaman: store new keys of the project $(project) in $(vault) from now on. Anyone who can open that place can read the keys in it. Cancel if you did not expect this.',
    details: ['project', 'vault'],
  },
  'vault-move': {
    description: 'Move a stored key to another place of a vault',
    message: 'aquaman: move the stored key $(key) to $(vault). Anyone who can open that place can read the keys in it. Cancel if you did not expect this.',
    details: ['key', 'vault'],
  },
  'audit-accept': {
    description: 'Accept the audit log as it is',
    message: 'aquaman: accept the audit log as it is now, $(log) entries. Entries that are missing are then no longer reported by aquaman audit verify. Cancel if you did not expect this.',
    details: ['log'],
  },
} as const satisfies Record<string, { description: string; message: string; details: readonly string[] }>;

export type PolkitAction = keyof typeof POLKIT_ACTIONS;

export const polkitActionId = (action: PolkitAction): string => `sh.aquaman.${action}`;

const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}\$?$/;

export function isPolkitUserName(name: string): boolean {
  return USER_NAME.test(name);
}

/** The users an installed policy file names as owners, or [] for text that is not ours. */
export function policyOwners(text: string): string[] {
  const m = /<annotate key="org\.freedesktop\.policykit\.owner">([^<]*)<\/annotate>/.exec(text);
  if (!m) return [];
  return [...new Set(m[1].split(/\s+/).filter((part) => part.startsWith('unix-user:')).map((part) => part.slice('unix-user:'.length)).filter(isPolkitUserName))].sort();
}

/**
 * The policy file. Every default is `auth_self`: the password each time. A
 * `_keep` form would let any program running as the user reuse one
 * authentication for some minutes. The owner annotation lists users, never a
 * group: polkit compares the caller as a user.
 */
export function polkitPolicy(owners: string[]): string {
  const names = [...new Set(owners)].sort();
  for (const name of names) if (!isPolkitUserName(name)) throw new Error(`not a user name: ${JSON.stringify(name)}`);
  if (names.length === 0) throw new Error('the policy file needs at least one user');
  const owner = names.map((name) => `unix-user:${name}`).join(' ');
  const actions = (Object.keys(POLKIT_ACTIONS) as PolkitAction[]).map((action) => [
    `  <action id="${polkitActionId(action)}">`,
    `    <description>${POLKIT_ACTIONS[action].description}</description>`,
    `    <message>${POLKIT_ACTIONS[action].message}</message>`,
    '    <defaults>',
    '      <allow_any>auth_self</allow_any>',
    '      <allow_inactive>auth_self</allow_inactive>',
    '      <allow_active>auth_self</allow_active>',
    '    </defaults>',
    `    <annotate key="org.freedesktop.policykit.owner">${owner}</annotate>`,
    '  </action>',
  ].join('\n'));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE policyconfig PUBLIC "-//freedesktop//DTD PolicyKit Policy Configuration 1.0//EN"',
    ' "http://www.freedesktop.org/standards/PolicyKit/1/policyconfig.dtd">',
    '<policyconfig>',
    '  <vendor>aquaman</vendor>',
    '  <vendor_url>https://aquaman.sh</vendor_url>',
    ...actions,
    '</policyconfig>',
    '',
  ].join('\n');
}

/** Characters a detail may hold: none that means something in Pango markup or to a terminal. */
const DETAIL_SAFE = /^[A-Za-z0-9._/:#@%+=,~ -]*$/;
export const POLKIT_DETAIL_MAX = 200;

/** A detail as it is passed, or null when the text cannot be shown as it is. */
export function polkitDetail(text: string): string | null {
  return text.length > 0 && text.length <= POLKIT_DETAIL_MAX && DETAIL_SAFE.test(text) && text.trim() === text ? text : null;
}

export interface PolkitRun { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type PolkitRunner = (binary: string, args: string[], seconds: number) => Promise<PolkitRun>;

/** Starts a polkit tool by absolute path, with no shell and the fixed environment, and stops it after `seconds`. */
export const runPolkitTool: PolkitRunner = (binary, args, seconds) => new Promise((resolve) => {
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...POLKIT_ENV } });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stdout.setEncoding('utf-8').on('data', (c: string) => { if (stdout.length < 4096) stdout += c; });
  child.stderr.setEncoding('utf-8').on('data', (c: string) => { if (stderr.length < 4096) stderr += c; });
  // polkit has no timeout of its own. Killing the check makes the agent take its dialog down.
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, seconds * 1000);
  child.on('error', (err) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: err.message, timedOut }); });
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
});

export interface PolkitSubject { pid: number; startTime: string; uid: number }

/** The start time of a process as /proc reports it (field 22), which polkit compares so a reused pid is not mistaken for the process. */
export function processStartTime(pid: number | 'self', readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf-8')): string | null {
  let stat: string;
  try {
    stat = readFile(`/proc/${pid}/stat`);
  } catch {
    return null;
  }
  // The command name is in brackets and may hold spaces and brackets itself; fields are counted after the last one.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const start = fields[19];
  return start !== undefined && /^[0-9]+$/.test(start) ? start : null;
}

export function ownSubject(): PolkitSubject | null {
  const startTime = processStartTime('self');
  const uid = process.getuid?.();
  return startTime === null || uid === undefined ? null : { pid: process.pid, startTime, uid };
}

/** Why a tool at this path is not started: it has to be root's and nobody else's to write. */
export function untrustedToolReason(file: string, stat: (file: string) => fs.Stats = fs.statSync): string | null {
  let s: fs.Stats;
  try {
    s = stat(file);
  } catch {
    return `${file} is not installed`;
  }
  if (!s.isFile()) return `${file} is not a file`;
  if (s.uid !== 0) return `${file} is not owned by root`;
  if ((s.mode & 0o022) !== 0) return `${file} can be written by others than root`;
  return null;
}

export type PolkitOutcome =
  | { outcome: 'approved' }
  | { outcome: 'declined' }
  | { outcome: 'timeout' }
  | { outcome: 'unavailable'; reason: string; fix?: string };

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 300);
}

function policyFileInstalled(): boolean {
  try { return fs.lstatSync(POLKIT_POLICY_FILE).isFile(); } catch { return false; }
}

function installedPolicy(): string | null {
  try { return fs.readFileSync(POLKIT_POLICY_FILE, 'utf-8'); } catch { return null; }
}

/** What a failed check means. Told apart by the exit code and by the words polkit prints, which are the same on 0.105, 122 and 127. */
function unavailable(r: PolkitRun, policyInstalled: () => boolean = policyFileInstalled): PolkitOutcome {
  const text = oneLine(r.stderr);
  if (r.timedOut) return { outcome: 'unavailable', reason: 'polkit did not answer, so it could not check the approval', fix: 'Run: aquaman doctor' };
  if (r.code === null) return { outcome: 'unavailable', reason: `polkit is not installed (${text || 'pkcheck could not be started'})`, fix: 'Install polkit with your package manager, then: sudo aquaman polkit install' };
  if (/is not registered/.test(text)) return { outcome: 'unavailable', reason: 'approval by password is not set up on this machine', fix: POLKIT_INSTALL_FIX };
  // polkit 122 refuses the details before it looks the action up, so it says this with no policy file at all too.
  if (/Only trusted callers/.test(text)) {
    return { outcome: 'unavailable', reason: policyInstalled() ? 'the installed policy file does not name your user' : 'approval by password is not set up on this machine', fix: POLKIT_INSTALL_FIX };
  }
  if (/no agent is available/.test(text)) {
    return {
      outcome: 'unavailable',
      reason: 'polkit has nowhere to ask for your password: no authentication agent is running for the daemon',
      fix: 'Run the command in a terminal (the password is then asked there), or start the daemon inside your desktop session',
    };
  }
  if (/ServiceUnknown|Could not connect|No such file or directory/.test(text)) return { outcome: 'unavailable', reason: 'polkit is not running on this machine', fix: 'Install and start polkit, then: sudo aquaman polkit install' };
  return { outcome: 'unavailable', reason: `polkit could not check the approval (exit ${r.code}${text ? `: ${text}` : ''})`, fix: 'Run: aquaman doctor' };
}

export interface PolkitCheckOptions {
  action: PolkitAction;
  /** One value per detail the action's message names. */
  details: Record<string, string>;
  seconds: number;
  subject?: PolkitSubject | null;
  run?: PolkitRunner;
  /** Why pkcheck is not to be started, or null. */
  toolProblem?: () => string | null;
  policyInstalled?: () => boolean;
  /** Ask on the terminal of this process when no agent is running for it. For a command, never for the daemon. */
  internalAgent?: boolean;
}

/**
 * Ask polkit whether the person approves, with their password.
 *
 * A check without interaction comes first and has to answer "authentication
 * is required": if it answers "authorized", a rule on this machine grants the
 * action without a password, and an approval through polkit would prove nothing.
 */
export async function polkitApprove(options: PolkitCheckOptions): Promise<PolkitOutcome> {
  const problem = (options.toolProblem ?? (() => untrustedToolReason(PKCHECK)))();
  if (problem) return { outcome: 'unavailable', reason: problem, fix: 'Install polkit with your package manager, then: sudo aquaman polkit install' };
  const subject = options.subject === undefined ? ownSubject() : options.subject;
  if (!subject) return { outcome: 'unavailable', reason: 'this process could not be named to polkit (no /proc)', fix: 'Run: aquaman doctor' };
  const spec = POLKIT_ACTIONS[options.action];
  const details: string[] = [];
  for (const name of spec.details) {
    const value = polkitDetail(options.details[name] ?? '');
    if (value === null) {
      return { outcome: 'unavailable', reason: `the ${name} holds characters that cannot be shown as they are in the password prompt`, fix: 'Use a name of letters, digits and . _ / : - only' };
    }
    details.push('--detail', name, value);
  }
  const run = options.run ?? runPolkitTool;
  const base = ['--action-id', polkitActionId(options.action), '--process', `${subject.pid},${subject.startTime},${subject.uid}`, ...details];

  const before = await run(PKCHECK, base, 10);
  if (before.code === 0) {
    return { outcome: 'unavailable', reason: 'a polkit rule on this machine grants this without your password, so an approval would prove nothing', fix: 'Remove the rule for sh.aquaman.* under /etc/polkit-1/rules.d, then run this command again' };
  }
  // 1 is a rule that says no. 2 is the answer wanted here: a password is required.
  if (before.code === 1) return { outcome: 'unavailable', reason: 'a polkit rule on this machine refuses this for your user', fix: 'Check the rules for sh.aquaman.* under /etc/polkit-1/rules.d' };
  if (before.code !== 2 || before.timedOut) return unavailable(before, options.policyInstalled);

  const asked = await run(PKCHECK, [...base, '--allow-user-interaction', ...(options.internalAgent ? ['--enable-internal-agent'] : [])], options.seconds);
  if (asked.timedOut) return { outcome: 'timeout' };
  if (asked.code === 0) return { outcome: 'approved' };
  // 1: the password was wrong or the agent gave up. 3: the person cancelled.
  if (asked.code === 1 || asked.code === 3) return { outcome: 'declined' };
  return unavailable(asked, options.policyInstalled);
}

/** Whether approval by password is usable for this user right now, asked without raising a prompt. */
export async function polkitStatus(run: PolkitRunner = runPolkitTool, toolProblem: () => string | null = () => untrustedToolReason(PKCHECK), subject: PolkitSubject | null = ownSubject(), policyInstalled?: () => boolean, policyText: () => string | null = installedPolicy): Promise<{ ready: boolean; reason?: string; fix?: string }> {
  const problem = toolProblem();
  if (problem) return { ready: false, reason: problem, fix: 'Install polkit with your package manager, then: sudo aquaman polkit install' };
  if (!subject) return { ready: false, reason: 'this process could not be named to polkit (no /proc)' };
  const r = await run(PKCHECK, ['--action-id', polkitActionId('hand-out'), '--process', `${subject.pid},${subject.startTime},${subject.uid}`, '--detail', 'ref', 'aquaman://check/check'], 10);
  if (r.code === 2 && !r.timedOut && !/no agent is available/.test(r.stderr)) {
    // A file an earlier aquaman installed has this action and not every other one.
    const text = policyText();
    const complete = text === null || (Object.keys(POLKIT_ACTIONS) as PolkitAction[]).every((a) => text.includes(`<action id="${polkitActionId(a)}">`));
    return complete ? { ready: true } : { ready: false, reason: 'the installed policy file is from an earlier aquaman, so some approvals cannot be asked for', fix: POLKIT_INSTALL_FIX };
  }
  if (r.code === 0) return { ready: false, reason: 'a polkit rule on this machine grants aquaman approvals without your password', fix: 'Remove the rule for sh.aquaman.* under /etc/polkit-1/rules.d' };
  if (r.code === 1) return { ready: false, reason: 'a polkit rule on this machine refuses aquaman approvals for your user', fix: 'Check the rules for sh.aquaman.* under /etc/polkit-1/rules.d' };
  const u = unavailable(r, policyInstalled);
  return u.outcome === 'unavailable' ? { ready: false, reason: u.reason, fix: u.fix } : { ready: false };
}
