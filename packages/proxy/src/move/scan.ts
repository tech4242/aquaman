/**
 * Finding the keys that lie in plain text on this machine: `.env` files, shell
 * start files, the settings of agent hosts and, when asked, the messages a
 * person typed into AI chats.
 *
 * It reads and reports; it changes nothing, contacts nothing and needs no
 * daemon. What it returns names a kind, a place and at most the last four
 * characters of a key, never the key.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes, createHmac } from 'node:crypto';
import { assignment, envLines } from './env-file.js';
import { openclawRoutable } from './openclaw-routes.js';
import { KEY_KINDS, looksMadeUp, entropy, type KeyKind } from './kinds.js';

export type PlaceKind = 'env' | 'shell' | 'agent' | 'chat';

export interface KeyPlace {
  where: PlaceKind;
  file: string;
  /** The variable or setting it stands under. */
  name?: string;
  line?: number;
  /** The folder's name of the project the file belongs to. */
  project?: string;
  /** Days since the file was last changed. */
  days: number;
}

/**
 * What can be done about a key where it stands:
 * `move`: swapped for a local token, with no change to the project;
 * `code`: the same, once the project's code reads the address from a variable;
 * `host`: an agent host's own setting, moved by that host's setup command;
 * `stays`: the program needs the value itself.
 */
export type Action = 'move' | 'code' | 'host' | 'stays';

export interface FoundKey {
  /** Differs from one scan to the next. */
  id: string;
  kind: string;
  label: string;
  /** The last four characters; absent for a password. */
  tail?: string;
  places: KeyPlace[];
  /** What to do where it stands in a file; absent for a key that is only in chats. */
  action?: Action;
  /** One sentence on why it is not `move`. */
  why?: string;
  /** For `move` and `code`: what `aquaman move` is given. */
  target?: { file: string; name: string; service: string; address: string };
  /** For `host`: the command that moves it. */
  command?: string;
  /** It was written into a chat, so moving it is not enough: it has to be replaced at the vendor. */
  replace: boolean;
}

export interface ScanResult {
  v: 1;
  keys: FoundKey[];
  /** Assignments that hold a local token already. */
  moved: Array<{ file: string; name: string; project?: string; service: string }>;
  files: number;
  projects: number;
  chats: number;
  ms: number;
  /** Folders and files that were not read: `denied` by the system, or left out for `size` or `time`. */
  unread: { denied: string[]; size: number; time: boolean };
}

export interface ScanOptions {
  home?: string;
  /** Folders to look for projects in, instead of the home folder's own. */
  roots?: string[];
  chats?: boolean;
  /** How long to go on looking, in milliseconds. */
  budgetMs?: number;
  now?: number;
}

const SKIP_DIR = new Set([
  'node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'target', 'venv', 'env', 'site-packages', '__pycache__',
  'Library', 'Applications', 'Movies', 'Music', 'Pictures', 'Public', 'DerivedData', 'Pods',
]);
const ENV_FILE = /^\.env(?:\.[A-Za-z0-9_-]+)*$/;
const ENV_EXAMPLE = /\.(?:example|sample|template|schema|dist|defaults?|vault|keys|bak|old)$/i;
const PROJECT_MARK = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'Gemfile', 'composer.json', 'deno.json', '.git']);
const COMPOSE = /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/;
const SOURCE = /\.(?:[cm]?[jt]sx?|py|rb|go|php|vue|svelte)$/;
const SHELL_FILES = ['.zshrc', '.zshenv', '.zprofile', '.bashrc', '.bash_profile', '.profile'];
const DEPTH = 7;
const FILE_MAX = 1024 * 1024;
const CHAT_MAX = 256 * 1024 * 1024;

/** A name that says its value is a secret, for a value of no known shape. */
const SECRET_NAME = /(?:^|_)(?:API_?KEY|SECRET(?:_KEY)?|ACCESS_KEY|PRIVATE_KEY|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)$/i;
/** Names that a framework puts into what is sent to the browser. */
const PUBLIC_NAME = /^(?:NEXT_PUBLIC|VITE|REACT_APP|PUBLIC|NUXT_PUBLIC|EXPO_PUBLIC|GATSBY)_/;
const DATABASE_URL = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:"'@/]*:([^\s"'@/]+)@([^\s"'/:?]+)/g;

/** A value this machine's proxy gave out. */
export const LOCAL_TOKEN = /^aqm_[a-z]{2}_/;

