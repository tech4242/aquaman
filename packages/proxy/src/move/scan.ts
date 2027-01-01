/**
 * Finding the keys that lie in plain text on this machine: `.env` files, shell
 * start files, the settings of agent hosts and, when asked, the messages a
 * person typed into AI chats.
 *
 * It reads and reports; it changes nothing, contacts nothing and needs no
 * daemon. What it returns names a kind, a place and at most the last four
 * characters of a key, never the key.
 */

import type { AgentHost } from '../core/credentials/agent-access.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes, createHmac } from 'node:crypto';
import { assignment, envLines, readPlain } from './env-file.js';
import { projectLabel, PROJECT_TOKEN_PREFIX } from '../core/credentials/project-tokens.js';
import { localPort, openclawRoutable } from './openclaw-routes.js';
import { KEYS_PER_DIALOG, KEY_KINDS, SWAP_TARGETS, looksMadeUp, recognise, entropy, type KeyKind, type SwapTarget } from './kinds.js';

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
  /** The agent whose settings hold it, and the profile. */
  host?: AgentHost;
  profile?: string;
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
  /** Folders and files that were not read: `denied` by the system, or left out for `size` or `time`. */
  unread: { denied: string[]; size: number; time: boolean };
}

export interface ScanOptions {
  home?: string;
  /** Folders to look for projects in, instead of the home folder's own. */
  roots?: string[];
  /** `.env` files to look at, and nothing else beside `roots`. */
  envs?: string[];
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
/** Read by direnv: shell code, so its keys are shown and never changed. */
const DIRENV = '.envrc';
const ENV_EXAMPLE = /\.(?:example|sample|template|schema|dist|defaults?|vault|keys|bak|old)$/i;
const PROJECT_MARK = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'Gemfile', 'composer.json', 'deno.json', '.git']);
const COMPOSE = /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/;
const SOURCE = /\.(?:[cm]?[jt]sx?|py|ipynb|rb|go|php|vue|svelte|java|kt|cs|rs|swift|sh)$/;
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
    const known = recognise(name, value);
    if (looksMadeUp(value)) continue;
    if (known) out.push({ value, ...known, place: at });
    else if (SECRET_NAME.test(name) && !PUBLIC_NAME.test(name) && !/^NPM_CONFIG/i.test(name) && secretLooking(value)) {
      out.push({ value, kind: null, label: name, place: at, password: true });
    }
  }
  return out;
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

/** Whether a file of this name is a `.env` file that holds settings and not an example of them. */
export function isEnvFile(name: string): boolean {
  return ENV_FILE.test(name) && !ENV_EXAMPLE.test(name);
}

/** What one scan has seen so far. */
class Scan {
  private readonly started = Date.now();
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
  read(file: string, max: number, link = false): { text: string; days: number } | null {
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (link ? 0 : fs.constants.O_NOFOLLOW) | fs.constants.O_NONBLOCK);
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

function walk(scan: Scan, dir: string, depth: number, each: (envs: string[]) => void): void {
  if (scan.over()) return;
  const entries = scan.list(dir);
  if (entries.some((e) => PROJECT_MARK.has(e.name))) scan.projects += 1;
  each(entries.filter((e) => e.isFile() && (e.name === DIRENV || isEnvFile(e.name))).map((e) => path.join(dir, e.name)));
  // An agent's settings for this project; keys in its MCP servers' entries, mostly. In the home folder they are the agent's own, read below.
  if (dir !== scan.home) for (const e of entries) {
    for (const [file, host, form] of PROJECT_SETTINGS) {
      if (file.split('/')[0] === e.name) readHostFile(scan, { file: path.join(dir, file), host, form });
    }
  }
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

/** Hands each source file of the project to `see` until it says stop. Bounded: a project of any size is looked at for a moment. */
function sources(dir: string, see: (text: string) => boolean): void {
  let left = 3000;
  let bytes = 32 * FILE_MAX;
  const look = (at: string, depth: number): boolean => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (left-- <= 0) return true;
      const p = path.join(at, e.name);
      if (e.isFile() && SOURCE.test(e.name)) {
        const text = readOr(p);
        bytes -= text.length;
        if (bytes < 0 || see(text)) return true;
      } else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.') && !SKIP_DIR.has(e.name) && look(p, depth - 1)) return true;
    }
    return false;
  };
  look(dir, 5);
}

