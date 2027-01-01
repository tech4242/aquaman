/**
 * Asking the human, from the daemon, for a credential an agent needs.
 *
 * `aquaman request <ref>` lets an agent say "this task needs github/token"
 * without ever handling the value: the request goes to the daemon, the daemon
 * shows a native dialog, and the human types the value there. It goes from
 * the dialog into the vault. The agent gets back a status and the reference.
 * What can be done with the reference afterwards depends on the request, and
 * the dialog says which (see CONSEQUENCE).
 *
 * The dialog is shown by the daemon, not by the CLI the agent ran, so the
 * value never passes through that command or its output. The helper binaries are
 * run by absolute path with a fixed environment, so a `PATH` the caller
 * controls cannot substitute them.
 *
 * What this is not: a security boundary against a process running as the
 * same user. Such a process can already edit the files that declare refs.
 * The dialog keeps the value out of the request and its output and makes the
 * human the one who decides; it does not stop a hostile local process from
 * asking.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';

import { polkitDetail, POLKIT_DETAIL_MAX, polkitApprove, type PolkitAction, type PolkitCheckOptions, type PolkitOutcome } from './polkit.js';

export interface PromptRequest {
  service: string;
  key: string;
  /** Where the request says it came from. Reported by the caller, so shown as such. */
  project?: string;
  /** How long the dialog stays up. Defaults to PROMPT_TIMEOUT_SECONDS. */
  timeoutSeconds?: number;
  /**
   * The credential is for a program routed through the proxy: it is stored
   * (or approved) without being declared for handing out. The dialog says
   * something different in that case, because something different happens.
   */
  routed?: boolean;
  /** For a new value: where it is stored, when the project has a place of its own. Which project it is, is the caller's word. */
  into?: { vault: string; at?: InVault };
  /**
   * The locator of an item that already exists in the vault, which the caller
   * asks to have read as this credential (a link). Chosen by the caller, so
   * shown as such. Only an approval is asked for: nothing is typed.
   */
  from?: string;
  /**
   * With `from`: the reference is linked and not declared, so the value is
   * injected by the proxy and not handed to commands. Picks the wording.
   */
  linkOnly?: boolean;
}

export type PromptResult =
  | { outcome: 'entered'; value: string }
  | { outcome: 'approved' }
  | { outcome: 'declined' }
  | { outcome: 'timeout' }
  | { outcome: 'unavailable'; reason: string; fix?: string };

export interface CredentialPrompter {
  /** Ask the human to type the secret value. */
  askValue(request: PromptRequest): Promise<PromptResult>;
  /** Ask the human whether a credential that is already in the vault may be used. */
  askApproval(request: PromptRequest): Promise<PromptResult>;
  /**
   * Ask the human whether aquaman may start at every login. An approval:
   * nothing is typed, and the wording is fixed, with no text from the caller.
   */
  askLoginItem(request: LoginItemRequest): Promise<PromptResult>;
  /**
   * Ask the human whether aquaman may send credentials for a service that is
   * not built in, to the address its definition names. An approval: nothing
   * is typed.
   */
  askService(request: ServiceApprovalRequest): Promise<PromptResult>;
  /**
   * Ask the human whether the audit log is to be accepted as it is. An
   * approval: nothing is typed, and the only things in the text that are not
   * fixed are two sequence numbers aquaman read itself.
   */
  askAuditAccept(request: AuditAcceptRequest): Promise<PromptResult>;
  /**
   * Ask the human about a key of one of their projects: to move it from the
   * project's file into the vault, to write it back there, or to type the
   * one that replaces it. Only `replace` has anything typed.
   */
  askProjectKey(request: ProjectKeyRequest): Promise<PromptResult>;
  /** Ask the human whether an agent host they cut off may use their keys again. An approval with fixed wording. */
  askAgent(request: AgentRequest): Promise<PromptResult>;
  /** Ask the human whether aquaman uses another vault, or stores new keys in it. An approval with fixed wording. */
  askVault(request: VaultRequest): Promise<PromptResult>;
}