interface Sighting { value: string; kind: KeyKind | null; label: string; place: KeyPlace; password?: boolean }

/** Every key in one file's text, by assignment where the file has them. */
function keysInSettings(text: string, place: Omit<KeyPlace, 'name' | 'line'>): Sighting[] {
  const out: Sighting[] = [];
  for (const { name, value, line } of envLines(text)) {
    if (value === '' || LOCAL_TOKEN.test(value)) continue;
    const at = { ...place, name, line };
    const url = databasePassword(value);
    if (url !== null) {
      if (url !== '') out.push({ value: url, kind: null, label: 'Database password', place: at, password: true });
      continue;
    }
    const kind = KEY_KINDS.find((k) => wholeMatch(k.shape, value));
    if (looksMadeUp(value)) continue;
    if (kind) out.push({ value, kind, label: kind.label, place: at });
    else if (SECRET_NAME.test(name) && !PUBLIC_NAME.test(name) && !/^NPM_CONFIG/i.test(name) && secretLooking(value)) {
      out.push({ value, kind: null, label: name, place: at, password: true });
    }
  }
  return out;
}

function wholeMatch(shape: RegExp, value: string): boolean {
  return [...value.matchAll(shape)].some((m) => m[0].length === value.length);
}

function secretLooking(value: string): boolean {
  return value.length >= 16 && !/[\s$(){}]/.test(value) && !/^(?:https?:|\/|\.\/|~\/|op:\/\/|aquaman:\/\/)/.test(value) && entropy(value) >= 3;
}

/** The password in a database URL; empty when it is nobody's secret; null when the value is no such URL. */
function databasePassword(value: string): string | null {
  const match = [...value.matchAll(DATABASE_URL)][0];
  if (!match) return null;
  const [, password, host] = match;
  // A database on this machine or in a container beside the program.
  const local = !host!.includes('.') || /^127\.|^0\.0\.0\.0$|\.localhost$|\.docker\.internal$/.test(host!);
  return local || password!.length < 6 || /[$<{]/.test(password!) || /^(?:password|postgres|changeme|secret|admin|root|test|example)/i.test(password!) ? '' : password!;
}

interface Folder { dir: string; envs: string[]; compose: string[]; project: boolean }

/** What one scan has seen so far. */
class Scan {
  readonly started = Date.now();
  readonly seen: Sighting[] = [];
  readonly moved: ScanResult['moved'] = [];
  readonly denied: string[] = [];
  files = 0; projects = 0; chats = 0; tooLarge = 0; late = false;

  constructor(readonly home: string, readonly budgetMs: number, readonly now: number) {}

  over(): boolean {
    if (Date.now() - this.started > this.budgetMs) this.late = true;
    return this.late;
  }

  /** A plain file's text. A file that is only in the cloud is not fetched to be read. */
  read(file: string, max: number): { text: string; days: number } | null {
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return null;
      if (st.size > max || (st.size > 4096 && st.blocks === 0)) { this.tooLarge += 1; return null; }
      this.files += 1;
      return { text: fs.readFileSync(fd, 'utf-8'), days: Math.max(0, Math.floor((this.now - st.mtimeMs) / 86_400_000)) };
    } catch (err) {
      this.refused(file, err);
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  list(dir: string): fs.Dirent[] {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      this.refused(dir, err);
      return [];
    }
  }

  private refused(where: string, err: unknown): void {
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === 'EPERM' || code === 'EACCES') && this.denied.length < 20) this.denied.push(where);
  }
}

function walk(scan: Scan, dir: string, depth: number, each: (folder: Folder) => void): void {
  if (scan.over()) return;
  const entries = scan.list(dir);
  const folder: Folder = { dir, envs: [], compose: [], project: false };
  for (const e of entries) {
    if (PROJECT_MARK.has(e.name)) folder.project = true;
    if (!e.isFile()) continue;
    if (ENV_FILE.test(e.name) && !ENV_EXAMPLE.test(e.name)) folder.envs.push(path.join(dir, e.name));
    else if (COMPOSE.test(e.name)) folder.compose.push(path.join(dir, e.name));
  }
  if (folder.project) scan.projects += 1;
  each(folder);
  if (depth === 0) return;
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIR.has(e.name) && !e.name.endsWith('.app')) walk(scan, path.join(dir, e.name), depth - 1, each);
  }
}