const ADDRESS_IN_CODE = /\b(?:base_?url|api_?base|base_?path)["']?\s*[:=]\s*["'`]https?:\/\/([^"'`\s/:]+)/gi;
const GOOGLE_AI_CLIENT = /google\s+import\s+genai|google[\w./@-]{0,12}genai|google[\w./@-]{0,4}generative-?ai|generativelanguage/i;
const OTHER_GOOGLE = /\b(?!generativelanguage\.)[a-z0-9-]{1,63}\.googleapis\.com/;

/** What the project's own code says about one key and the address its requests go to. */
interface CodeFacts {
  /** It names the variable. */
  reads: boolean;
  /** It names the variable of the address. */
  address: boolean;
  /** Some file names the vendor's host and not that variable, so its requests go there whatever the variable says. */
  vendorHost: boolean;
  /** The client is given another address in the code. */
  elsewhere: boolean;
  googleAi: boolean;
  otherGoogle: boolean;
}

function factsOf(dir: string, name: string, swap: SwapTarget): CodeFacts {
  const f: CodeFacts = { reads: false, address: false, vendorHost: false, elsewhere: false, googleAi: false, otherGoogle: false };
  sources(dir, (text) => {
    const reads = text.includes(name);
    const address = text.includes(swap.address);
    f.reads ||= reads;
    f.address ||= address;
    if (!address && text.includes(swap.host)) f.vendorHost = true;
    // Another client's address stands beside another key's name.
    if (!address && (reads || !/[A-Z]_API_KEY/.test(text)) && text.toLowerCase().includes(swap.service)) {
      for (const [, host] of text.matchAll(ADDRESS_IN_CODE)) if (host !== swap.host) f.elsewhere = true;
    }
    if (GOOGLE_AI_CLIENT.test(text)) f.googleAi = true;
    if (reads && OTHER_GOOGLE.test(text)) f.otherGoogle = true;
    return false;
  });
  return f;
}

export interface Judgement { action: Action; why?: string; service?: string; address?: string }

const DEPLOYMENT = /^\.env\..*(?:prod|staging|preview)/i;

/** Whether aquaman wrote this address: it has the form of one, and aquaman's port or a local token beside it. */
export function isOwnAddress(value: string, service: string, token = false): boolean {
  const port = new RegExp(`^http://127\\.0\\.0\\.1:(\\d+)/${service}(?:/|$)`).exec(value)?.[1];
  return port !== undefined && (token || port === localPort());
}

function isVendorAddress(value: string, swap: SwapTarget): boolean {
  try { return new URL(value).host === swap.host; } catch { return false; }
}

/** The `.env` files of a folder, as they stand beside each other: a program reads several of them together. */
function envFilesOf(dir: string): string[] {
  try { return fs.readdirSync(dir).filter(isEnvFile).sort(); } catch { return []; }
}

/** The keys of a folder's `.env` files with the service each is for, by folder: a scan reads them once. */
type FolderKeys = Map<string, Array<{ file: string; name: string; service: string }>>;

function keysOf(dir: string, known: FolderKeys): Array<{ file: string; name: string; service: string }> {
  const have = known.get(dir);
  if (have) return have;
  const out: Array<{ file: string; name: string; service: string }> = [];
  const seen = new Set<string>();
  for (const other of envFilesOf(dir)) {
    const file = path.join(dir, other);
    for (const { name, value } of envLines(readOr(file))) {
      if (PUBLIC_NAME.test(name) || looksMadeUp(value) || seen.has(`${file}\n${name}`)) continue;
      const service = recognise(name, value)?.kind?.swap?.service;
      if (service) { seen.add(`${file}\n${name}`); out.push({ file, name, service }); }
    }
  }
  known.set(dir, out);
  return out;
}

/**
 * The other keys in this folder's `.env` files whose requests go wherever the
 * same address variable points. The variable is one for all of them, so they
 * are moved, and put back, together: a key left behind would be sent to
 * aquaman, which refuses it. No more are listed than are too many for one question.
 */