/** `vault` is aquaman's own name for a vault, with the address, file or account the settings give it. */
export type VaultRequest = { vault: string; timeoutSeconds?: number } & (
  | { action: 'add' } | { action: 'use' }
  | { action: 'place'; to: InVault; from: string; /** Only the keys of this project. */ project?: string; /** Stored keys that go there as well. */ keys?: string[]; /** The settings name another server or account than when the person chose this place. */ changed?: boolean }
  | { action: 'move'; to: InVault; from: string; key: string }
);
/** A place inside a vault. Its name was given by whoever made it, so it is shown as one bounded line with quotes around it. */
export interface InVault {
  /** What this vault calls such a place. */
  word: string;
  folder: string;
  /** Empty for one that is not there yet. */
  id: string;
  /** The name alone does not say which one it is, so the id is shown as well. */
  unclear?: boolean;
  /** It is made after the yes. */
  make?: boolean;
}
/** Quotes inside a name would end the ones around it. */
const shownName = (name: string): string => displayText(name.replace(/["\u201c-\u201f\u00ab\u00bb\u2033\u2036\u301d-\u301f\uff02]/g, ' '), 64);
const quoted = (name: string): string => `\u201c${shownName(name)}\u201d`;
/** The id stands outside the quotes, where no name can write one. */
const placeText = (at: InVault): string => `${at.make ? `a new ${at.word}, ` : ''}${quoted(at.folder)}${at.unclear && at.id ? `, ID ${displayText(at.id, 200)}` : ''}`;

/** Whether the window could show this name as it shows one of `others`, or not as it is. */
export function unclearName(name: string, others: string[]): boolean {
  const seen = (text: string): string => shownName(text).normalize('NFKC').toLowerCase();
  return shownName(name) !== name || others.some((other) => seen(other) === seen(name));
}

/** The same for a polkit prompt, which takes few characters: another one becomes a question mark. */
const polkitText = (text: string): string => displayText(text, POLKIT_DETAIL_MAX).replace(/ \((.*)\)$/, ', $1').replace(/[^A-Za-z0-9._/:#@%+=,~ -]/g, '?');
/** A place whose name cannot be shown as it is, is named by its id. */
function polkitPlace(vault: string, at?: InVault): string {
  const where = polkitText(displayPath(vault));
  if (!at) return where;
  const name = polkitDetail(at.folder) && at.folder.length <= 64 ? at.folder : at.make ? polkitText(at.folder) : undefined;
  return `${at.make ? `a new ${at.word} of ` : ''}${where}: ${name === undefined ? `the ${at.word} with the ID ${at.id || 'in your settings'}` : `${name}${at.unclear && at.id ? `, ID ${at.id}` : ''}`}`.slice(0, POLKIT_DETAIL_MAX);
}

export function vaultMessage(request: VaultRequest): string {
  const name = displayPath(request.vault);
  if (request.action === 'place' || request.action === 'move') {
    const { from, to: { word } } = request;
    const keys = request.action === 'place' ? request.keys ?? [] : [];
    const to = placeText(request.to);
    const many = keys.length !== 1;
    return [
      request.action === 'move' ? `Move ${displayText(request.key, 130)} to ${to}?`
        : request.project !== undefined ? `Store new keys of the project ${quoted(request.project)} in ${to}?` : `Store new keys in ${to}?`, '',
      request.action === 'move' ? `In ${name}. The key is in ${quoted(from)} now.`
        : keys.length ? `In ${name}. ${keys.length} key${many ? 's move' : ' moves'} there from ${quoted(from)}.` : `In ${name}. Keys that are stored already stay where they are.`,
      `Anyone who can open that ${word} can read the keys in it.`,
      ...(request.action === 'place' && request.changed ? [`Your settings name another server or account than when you chose this ${word}. The keys you have there are read from the new one from now on.`] : []),
      ...(request.action === 'move' || keys.length ? ['', `${many && request.action === 'place' ? 'Each' : 'The'} key is checked at its new place before it is removed from the old one. Your projects and agents need no change.`] : []),
      'Cancel if you did not expect this.', '',
      'aquaman never asks for your login, Apple ID or password-manager password.',
      ...(keys.length ? ['', ...keys.slice(0, SHOWN_MAX).map((k) => displayText(k, 130)), ...(keys.length > SHOWN_MAX ? [`and ${keys.length - SHOWN_MAX} more`] : [])] : []),
    ].join('\n');
  }
  return [
    ...(request.action === 'add'
      ? [`Let aquaman use ${name} as well?`, '', `Keys that aquaman stored there before are used again, and you can have new keys stored there. Keys in your other vaults stay where they are.`]
      : [`Store new keys in ${name}?`, '', `Keys that you move or add from now on are stored there. Keys that are stored already stay where they are.`]),
    'Cancel if you did not expect this.', '',
    'aquaman never asks for your login, Apple ID or password-manager password.',
  ].join('\n');
}

/** `agent` is one of aquaman's own names for a host, never a caller's text. */
export interface AgentRequest { agent: string; timeoutSeconds?: number }

export function agentMessage(request: AgentRequest): string {
  return [
    `Let ${request.agent} use your keys again?`, '',
    `You ended its access. From now on aquaman adds your stored keys to ${request.agent}'s requests again. Cancel if you did not expect this.`, '',
    'aquaman never asks for your login, Apple ID or password-manager password.',
  ].join('\n');
}

/** A key of a project, as the daemon itself found it in the file. */
export interface ProjectKeyItem { name: string; file: string; project: string; service: string }

export interface ProjectKeyRequest {
  action: 'move' | 'restore' | 'replace';
  items: ProjectKeyItem[];
  /** For `move`: the vault the keys go to, as aquaman calls it, and the place inside it where that is not the one in the settings. */
  vault?: string;
  into?: InVault;
  /** For `move`: new keys of these projects go there from now on. */
  remember?: string[];
  timeoutSeconds?: number;
}

/** As many lines as a dialog shows; a replaced key can be used in more places than that, and their number is said. */
const SHOWN_MAX = 10;

/** A path on one line. A long one loses its middle, so that its real end is what stands at the end. */
function displayPath(file: string): string {
  const clean = displayText(file, 4096);
  return clean.length > 160 ? `${clean.slice(0, 60)}…${clean.slice(-99)}` : clean;
}

/** The text of the dialog about project keys. Names and paths come from the file system, so each is one bounded line below aquaman's own wording. */
export function projectKeyMessage(request: ProjectKeyRequest, passwordFollows = false): string {
  const many = request.items.length > 1;
  const said = {
    move: [
      many ? `Move ${request.items.length} keys into your vault?` : 'Move this key into your vault?',
      `${many ? 'Each key is' : 'The key is'} stored in your vault${request.vault ? ` (${displayPath(request.vault)}${request.into ? `, ${placeText(request.into)}` : ''})` : ''}, and a local token takes its place in the file. The app works as before: while aquaman runs, it adds the key to the app's requests.${request.remember?.length ? ` New keys of ${request.remember.map(quoted).join(', ')} are stored there from now on.` : ''}`,
    ],
    restore: [
      many ? `Write ${request.items.length} keys back as plain text?` : 'Write this key back as plain text?',
      `${many ? 'The keys are' : 'The key is'} written into the file again, where every program and coding agent running as you can read ${many ? 'them' : 'it'}.`,
    ],
    replace: [
      'Type the new key.',
      'It replaces the stored one, and everything that uses it goes on with the new one. The projects need no change.',
    ],
  }[request.action];
  return [
    said[0]!, '', `${said[1]!} Cancel if you did not expect this.`, '',
    passwordFollows ? PASSWORD_FOLLOWS : 'aquaman never asks for your login, Apple ID or password-manager password.',
    '',
    ...request.items.slice(0, SHOWN_MAX).map((i) => `${displayText(i.name, 64)} for ${displayText(i.service, 64)}, in ${displayPath(i.file)}`),
    ...(request.items.length > SHOWN_MAX ? [`and ${request.items.length - SHOWN_MAX} more`] : []),
  ].join('\n');
}

export interface AuditAcceptRequest {
  /** How many entries the log on disk holds. */
  entries: number;
  timeoutSeconds?: number;
}

/** The whole text of the dialog `aquaman audit accept` shows. */
export function auditAcceptMessage(request: AuditAcceptRequest): string {
  const n = (v: number): string => (Number.isSafeInteger(v) && v >= 0 ? String(v) : 'unknown');
  return [
    'A command is asking aquaman to accept its audit log as it is now.',
    '',
    'The log does not match the record of it that aquaman keeps in your vault. That happens after a restored backup or a deliberate deletion, and it also happens when entries were removed to hide something.',
    '',
    'Allow moves the record to the log as it is: entries that are missing are no longer reported by aquaman audit verify. Deny if you did not expect this.',
    '',
    `The log holds ${n(request.entries)} entries.`,
  ].join('\n');
}

export interface ServiceApprovalRequest {
  /** The service's name in services.yaml. */
  service: string;
  /** Where its credentials are sent: scheme, host and port. */
  upstream: string;
  /** For an oauth service: where its client secret is sent for a token. */
  tokenUrl?: string;
  timeoutSeconds?: number;
}

/**
 * The text of the service dialog. The name and the addresses come from
 * services.yaml, which any program running as the user can write, so they are
 * treated like caller text: one bounded line each, after aquaman's own wording.
 */
export function serviceMessage(request: ServiceApprovalRequest): string {
  return [
    'A command is asking aquaman to send credentials to a service that is not built into aquaman.',
    '',
    'Allow lets aquaman add the credentials stored under this service\'s name to requests it forwards to the address below. Deny if you did not expect this, or if the address is not one you would give those credentials to.',
    '',
    'To take it back later, run: aquaman services revoke <name>',
    '',
    'aquaman never asks for your login, Apple ID or password-manager password.',
    '',
    `Service: ${displayText(request.service, 64)}`,
    `Credentials are sent to: ${displayText(request.upstream, 200)}`,
    ...(request.tokenUrl === undefined ? [] : [`Its client secret is sent to: ${displayText(request.tokenUrl, 200)}`]),
  ].join('\n');
}

export interface LoginItemRequest {
  /** How long the dialog stays up. Defaults to PROMPT_TIMEOUT_SECONDS. */
  timeoutSeconds?: number;
  /**
   * What the login item will run: the program and config directory of the
   * daemon that shows the dialog, never anything the requesting command sent.
   */
  unit?: LoginItemUnit;
}

/** The program a login item starts, as the daemon that is asked knows it of itself. */
export interface LoginItemUnit {
  /** Absolute path of the Node binary. */
  node: string;
  /** Absolute path of the aquaman CLI entry. */
  cli: string;
  /** The config directory the unit names, when it is not the default one. */
  configDir?: string;
}

/** The command line of a login item, as it is shown to the person. */
export function loginItemCommand(unit: LoginItemUnit): string {
  return `${unit.node} ${unit.cli} daemon`;
}

/** The dialog text for a login item: the fixed wording, with what will run named when the daemon knows it. */
export function loginItemMessage(request: LoginItemRequest): string {
  if (!request.unit) return LOGIN_ITEM_MESSAGE;
  const lines = LOGIN_ITEM_MESSAGE.split('\n');
  // After the sentence that says what Allow does, before how to undo it.
  lines.splice(3, 0,
    '',
    `It will run: ${displayText(loginItemCommand(request.unit), 400)}`,
    `Config directory: ${request.unit.configDir === undefined ? 'the default (~/.aquaman)' : displayText(request.unit.configDir, 200)}`,
  );
  return lines.join('\n');
}

/**
 * The fixed wording of the login-item dialog. It says what agreeing does (the
 * daemon starts at every login and keeps running) and how to undo it, and it
 * carries nothing the requesting command chose. `loginItemMessage()` adds the
 * program that will run, which is the asked daemon's own.
 */
export const LOGIN_ITEM_MESSAGE = [
  'A command is asking aquaman to start at every login and keep running in the background.',
  '',
  'Allow adds a login item for the aquaman daemon to your account. Deny if you did not expect this.',
  '',
  'To remove it later, run: aquaman service uninstall',
  '',
  'aquaman never asks for your login, Apple ID or password-manager password.',
].join('\n');

/**
 * How long a dialog stays up before it counts as unanswered. Shorter than the
 * two minutes coding agents commonly allow one command, so the caller still
 * gets its `pending` answer.
 */
export const PROMPT_TIMEOUT_SECONDS = 90;
export const PROMPT_TIMEOUT_MIN_SECONDS = 10;
export const PROMPT_TIMEOUT_MAX_SECONDS = 600;

/** A caller-supplied wait, held inside the allowed range; the default for anything that is not a number. */
export function clampPromptTimeout(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return PROMPT_TIMEOUT_SECONDS;
  return Math.min(PROMPT_TIMEOUT_MAX_SECONDS, Math.max(PROMPT_TIMEOUT_MIN_SECONDS, Math.round(seconds)));
}
const MAX_VALUE_BYTES = 64 * 1024;

const OSASCRIPT = '/usr/bin/osascript';
const ZENITY_CANDIDATES = ['/usr/bin/zenity'];

/**
 * One line of caller-supplied text for the dialog. Whoever sends the request
 * chooses this text, and the dialog is where a person decides, so nothing in
 * it may start a new line or reorder what is shown: control and format
 * characters (which include bidirectional overrides) and the Unicode line and
 * paragraph separators become spaces, runs of space collapse, and a backslash,
 * which some dialog helpers read as the start of an escape, becomes a slash.
 */
export function displayText(text: string, max = 120): string {
  const clean = text
    // Marks that stack on the character before them, and letters that show as nothing, go too.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{M}\u2800\u3164\u115F\u1160\uFFA0]/gu, ' ')
    .replace(/\\/g, '/')
    .replace(/\s+/gu, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * What the person is told happens if they agree. One sentence set per case,
 * and each has to be true of that case: an ordinary request ends with the
 * reference declared, so commands (and anything else running as the user) can
 * be handed the value; a routed request ends with the value stored and not
 * declared, so the program holds a local token and the proxy adds the key.
 */
const CONSEQUENCE = {
  value: {
    declared: 'Type the value to store it in your vault. Commands the agent runs in this project will be given the value, and other software running as you can ask aquaman for it. Cancel if you did not expect this.',
    routed: 'Type the value to store it in your vault. The app in this project gets a local token, not the key: aquaman adds the key to its requests on the way out. Cancel if you did not expect this.',
  },
  approval: {
    declared: 'Allow lets any aquaman project on this machine be given the value, and other software running as you can ask aquaman for it. Deny if you did not expect this.',
    routed: 'Allow lets an app in this project send its requests through aquaman, which adds the key on the way out. The app gets a local token, not the key. Deny if you did not expect this.',
  },
  link: {
    declared: 'Allow makes aquaman read that item whenever this credential is used. aquaman does not change or delete the item. Commands the agent runs in this project will be given the value, and other software running as you can ask aquaman for it. Deny if you did not expect this, or if the item named below is not one you want used this way.',
    routed: 'Allow makes aquaman read that item whenever this credential is used. aquaman does not change or delete the item. The app in this project gets a local token, not the key: aquaman adds the key to its requests on the way out. Deny if you did not expect this, or if the item named below is not one you want used this way.',
    only: 'Allow makes aquaman read that item whenever this credential is used. aquaman does not change or delete the item. The value is added to requests aquaman forwards for this service; it is not given to commands unless a person also approves that (aquaman request). Deny if you did not expect this, or if the item named below is not one you want used this way.',
  },
} as const;

/**
 * Room for a whole locator (links.ts caps one at 200 characters), so the
 * person sees all of what they are agreeing to and never a shortened form.
 */
const LOCATOR_DISPLAY_MAX = 220;

/** Linux, in the box a value is typed into: the system's own password prompt comes next, and the text must not say otherwise. */
export const PASSWORD_FOLLOWS = 'After this, your system asks for your account password to confirm. That prompt is polkit\'s: aquaman does not see the password.';

export function promptMessage(request: PromptRequest, kind: 'value' | 'approval', passwordFollows = false): string {
  // An approval that names a vault item is a different decision from one
  // about a stored credential, and is worded as such.
  const what = kind === 'approval' && request.from !== undefined ? 'link' : kind;
  const lines = [
    what === 'value'
      ? 'An agent is asking aquaman for a credential that is not in your vault.'
      : what === 'approval'
        ? 'An agent is asking to use a credential that is already in your vault.'
        : 'An agent is asking aquaman to use an item that already exists in your vault as the credential below.',
    '',
    `Credential: ${displayText(`${request.service}/${request.key}`, 140)}`,
    '',
    what === 'link' && request.linkOnly === true && request.routed !== true
      ? CONSEQUENCE.link.only
      : CONSEQUENCE[what][request.routed === true ? 'routed' : 'declared'],
    '',
    passwordFollows ? PASSWORD_FOLLOWS : 'aquaman never asks for your login, Apple ID or password-manager password.',
  ];
  // Last, and one line each: everything above is aquaman's own wording.
  const reported: string[] = [];
  if (what === 'link') reported.push(`Vault item (as the caller wrote it): ${displayText(request.from!, LOCATOR_DISPLAY_MAX)}`);
  if (what === 'value' && request.into) reported.push(`Stored in, as chosen for this project: ${displayPath(request.into.vault)}${request.into.at ? `, ${placeText(request.into.at)}` : ''}`);
  if (request.project) reported.push(`Requested from (as the caller reports it): ${displayText(request.project)}`);
  if (reported.length > 0) lines.push('', ...reported);
  return lines.join('\n');
}

interface RunResult { code: number | null; stdout: string; stderr: string }

function run(binary: string, args: string[], seconds: number, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', LANG: process.env['LANG'] ?? 'en_US.UTF-8', ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf-8').on('data', (c: string) => {
      if (stdout.length <= MAX_VALUE_BYTES) stdout += c;
    });
    child.stderr.setEncoding('utf-8').on('data', (c: string) => {
      if (stderr.length <= 4096) stderr += c;
    });
    // The dialogs time themselves out; this only covers a helper that hangs.
    const guard = setTimeout(() => child.kill('SIGKILL'), (seconds + 15) * 1000);
    child.on('error', (err) => { clearTimeout(guard); resolve({ code: null, stdout: '', stderr: err.message }); });
    child.on('close', (code) => { clearTimeout(guard); resolve({ code, stdout, stderr }); });
  });
}

function entered(stdout: string): PromptResult {
  // Each helper prints the value followed by exactly one newline.
  const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (value.length === 0) return { outcome: 'declined' };
  if (Buffer.byteLength(value) > MAX_VALUE_BYTES) return { outcome: 'unavailable', reason: 'the value entered is too large' };
  return { outcome: 'entered', value };
}

// The message reaches AppleScript as an argument, never as script text.
const osaValue = (seconds: number, store = 'Store in vault') => [
  'on run argv',
  `set r to display dialog (item 1 of argv) default answer "" with hidden answer buttons {"Cancel", "${store}"} default button "${store}" with title "aquaman" giving up after ${seconds}`,
  'if gave up of r then error "aquaman-timeout" number 9001',
  'return text returned of r',
  'end run',
];
const osaApproval = (seconds: number, no = 'Deny', yes = 'Allow') => [
  'on run argv',
  `set r to display dialog (item 1 of argv) buttons {"${no}", "${yes}"} default button "${no}" with title "aquaman" giving up after ${seconds}`,
  'if gave up of r then error "aquaman-timeout" number 9001',
  'return button returned of r',
  'end run',
];

function osaArgs(script: string[], message: string): string[] {
  return [...script.flatMap((line) => ['-e', line]), message];
}

function macPrompter(defaultSeconds: number): CredentialPrompter {
  const failed = (r: RunResult): PromptResult => {
    if (r.stderr.includes('9001')) return { outcome: 'timeout' };
    if (r.stderr.includes('-128')) return { outcome: 'declined' };
    return { outcome: 'unavailable', reason: 'could not show a dialog (no desktop session for the daemon?)' };
  };
  return {
    async askValue(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(OSASCRIPT, osaArgs(osaValue(seconds), promptMessage(request, 'value')), seconds);
      return r.code === 0 ? entered(r.stdout) : failed(r);
    },
    async askApproval(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(OSASCRIPT, osaArgs(osaApproval(seconds), promptMessage(request, 'approval')), seconds);
      if (r.code !== 0) return failed(r);
      return r.stdout.trim() === 'Allow' ? { outcome: 'approved' } : { outcome: 'declined' };
    },
    async askLoginItem(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(OSASCRIPT, osaArgs(osaApproval(seconds), loginItemMessage(request)), seconds);
      if (r.code !== 0) return failed(r);
      return r.stdout.trim() === 'Allow' ? { outcome: 'approved' } : { outcome: 'declined' };
    },
    async askService(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(OSASCRIPT, osaArgs(osaApproval(seconds), serviceMessage(request)), seconds);
      if (r.code !== 0) return failed(r);
      return r.stdout.trim() === 'Allow' ? { outcome: 'approved' } : { outcome: 'declined' };
    },
    async askAuditAccept(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(OSASCRIPT, osaArgs(osaApproval(seconds), auditAcceptMessage(request)), seconds);
      if (r.code !== 0) return failed(r);
      return r.stdout.trim() === 'Allow' ? { outcome: 'approved' } : { outcome: 'declined' };
    },
    async askProjectKey(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      if (request.action === 'replace') {
        const r = await run(OSASCRIPT, osaArgs(osaValue(seconds, 'Replace key'), projectKeyMessage(request)), seconds);
        return r.code === 0 ? entered(r.stdout) : failed(r);
      }
      const yes = request.action === 'move' ? 'Move' : 'Write back';
      const r = await run(OSASCRIPT, osaArgs(osaApproval(seconds, 'Cancel', yes), projectKeyMessage(request)), seconds);
      if (r.code !== 0) return failed(r);
      return r.stdout.trim() === yes ? { outcome: 'approved' } : { outcome: 'declined' };
    },
    async askVault(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(OSASCRIPT, osaArgs(osaApproval(seconds, 'Cancel', 'Allow'), vaultMessage(request)), seconds);
      if (r.code !== 0) return failed(r);
      return r.stdout.trim() === 'Allow' ? { outcome: 'approved' } : { outcome: 'declined' };
    },
    async askAgent(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(OSASCRIPT, osaArgs(osaApproval(seconds, 'Cancel', 'Allow'), agentMessage(request)), seconds);
      if (r.code !== 0) return failed(r);
      return r.stdout.trim() === 'Allow' ? { outcome: 'approved' } : { outcome: 'declined' };
    },
  };
}

/** The box a new value is typed into. An approval is never taken from zenity: it is on whatever display this process was started with. */
function zenityValueBox(zenity: string, defaultSeconds: number): Pick<CredentialPrompter, 'askValue' | 'askProjectKey'> {
  const display: Record<string, string> = {};
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    const v = process.env[name];
    if (v) display[name] = v;
  }
  const common = (seconds: number) => ['--title=aquaman', `--timeout=${seconds}`];
  // The entry dialog reads `_` as a keyboard-shortcut marker; doubled, it is a literal underscore.
  const entryText = (text: string) => text.replace(/_/g, '__');
  const failed = (r: RunResult): PromptResult => {
    if (r.code === 5) return { outcome: 'timeout' };
    if (r.code === 1) return { outcome: 'declined' };
    return { outcome: 'unavailable', reason: 'could not show a dialog' };
  };
  return {
    async askValue(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(zenity, ['--entry', '--hide-text', ...common(seconds), `--text=${entryText(promptMessage(request, 'value', true))}`], seconds, display);
      return r.code === 0 ? entered(r.stdout) : failed(r);
    },
    async askProjectKey(request) {
      const seconds = request.timeoutSeconds ?? defaultSeconds;
      const r = await run(zenity, ['--entry', '--hide-text', ...common(seconds), `--text=${entryText(projectKeyMessage(request, true))}`], seconds, display);
      return r.code === 0 ? entered(r.stdout) : failed(r);
    },
  };
}

/**
 * Linux: every approval is a polkit check of this process, which asks for the
 * account's password (polkit.ts). A dialog this process draws is on whatever
 * display it was started with, so no approval is taken from one.
 *
 * A new value is typed into a zenity box first, and the approval follows it:
 * a value somebody else typed on a display of their own is stored only if the
 * person then gives their password for that reference.
 */
export function polkitPrompter(
  defaultSeconds: number,
  valueBox: Pick<CredentialPrompter, 'askValue' | 'askProjectKey'> | undefined,
  approve: (options: PolkitCheckOptions) => Promise<PolkitOutcome> = polkitApprove,
): CredentialPrompter {
  const ask = async (action: PolkitAction, details: Record<string, string>, seconds: number | undefined, internalAgent = false): Promise<PromptResult> =>
    approve({ action, details, seconds: seconds ?? defaultSeconds, internalAgent });
  const refAction = (request: PromptRequest): PolkitAction =>
    request.from !== undefined
      ? (request.linkOnly === true && request.routed !== true ? 'link-only' : request.routed === true ? 'link-route' : 'link')
      : request.routed === true ? 'route' : 'hand-out';
  const refDetails = (request: PromptRequest): Record<string, string> => ({
    ref: `aquaman://${request.service}/${request.key}`,
    ...(request.from === undefined ? {} : { item: request.from }),
  });
  return {
    async askValue(request) {
      if (!valueBox) {
        return {
          outcome: 'unavailable',
          reason: 'a new value cannot be typed into a dialog here (no desktop session with zenity)',
        };
      }
      const typed = await valueBox.askValue(request);
      if (typed.outcome !== 'entered') return typed;
      const approved = await ask(refAction(request), refDetails(request), request.timeoutSeconds);
      return approved.outcome === 'approved' ? typed : approved;
    },
    askApproval: (request) => ask(refAction(request), refDetails(request), request.timeoutSeconds),
    askLoginItem: async (request) => request.unit === undefined
      // The prompt names what will run; a daemon that was not told its own program has nothing true to put there.
      ? { outcome: 'unavailable', reason: 'this proxy does not know the program a login item would run' }
      : ask('login-item', { run: loginItemCommand(request.unit), config: request.unit.configDir ?? 'default' }, request.timeoutSeconds),
    askService: (request) => request.tokenUrl === undefined
      ? ask('service', { service: request.service, to: request.upstream }, request.timeoutSeconds)
      : ask('service-oauth', { service: request.service, to: request.upstream, token: request.tokenUrl }, request.timeoutSeconds),
    // Asked by the command itself, which has the terminal when there is one.
    askAuditAccept: (request) => ask('audit-accept', { log: Number.isSafeInteger(request.entries) ? String(request.entries) : 'unknown' }, request.timeoutSeconds, process.stdin.isTTY === true),
    askVault(request) {
      if (request.action === 'add' || request.action === 'use') return ask(request.action === 'add' ? 'vault-add' : 'vault-use', { vault: polkitPlace(request.vault) }, request.timeoutSeconds);
      const vault = polkitPlace(request.action === 'place' && request.changed ? `${displayPath(request.vault)}, changed since you agreed to it` : request.vault, request.to);
      if (request.action === 'move') return ask('vault-move', { key: request.key, vault }, request.timeoutSeconds);
      if (request.project !== undefined) return ask('vault-project', { project: request.project, vault }, request.timeoutSeconds);
      const { keys = [] } = request;
      if (!keys.length) return ask('vault-choose', { vault }, request.timeoutSeconds);
      const names = keys.slice(0, 3).map((k) => polkitText(k).slice(0, 50)).join(', ') + (keys.length > 3 ? ` and ${keys.length - 3} more` : '');
      return ask('vault-place', { vault, keys: names, from: polkitText(request.from) }, request.timeoutSeconds);
    },
    askAgent: (request) => ask('agent-on', { agent: request.agent }, request.timeoutSeconds),
    async askProjectKey(request) {
      if (request.action === 'replace') {
        if (!valueBox) return { outcome: 'unavailable', reason: 'a new value cannot be typed into a dialog here (no desktop session with zenity)' };
        const typed = await valueBox.askProjectKey(request);
        if (typed.outcome !== 'entered') return typed;
        const item = request.items[0]!;
        const others = new Set(request.items.map((i) => i.project)).size - 1;
        const approved = await ask('key-replace', { service: item.service, project: item.project + (others > 0 ? ` and ${others} more` : '') }, request.timeoutSeconds);
        return approved.outcome === 'approved' ? typed : approved;
      }
      for (const project of request.remember ?? []) {
        const one = await ask('vault-project', { project, vault: polkitPlace(request.vault!, request.into) }, request.timeoutSeconds);
        if (one.outcome !== 'approved') return one;
      }
      // One password per key: the prompt names one file, and an approval is for what it named.
      for (const { name, file, service } of request.items) {
        const one = await ask(request.action === 'restore' ? 'key-restore' : 'key-move', request.action === 'restore' ? { name, file } : { name, file, service, vault: polkitPlace(request.vault ?? 'your vault', request.into) }, request.timeoutSeconds);
        if (one.outcome !== 'approved') return one;
      }
      return { outcome: 'approved' };
    },
  };
}

function unavailablePrompter(reason: string): CredentialPrompter {
  const result: PromptResult = { outcome: 'unavailable', reason };
  return { askValue: async () => result, askApproval: async () => result, askLoginItem: async () => result, askService: async () => result, askAuditAccept: async () => result, askProjectKey: async () => result, askAgent: async () => result, askVault: async () => result };
}

/** The dialog mechanism for this machine, or one that always answers `unavailable`. */
export function createNativePrompter(
  platform: NodeJS.Platform = process.platform,
  timeoutSeconds: number = PROMPT_TIMEOUT_SECONDS,
  approve: (options: PolkitCheckOptions) => Promise<PolkitOutcome> = polkitApprove,
): CredentialPrompter {
  if (platform === 'darwin') {
    return fs.existsSync(OSASCRIPT) ? macPrompter(timeoutSeconds) : unavailablePrompter('osascript is missing');
  }
  if (platform === 'linux') {
    // An approval is the person's password, asked by polkit. zenity is left
    // one job: the box a new value is typed into, where there is a display.
    const zenity = process.env['DISPLAY'] || process.env['WAYLAND_DISPLAY'] ? ZENITY_CANDIDATES.find((p) => fs.existsSync(p)) : undefined;
    return polkitPrompter(timeoutSeconds, zenity ? zenityValueBox(zenity, timeoutSeconds) : undefined, approve);
  }
  return unavailablePrompter(`no dialog support on ${platform}`);
}