/** The project a file belongs to: the nearest folder above it that is one. */
export function projectOf(file: string, home: string = os.homedir()): { dir: string; name: string } {
  const own = path.dirname(file);
  for (let dir = own; dir !== path.dirname(dir) && dir !== home; dir = path.dirname(dir)) {
    try {
      if (fs.readdirSync(dir).some((n) => PROJECT_MARK.has(n))) return { dir, name: path.basename(dir) };
    } catch { break; }
  }
  return { dir: own, name: path.basename(own) };
}

/** Whether the project's own code names this variable. Bounded: a project of any size is looked at for a moment. */
function codeNames(dir: string, variable: string): boolean {
  let left = 3000;
  const look = (at: string, depth: number): boolean => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (left-- <= 0) return false;
      const p = path.join(at, e.name);
      if (e.isFile() && SOURCE.test(e.name)) {
        try {
          if (fs.statSync(p).size <= FILE_MAX && fs.readFileSync(p, 'utf-8').includes(variable)) return true;
        } catch { /* gone meanwhile */ }
      } else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.') && !SKIP_DIR.has(e.name) && look(p, depth - 1)) return true;
    }
    return false;
  };
  return look(dir, 5);
}

export interface Judgement { action: Action; why?: string; service?: string; address?: string }

/**
 * What can be done about the key under `name` in this `.env` file, and why
 * not more. `aquaman move` asks the same question again before it changes
 * anything, so a scan's answer is never relied on.
 */
export function judge(file: string, name: string, kind: KeyKind | null, home: string = os.homedir()): Judgement {
  if (PUBLIC_NAME.test(name)) return { action: 'stays', why: 'Its name puts it into pages sent to the browser, where anyone can read it. The request has to go through a server of yours.' };
  const swap = kind?.swap;
  if (!swap) return { action: 'stays', why: 'The program needs the value itself, so a local token cannot take its place.' };
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch { return { action: 'stays', why: 'The file cannot be read.' }; }
  const known = { service: swap.service, address: swap.address };
  const own = assignment(text, name);
  if (!own.ok) return { action: 'stays', why: own.reason === 'twice' ? `${name} is set twice in this file.` : `The line that sets ${name} can be read in more than one way.` };
  if (/^\.env\..*(?:prod|staging|preview)/i.test(path.basename(file))) return { action: 'stays', why: 'This file is for a deployment, and the address of a key moved here only works on this Mac.' };
  const dir = path.dirname(file);
  const project = projectOf(file, home);
  let siblings: string[] = [];
  try { siblings = fs.readdirSync(dir); } catch { /* read above, so this is a race */ }
  for (const sibling of siblings) {
    if (COMPOSE.test(sibling) && fs.existsSync(path.join(dir, sibling))) {
      const compose = readOr(path.join(dir, sibling));
      if (compose.includes('env_file') || compose.includes(name)) return { action: 'stays', why: 'It is handed to a container, which cannot reach an address of this Mac.' };
    }
    if (ENV_FILE.test(sibling) && !ENV_EXAMPLE.test(sibling)) {
      const taken = assignment(readOr(path.join(dir, sibling)), swap.address);
      if (taken.ok || taken.reason !== 'missing') return { action: 'stays', why: `${swap.address} is set already, in ${sibling}, so the requests go to an address of your own.` };
    }
  }
  if (swap.automatic && swap.names.includes(name)) return { action: 'move', ...known };
  if (!codeNames(project.dir, name)) return { action: 'stays', why: `Nothing in this project's own code reads ${name}, so what uses it cannot be pointed at aquaman.` };
  if (codeNames(project.dir, swap.address)) return { action: 'move', ...known };
  return {
    action: 'code', ...known,
    why: `The code has to read the address from ${swap.address} first. That is a one-line change your coding agent can make.`,
  };
}

function readOr(file: string): string {
  try { return fs.statSync(file).size <= FILE_MAX ? fs.readFileSync(file, 'utf-8') : ''; } catch { return ''; }
}

/** What to hand a coding agent for a key whose address is only in the code. */
export function codeRequest(service: string, name: string, address: string, project: string): string {
  return `In the project "${project}", make the ${service} client take its base URL from the environment variable ${address} when it is set, and use the vendor's normal address when it is not. Keep reading the key from ${name}. Change nothing else, and do not open or print the .env file.`;
}

// ---- agent hosts ----

interface HostFile { file: string; host: string; form: 'env' | 'json' | 'text' }

/**
 * Where agent hosts keep their settings. Read only, and only by a scan a
 * person started: whatever changes a host's settings goes through that host's
 * own program.
 */