export function companions(file: string, name: string, service: string, known: FolderKeys = new Map()): Array<{ file: string; name: string }> {
  const out: Array<{ file: string; name: string }> = [];
  for (const k of keysOf(path.dirname(file), known)) {
    if (k.service === service && !(k.file === file && k.name === name) && out.push({ file: k.file, name: k.name }) >= KEYS_PER_DIALOG) break;
  }
  return out;
}

/** Why a container is the one that reads this file, or null. Compose files are looked for up to the repository's root. */
function containerReads(file: string, name: string, home: string): string | null {
  const why = 'It is handed to a container, which cannot reach an address of this Mac.';
  const own = path.dirname(file);
  for (let dir = own, up = 0; up < 8 && dir !== path.dirname(dir) && dir !== home; dir = path.dirname(dir), up++) {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return null; }
    for (const compose of names.filter((n) => COMPOSE.test(n))) {
      const text = readOr(path.join(dir, compose));
      if (dir === own ? text.includes('env_file') || text.includes(name) : text.includes(path.relative(dir, file))) return why;
    }
    if (names.includes('.git')) return null;
  }
  return null;
}

/**
 * What can be done about the key under `name` in this `.env` file, and why
 * not more. `aquaman move` asks the same question again before it changes
 * anything, so a scan's answer is never relied on.
 */
export function judge(file: string, name: string, kind: KeyKind | null, home: string = os.homedir(), known?: FolderKeys): Judgement {
  const alone = judgeAlone(file, name, kind, home);
  if (alone.action !== 'move') return alone;
  const beside = companions(file, name, alone.service!, known);
  if (beside.length >= KEYS_PER_DIALOG) return { action: 'stays', why: `Its folder holds more than ${KEYS_PER_DIALOG} keys for the same service. They share one address, so they can only be moved together, and that is more than one question can show.` };
  for (const other of beside) {
    const base = path.basename(other.file);
    if (DEPLOYMENT.test(base)) {
      // A `.local` file is read before it, so its token and address stay together.
      if (path.basename(file).endsWith('.local')) continue;
      return { action: 'stays', why: `${base} holds a key for the same service. Run from there, the project would send that one to aquaman, which refuses it.` };
    }
    if (!assignment(readOr(other.file), other.name).ok) return { action: 'stays', why: `${other.name} in ${base} goes to the same address, and its line can be read in more than one way.` };
  }
  return alone;
}

function judgeAlone(file: string, name: string, kind: KeyKind | null, home: string): Judgement {
  const stays = (why: string): Judgement => ({ action: 'stays', why });
  if (PUBLIC_NAME.test(name)) return stays('Its name puts it into pages sent to the browser, where anyone can read it. The request has to go through a server of yours.');
  const swap = kind?.swap;
  if (!swap) return stays('The program needs the value itself, so a local token cannot take its place.');
  if (path.basename(file) === DIRENV) return stays('This file is a script that direnv runs. Put the key into a .env file, then it can be moved.');
  const read = readPlain(file, FILE_MAX);
  if (read === null) return stays('The file cannot be read.');
  const text = read;
  const known = { service: swap.service, address: swap.address };
  const own = assignment(text, name);
  if (!own.ok) return stays(own.reason === 'twice' ? `${name} is set twice in this file.` : `The line that sets ${name} can be read in more than one way.`);
  if (DEPLOYMENT.test(path.basename(file))) return stays('This file is for a deployment, and the address of a key moved here only works on this Mac.');
  for (const shell of SHELL_FILES) {
    const set = envLines(readOr(path.join(home, shell))).find((l) => (l.name === name || l.name === swap.address) && l.value !== '');
    if (set) return stays(`~/${shell} sets ${set.name} too, and programs started from a terminal use that one. Take the line out there first.`);
  }
  const container = containerReads(file, name, home);
  if (container) return stays(container);
  const dir = path.dirname(file);
  for (const sibling of envFilesOf(dir)) {
    const lines = envLines(readOr(path.join(dir, sibling))).filter((l) => l.name === swap.address);
    if (lines.length === 0 || (lines.length === 1 && isOwnAddress(lines[0]!.value, swap.service, envFilesOf(dir).some((f) => envLines(readOr(path.join(dir, f))).some((l) => LOCAL_TOKEN.test(l.value)))))) continue;
    const vendors = lines.length === 1 && (lines[0]!.value === '' || isVendorAddress(lines[0]!.value, swap));
    if (vendors && path.join(dir, sibling) === file) continue;
    return stays(vendors ? `${swap.address} is set in ${sibling}, which is read together with this file. Take that line out first.`
      : `${swap.address} is set already, in ${sibling}, so the requests go to an address of your own.`);
  }
  const code = factsOf(projectOf(file, home).dir, name, swap);
  const usual = swap.names.includes(name);
  if (swap.service === 'gemini') {
    if (code.otherGoogle) return stays('The code uses it for another service of Google, which needs the value itself.');
    if (name === 'GOOGLE_API_KEY' && !code.googleAi) return stays('Many services of Google take a key like this, and nothing in this project shows that it is for Gemini.');
  }
  if (code.elsewhere) return stays('The code sends requests with this client to another address, so aquaman would not get them.');
  if (!(swap.automatic && usual) && !code.reads) return stays(`Nothing in this project's own code reads ${name}, so what uses it cannot be pointed at aquaman.`);
  if (code.vendorHost || (!(swap.automatic && usual) && !code.address)) {
    return {
      action: 'code', ...known,
      why: `The code has to read the address from ${swap.address} first. That is a small change your coding agent can make.`,
    };
  }
  return { action: 'move', ...known };
}

function readOr(file: string): string {
  return readPlain(file, FILE_MAX) ?? '';
}

/** The lines a move changes, before and after, with nothing of the key but its end. */
export function change(name: string, tail: string | undefined, service: string, origin: string): { before: string[]; after: string[] } {
  const swap = SWAP_TARGETS.get(service)!;
  return { before: [`${name}=…${tail ?? ''}`], after: [`${name}=${PROJECT_TOKEN_PREFIX}…`, `${swap.address}=${origin}/${service}${swap.path}`] };
}

/** What to hand a coding agent for a key whose address is only in the code. */
export function codeRequest(service: string, name: string, address: string, folder: string): string {
  // The folder's name goes into words an agent acts on, so only plain characters of it do.
  const project = projectLabel(folder);
  return `In the project "${project}", make every request to ${service} take its base URL from the environment variable ${address} when it is set, and use the vendor's normal address when it is not. Keep reading the key from ${name}. Change nothing else, and do not open or print the .env file.`;
}

// ---- agent hosts ----

interface HostFile { file: string; host: string; form: 'env' | 'json' | 'text' }

/** Where agents keep settings inside a project. */
const PROJECT_SETTINGS: ReadonlyArray<[string, string, HostFile['form']]> = [
  ['.mcp.json', 'Claude Code', 'json'],
  ['.claude/settings.json', 'Claude Code', 'json'],
  ['.claude/settings.local.json', 'Claude Code', 'json'],
  ['.codex/config.toml', 'Codex', 'text'],
  ['.cursor/mcp.json', 'Grok Build', 'json'],
  ['.grok/config.toml', 'Grok Build', 'text'],
  ['.agents/mcp_config.json', 'Antigravity', 'json'],
];

function readHostFile(scan: Scan, { file, host, form }: HostFile): void {
  const got = fs.existsSync(file) ? scan.read(file, 64 * FILE_MAX) : null;
  if (got) scan.seen.push(...keysOfHost(got.text, form, { where: 'agent', file, project: host, days: got.days }));
}

const listing = (scan: Scan) => (dir: string): fs.Dirent[] => (fs.existsSync(dir) ? scan.list(dir) : []);

/** The folders OpenClaw keeps its settings and sessions in: one per profile, and one it was told to use instead. */
function openclawFolders(scan: Scan): Array<{ dir: string; profile?: string }> {
  const out: Array<{ dir: string; profile?: string }> = [];
  for (const e of scan.list(scan.home)) {
    const named = /^\.openclaw(?:-(.+))?$/.exec(e.name);
    if (named && e.isDirectory()) out.push({ dir: path.join(scan.home, e.name), ...(named[1] ? { profile: named[1] } : {}) });
  }
  const moved = process.env['OPENCLAW_STATE_DIR'];
  if (moved && path.isAbsolute(moved) && !out.some((o) => o.dir === path.resolve(moved))) out.push({ dir: path.resolve(moved) });
  return out;
}