function hostFiles(scan: Scan): HostFile[] {
  const at = (...p: string[]): string => path.join(scan.home, ...p);
  const there = (dir: string): fs.Dirent[] => (fs.existsSync(dir) ? scan.list(dir) : []);
  const out: HostFile[] = [
    { file: at('.hermes', '.env'), host: 'Hermes', form: 'env' },
    { file: at('.codex', 'config.toml'), host: 'Codex', form: 'text' },
    { file: at('.claude', 'settings.json'), host: 'Claude Code', form: 'json' },
    { file: at('.claude.json'), host: 'Claude Code', form: 'text' },
    { file: at('.cursor', 'mcp.json'), host: 'Cursor', form: 'json' },
    { file: at('Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), host: 'Claude Desktop', form: 'json' },
  ];
  for (const e of there(at('.hermes', 'profiles'))) {
    if (e.isDirectory()) out.push({ file: at('.hermes', 'profiles', e.name, '.env'), host: `Hermes (${e.name})`, form: 'env' });
  }
  for (const e of scan.list(scan.home)) {
    const profile = /^\.openclaw(?:-(.+))?$/.exec(e.name);
    if (!profile || !e.isDirectory()) continue;
    const host = profile[1] ? `OpenClaw (${profile[1]})` : 'OpenClaw';
    out.push({ file: at(e.name, 'openclaw.json'), host, form: 'json' }, { file: at(e.name, '.env'), host, form: 'env' });
    for (const agent of there(at(e.name, 'agents'))) {
      if (agent.isDirectory()) out.push({ file: at(e.name, 'agents', agent.name, 'agent', 'auth-profiles.json'), host, form: 'json' });
    }
  }
  return out;
}

/** A setting's name that says its value is a secret, as JSON settings spell them. */
const SECRET_SETTING = /(?:api_?key|token|secret|password|passwd|access_?key|private_?key)$/i;

/** Every key in a host's settings, by the name it stands under. */
function keysOfHost(text: string, form: HostFile['form'], place: Omit<KeyPlace, 'name' | 'line'>): Sighting[] {
  if (form === 'env') return keysInSettings(text, place);
  let settings: unknown;
  if (form === 'json') try { settings = JSON.parse(text); } catch { /* with comments, say: looked through as text below */ }
  if (settings === null || typeof settings !== 'object') {
    return keysInText(text, true).map(({ value, kind }) => ({ value, kind, label: kind.label, place }));
  }
  const out: Sighting[] = [];
  const look = (node: unknown, names: string[]): void => {
    if (names.length > 24) return;
    if (node !== null && typeof node === 'object') { for (const [k, v] of Object.entries(node)) look(v, [...names, k]); return; }
    if (typeof node !== 'string' || LOCAL_TOKEN.test(node)) return;
    const at = { ...place, name: names.join('.') };
    const known = keysInText(node, true);
    for (const { value, kind } of known) out.push({ value, kind, label: kind.label, place: at });
    const last = names.at(-1)!;
    if (known.length === 0 && (SECRET_SETTING.test(last) || SECRET_NAME.test(last)) && secretLooking(node) && !looksMadeUp(node)) {
      out.push({ value: node, kind: null, label: last, place: at, password: true });
    }
  };
  look(settings, []);
  return out;
}

/**
 * What can be done about a key in a host's settings. `host` is only said of
 * the settings the host's own setup really moves.
 */
function judgeHost(place: KeyPlace): { action: Action; why: string; command?: string } {
  const [, host, profile] = /^(OpenClaw|Hermes)(?: \((.+)\))?$/.exec(place.project ?? '') ?? [];
  const name = place.name ?? '';
  const flag = profile ? ` --profile ${profile}` : '';
  if (host === 'Hermes') {
    if (name === 'ANTHROPIC_API_KEY' || name === 'OPENAI_API_KEY') return { action: 'host', command: `aquaman move hermes${flag}`, why: 'Hermes gets a local token in its place, and aquaman adds the key to its requests.' };
    return { action: 'stays', why: 'Hermes hands this value to its tools, so it needs the value itself.' };
  }
  if (host === 'OpenClaw') {
    if (path.basename(place.file) === 'openclaw.json' && /^(?:models\.providers\.(?:anthropic|openai)\.apiKey|channels\.telegram\.botToken)$/.test(name)) {
      let config: unknown;
      try { config = JSON.parse(readOr(place.file)); } catch { return { action: 'stays', why: 'openclaw.json holds comments or is not complete, so aquaman cannot read it with certainty.' }; }
      if (!openclawRoutable(config, name.startsWith('channels.') ? 'telegram' : name.split('.')[2]!)) return { action: 'stays', why: 'OpenClaw sends these requests to an address or in a way you set up yourself.' };
      return { action: 'host', command: `aquaman move openclaw${flag}`, why: 'OpenClaw gets a reference in its place, and aquaman adds the key to its requests.' };
    }
    return { action: 'stays', why: 'OpenClaw has no setting that sends these requests through aquaman, so it needs the value itself.' };
  }
  return { action: 'stays', why: `${place.project ?? 'This program'} needs the value in its settings.` };
}

/** Keys of a known shape anywhere in a text. */
function keysInText(text: string, loose: boolean): Array<{ value: string; kind: KeyKind; at: number }> {
  const out: Array<{ value: string; kind: KeyKind; at: number }> = [];
  for (const kind of KEY_KINDS) {
    for (const m of text.matchAll(loose ? kind.loose ?? kind.shape : kind.shape)) {
      if (!looksMadeUp(m[0])) out.push({ value: m[0], kind, at: m.index! });
    }
  }
  return out;
}

// ---- chats ----

/** The text a person typed, from one line of a Claude Code or Codex session file; null for every other line. */
export function typedText(line: string): string | null {
  let entry: any;
  try { entry = JSON.parse(line); } catch { return null; }
  if (entry === null || typeof entry !== 'object') return null;
  const parts = (content: unknown, type: string): string | null => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return null;
    const texts = content.filter((c) => c?.type === type && typeof c.text === 'string').map((c) => c.text as string);
    return texts.length ? texts.join('\n') : null;
  };
  if (entry.type === 'user') {
    // Tool results, a host's own notes, a subagent's instructions and a summary are stored as the user's turn too.
    if (entry.isMeta || entry.isSidechain || entry.isCompactSummary || entry.toolUseResult !== undefined || entry.message?.role !== 'user') return null;
    return parts(entry.message.content, 'text');
  }
  if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') return typeof entry.payload.message === 'string' ? entry.payload.message : null;
  return null;
}

function chatFiles(scan: Scan): string[] {
  const out: string[] = [];
  const claude = path.join(scan.home, '.claude', 'projects');
  for (const project of scan.list(claude)) {
    if (!project.isDirectory()) continue;
    // Only the sessions themselves: what a subagent or a workflow did is in folders below.
    for (const e of scan.list(path.join(claude, project.name))) if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.join(claude, project.name, e.name));
  }
  const codex = (dir: string, depth: number): void => {
    for (const e of scan.list(dir)) {
      if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.join(dir, e.name));
      else if (e.isDirectory() && depth > 0) codex(path.join(dir, e.name), depth - 1);
    }
  };
  codex(path.join(scan.home, '.codex', 'sessions'), 3);
  return out;
}