/**
 * Where agent hosts keep their settings. Read only, and only by a scan a
 * person started: whatever changes a host's settings goes through that host's
 * own program.
 */
function hostFiles(scan: Scan): HostFile[] {
  const at = (...p: string[]): string => path.join(scan.home, ...p);
  // An agent can be told to keep its settings elsewhere.
  const moved = (name: string, usual: string): string => process.env[name] || at(usual);
  const there = listing(scan);
  const out: HostFile[] = [
    { file: at('.hermes', '.env'), host: 'Hermes', form: 'env' },
    { file: path.join(moved('CODEX_HOME', '.codex'), 'config.toml'), host: 'Codex', form: 'text' },
    { file: path.join(moved('CLAUDE_CONFIG_DIR', '.claude'), 'settings.json'), host: 'Claude Code', form: 'json' },
    { file: path.join(process.env['CLAUDE_CONFIG_DIR'] || scan.home, '.claude.json'), host: 'Claude Code', form: 'text' },
    { file: at('.cursor', 'mcp.json'), host: 'Grok Build', form: 'json' },
    { file: at('.gemini', 'config', 'mcp_config.json'), host: 'Antigravity', form: 'json' },
    { file: path.join(moved('COPILOT_HOME', '.copilot'), 'mcp-config.json'), host: 'Copilot CLI', form: 'json' },
    { file: path.join(moved('GROK_HOME', '.grok'), 'config.toml'), host: 'Grok Build', form: 'text' },
    { file: at('Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), host: 'Claude Desktop', form: 'json' },
  ];
  for (const e of there(at('.hermes', 'profiles'))) {
    if (e.isDirectory()) out.push({ file: at('.hermes', 'profiles', e.name, '.env'), host: `Hermes (${e.name})`, form: 'env' });
  }
  for (const { dir, profile } of openclawFolders(scan)) {
    const host = profile ? `OpenClaw (${profile})` : 'OpenClaw';
    out.push({ file: path.join(dir, 'openclaw.json'), host, form: 'json' }, { file: path.join(dir, '.env'), host, form: 'env' });
    for (const agent of there(path.join(dir, 'agents'))) {
      if (agent.isDirectory()) out.push({ file: path.join(dir, 'agents', agent.name, 'agent', 'auth-profiles.json'), host, form: 'json' });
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
function judgeHost(place: KeyPlace): Pick<FoundKey, 'action' | 'why' | 'command' | 'host' | 'profile'> {
  const [, host, profile] = /^(OpenClaw|Hermes)(?: \((.+)\))?$/.exec(place.project ?? '') ?? [];
  return { ...judgeHostKey(place, host, profile), ...(host ? { host: host === 'Hermes' ? 'hermes' : 'openclaw' } : {}), ...(profile ? { profile } : {}) };
}

function judgeHostKey(place: KeyPlace, host?: string, profile?: string): Pick<FoundKey, 'action' | 'why' | 'command'> {
  const name = place.name ?? '';
  // A profile is a folder's name, which can be anything, and this line is there to be pasted.
  const flag = !profile ? '' : /^[\w.][\w.-]*$/.test(profile) ? ` --profile ${profile}` : ` --profile='${profile.replace(/'/g, `'\\''`)}'`;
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

/** The text a person typed, from one line of an agent's session file; null for every other line. */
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
  // OpenClaw.
  if (entry.type === 'message' && entry.message?.role === 'user') return parts(entry.message.content, 'text');
  // Antigravity puts notes of its own after the request.
  if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT' && typeof entry.content === 'string') {
    return /^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/.exec(entry.content)?.[1] ?? entry.content;
  }
  // Copilot CLI keeps what it added to the request beside it.
  if (entry.type === 'user.message') return typeof entry.data?.content === 'string' ? entry.data.content : null;
  if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') return typeof entry.payload.message === 'string' ? entry.payload.message : null;
  return null;
}

function chatFiles(scan: Scan): string[] {
  const out: string[] = [];
  const list = listing(scan);
  const claude = path.join(process.env['CLAUDE_CONFIG_DIR'] || path.join(scan.home, '.claude'), 'projects');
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
  codex(path.join(process.env['CODEX_HOME'] || path.join(scan.home, '.codex'), 'sessions'), 3);
  for (const { dir } of openclawFolders(scan)) {
    const agents = path.join(dir, 'agents');
    for (const agent of list(agents)) {
      const sessions = path.join(agents, agent.name, 'sessions');
      // A trajectory is a second record of the same session.
      for (const f of list(sessions)) if (f.isFile() && f.name.endsWith('.jsonl') && !f.name.endsWith('.trajectory.jsonl')) out.push(path.join(sessions, f.name));
    }
  }
  const brain = path.join(scan.home, '.gemini', 'antigravity-cli', 'brain');
  for (const e of list(brain)) {
    const file = path.join(brain, e.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (e.isDirectory() && fs.existsSync(file)) out.push(file);
  }
  const copilot = path.join(process.env['COPILOT_HOME'] || path.join(scan.home, '.copilot'), 'session-state');
  for (const e of list(copilot)) {
    const file = path.join(copilot, e.name, 'events.jsonl');
    if (e.isDirectory() && fs.existsSync(file)) out.push(file);
  }
  return out;
}

const QUICK = /sk-|AIza|k_live_|k_test_|gh[pousr]_|github_pat_|xox[bpe]-|AKIA|:AA|npm_|hf_|gsk_|xai-|pplx-|SG\./;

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
    if (!/"user|"USER_INPUT"/.test(line) || !QUICK.test(line)) continue;
    const typed = typedText(line);
    if (typed === null) continue;
    for (const { value, kind } of keysInText(typed, true)) scan.seen.push({ value, kind, label: kind.label, place });
  }
}

// ---- the scan ----

export function scanForKeys(options: ScanOptions = {}): ScanResult {
  const home = options.home ?? os.homedir();
  const scan = new Scan(home, options.budgetMs ?? 60_000, options.now ?? Date.now());

  const onFolder = (envs: string[]): void => {
    for (const file of envs) {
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
  for (const file of options.envs ?? []) onFolder([file]);
  if (options.roots) for (const root of options.roots) walk(scan, path.resolve(root), DEPTH, onFolder);
  else if (!options.envs) {
    // Files of the home folder itself, then each folder in it that is not one of the system's.
    onFolder(['.env', '.env.local'].map((n) => path.join(home, n)).filter((f) => fs.existsSync(f)));
    for (const e of scan.list(home)) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIR.has(e.name)) walk(scan, path.join(home, e.name), DEPTH, onFolder);
    }
    for (const name of SHELL_FILES) {
      const file = path.join(home, name);
      // Often a link into a folder of settings that is kept elsewhere.
      const got = fs.existsSync(file) ? scan.read(file, FILE_MAX, true) : null;
      if (got) scan.seen.push(...keysInSettings(got.text, { where: 'shell', file, days: got.days }));
    }
    for (const file of hostFiles(scan)) readHostFile(scan, file);
  }
  if (options.chats) {
    const known = new Map(scan.seen.map((s) => [s.value, s]));
    for (const file of chatFiles(scan)) { if (scan.over()) break; scanChat(scan, file, known); }
  }
  return result(scan);
}

function result(scan: Scan): ScanResult {
  // An id says that two places hold one key, and nothing about the key: it is made with a value that is thrown away.
  const salt = randomBytes(32);
  const byValue = new Map<string, Sighting[]>();
  for (const s of scan.seen) byValue.set(s.value, [...(byValue.get(s.value) ?? []), s]);
  const keys: FoundKey[] = [];
  const known: FolderKeys = new Map();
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
        const judged: Judgement = scan.over() ? { action: 'stays', why: 'The scan ran out of time before it looked at this one. Scan its folder alone.' }
          : judge(place.file, place.name!, sightings.find((s) => s.place === place)!.kind, scan.home, known);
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
    v: 1, keys, moved: scan.moved, files: scan.files, projects: scan.projects, chats: scan.chats,
    unread: { denied: scan.denied, size: scan.tooLarge, time: scan.late },
  };
}