const QUICK = /sk-|AIza|k_live_|k_test_|gh[pousr]_|github_pat_|xox[bpe]-|AKIA|:AA|npm_|hf_|gsk_|xai-|SG\./;

function scanChat(scan: Scan, file: string, known: ReadonlyMap<string, Sighting>): void {
  const got = scan.read(file, CHAT_MAX);
  if (!got) return;
  scan.chats += 1;
  const place: KeyPlace = { where: 'chat', file, days: got.days };
  // A key that is in a file of this machine is looked for as it is, wherever in the chat it stands: a tool that printed the file sent it too.
  for (const s of known.values()) {
    if (!s.password && got.text.includes(s.value)) scan.seen.push({ ...s, place });
  }
  if (!QUICK.test(got.text)) return;
  for (const line of got.text.split('\n')) {
    if (!line.includes('"user') || !QUICK.test(line)) continue;
    const typed = typedText(line);
    if (typed === null) continue;
    for (const { value, kind } of keysInText(typed, true)) scan.seen.push({ value, kind, label: kind.label, place });
  }
}

// ---- the scan ----

export function scanForKeys(options: ScanOptions = {}): ScanResult {
  const home = options.home ?? os.homedir();
  const scan = new Scan(home, options.budgetMs ?? 60_000, options.now ?? Date.now());

  const onFolder = (folder: Folder): void => {
    for (const file of folder.envs) {
      const got = scan.read(file, FILE_MAX);
      if (!got) continue;
      const project = projectOf(file, home).name;
      scan.seen.push(...keysInSettings(got.text, { where: 'env', file, project, days: got.days }));
      for (const { name, value } of envLines(got.text)) {
        if (!LOCAL_TOKEN.test(value)) continue;
        const swap = KEY_KINDS.find((k) => k.swap?.names.includes(name))?.swap;
        scan.moved.push({ file, name, project, service: swap?.service ?? '' });
      }
    }
  };
  if (options.roots) for (const root of options.roots) walk(scan, path.resolve(root), DEPTH, onFolder);
  else {
    // Files of the home folder itself, then each folder in it that is not one of the system's.
    onFolder({ dir: home, envs: ['.env', '.env.local'].map((n) => path.join(home, n)).filter((f) => fs.existsSync(f)), compose: [], project: false });
    for (const e of scan.list(home)) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIR.has(e.name)) walk(scan, path.join(home, e.name), DEPTH, onFolder);
    }
    for (const name of SHELL_FILES) {
      const file = path.join(home, name);
      const got = fs.existsSync(file) ? scan.read(file, FILE_MAX) : null;
      if (got) scan.seen.push(...keysInSettings(got.text, { where: 'shell', file, days: got.days }));
    }
    for (const { file, host, form } of hostFiles(scan)) {
      const got = fs.existsSync(file) ? scan.read(file, 64 * FILE_MAX) : null;
      if (!got) continue;
      scan.seen.push(...keysOfHost(got.text, form, { where: 'agent', file, project: host, days: got.days }));
    }
    if (options.chats) {
      const known = new Map(scan.seen.map((s) => [s.value, s]));
      for (const file of chatFiles(scan)) { if (scan.over()) break; scanChat(scan, file, known); }
    }
  }
  return result(scan);
}

function result(scan: Scan): ScanResult {
  // An id says that two places hold one key, and nothing about the key: it is made with a value that is thrown away.
  const salt = randomBytes(32);
  const byValue = new Map<string, Sighting[]>();
  for (const s of scan.seen) byValue.set(s.value, [...(byValue.get(s.value) ?? []), s]);
  const keys: FoundKey[] = [];
  for (const [value, sightings] of byValue) {
    const first = sightings[0]!;
    const places: KeyPlace[] = [];
    for (const { place } of sightings) if (!places.some((p) => p.file === place.file && p.name === place.name)) places.push(place);
    const base = {
      kind: first.kind?.id ?? (first.label === 'Database password' ? 'database' : 'other'), label: first.label,
      ...(first.password ? {} : { tail: value.slice(-4) }),
      replace: places.some((p) => p.where === 'chat'),
    };
    const id = (at: number): string => createHmac('sha256', salt).update(`${at}\n${value}`).digest('hex').slice(0, 16);
    const inFiles = places.filter((p) => p.where !== 'chat');
    const chats = places.filter((p) => p.where === 'chat');
    if (inFiles.length === 0) { keys.push({ id: id(0), ...base, places }); continue; }
    // One entry per file place: each is moved, or not, on its own.
    inFiles.forEach((place, at) => {
      const entry: FoundKey = { id: id(at), ...base, places: [place, ...inFiles.filter((p) => p !== place), ...chats] };
      if (place.where === 'env') {
        const judged = judge(place.file, place.name!, first.kind, scan.home);
        entry.action = judged.action;
        if (judged.why) entry.why = judged.why;
        if (judged.service && (judged.action === 'move' || judged.action === 'code')) entry.target = { file: place.file, name: place.name!, service: judged.service, address: judged.address! };
      } else if (place.where === 'shell') {
        entry.action = 'stays';
        entry.why = 'Every program you start from a terminal reads this file. Put the key into the project that uses it, then it can be moved.';
      } else {
        Object.assign(entry, judgeHost(place));
      }
      keys.push(entry);
    });
  }
  const order: Record<string, number> = { move: 0, code: 1, host: 2, stays: 3 };
  keys.sort((a, b) => (order[a.action ?? ''] ?? 4) - (order[b.action ?? ''] ?? 4) || a.label.localeCompare(b.label) || a.places[0]!.file.localeCompare(b.places[0]!.file));
  return {
    v: 1, keys, moved: scan.moved, files: scan.files, projects: scan.projects, chats: scan.chats, ms: Date.now() - scan.started,
    unread: { denied: scan.denied, size: scan.tooLarge, time: scan.late },
  };
}
