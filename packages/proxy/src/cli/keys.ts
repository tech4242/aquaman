/**
 * `aquaman start`, `scan`, `move` and `keys`: finding the keys that lie in
 * files, moving them into the vault, and looking after them there. The Mac
 * app runs these commands with `--json` and shows what they print; there is
 * nothing it can do that they cannot.
 */

import { aqua, grey } from './look.js';
import { NO_LOGIN_ITEM } from '../service-unit.js';
import { printJson } from './json.js';
import type { Command } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfigDir, loadConfig } from '../core/index.js';
import { KEYS_PATH } from '../caller.js';
import { clampPromptTimeout, PROMPT_TIMEOUT_SECONDS, PROMPT_TIMEOUT_MIN_SECONDS, PROMPT_TIMEOUT_MAX_SECONDS } from '../credential-prompt.js';
import { VAULT_READ_CAN_PROMPT } from '../core/credentials/vault-cli.js';
import { isVaultName, VAULT_TITLE } from '../core/credentials/vaults.js';
import { vaultLines } from './vaults.js';
import { assignment, readPlain } from '../move/env-file.js';
import { hostFile, hostReady, pluginInstall, pluginPresent, wireHost } from './hosts.js';
import { backupsWithKeys } from '../move/hosts.js';
import { AGENT_TITLE, isAgentHost, type AgentHost } from '../core/credentials/agent-access.js';
import { activityIn, usage, type LogEntry } from './activity.js';
import { KEYS_PER_DIALOG } from '../move/kinds.js';
import { change, codeRequest, companions, isEnvFile, scanForKeys, LOCAL_TOKEN, type FoundKey, type ScanResult } from '../move/scan.js';

export interface KeyCliHelpers {
  version: string;
  proxyPost(socketPath: string, urlPath: string, body: Record<string, unknown>, timeoutMs: number):
    Promise<{ status: number; json: any } | { error: string; code: string }>;
  proxyPid(socketPath: string): Promise<number | null>;
  loginItemPresent(): boolean;
  /** The newest entries of the audit log. */
  readLog(): Promise<LogEntry[]>;
  /** Config, daemon and the address programs use; ends the process with an error when that is not possible. */
  /** `address`: also switch on the local address that apps and agent hosts send their requests to. */
  bringUp(json: boolean, address: boolean): Promise<Record<string, any>>;
}

const home = os.homedir();
/** A path as a person reads it, with nothing in it that a terminal acts on. */
export const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, '?');
const short = (file: string): string => plain(file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const socketPath = (): string => path.join(getConfigDir(), 'proxy.sock');

/** Why a request to the daemon got no answer. Only one nobody took means that aquaman is not running. */
export const noAnswer = (r: { error: string; code: string }): { error: string; code: string; fix?: string } =>
  r.code === 'proxy_unreachable' ? { error: 'aquaman is not running', code: 'not_running', fix: 'aquaman start' }
  : r.code === 'bad_response' ? { error: 'An older version of aquaman is still running', code: r.code, fix: 'aquaman start' } : { error: r.error, code: r.code };

/** What the vault holds, by name, as the daemon reads it; on some vaults that asks the person. */
export interface Stored { service: string; key: string; linked: boolean; shared: boolean; vault?: string; folder?: string }
export async function stored(helpers: KeyCliHelpers): Promise<{ stored: Stored[] } | { error: string; code: string; fix?: string }> {
  const r = await helpers.proxyPost(socketPath(), KEYS_PATH, { action: 'stored' }, 180_000);
  if ('error' in r) return noAnswer(r);
  return Array.isArray(r.json?.stored) ? r.json : { error: r.json?.error ?? 'The daemon did not answer', code: r.json?.code ?? 'no_answer', ...(r.json?.fix ? { fix: r.json.fix } : {}) };
}
/** The keys that were moved out of projects; none when nobody answers. */
export async function listed(helpers: KeyCliHelpers): Promise<Array<{ project: string; service: string; key: string }>> {
  const r = await helpers.proxyPost(socketPath(), KEYS_PATH, { action: 'list' }, 60_000);
  return 'error' in r || !Array.isArray(r.json?.keys) ? [] : r.json.keys;
}

/** The text a coding agent is given for a key whose address is only in the code. */
function handOver(k: FoundKey): string {
  return codeRequest(k.target!.service, k.target!.name, k.target!.address, k.places[0]!.project ?? 'this project');
}

export function renderScan(r: ScanResult, chats: boolean): string[] {
  const out: string[] = [];
  const line = (k: FoundKey): string => {
    const p = k.places[0]!;
    return `  ${plain(p.name ?? k.label).padEnd(28)} ${k.label}${k.tail ? grey(` …${k.tail}`) : ''}\n${' '.repeat(31)}${grey(`${short(p.file)}${p.line ? `:${p.line}` : ''}`)}`;
  };
  const group = (action: FoundKey['action'], title: string, note: (k: FoundKey) => string | undefined): void => {
    const mine = r.keys.filter((k) => k.action === action);
    if (mine.length === 0) return;
    out.push('', title);
    for (const k of mine) {
      out.push(line(k));
      const text = note(k);
      if (text) out.push(`${' '.repeat(31)}${text}`);
    }
  };
  group('move', 'Ready to move into your vault:', () => undefined);
  group('code', 'Can be moved after a one-line change. Hand this to your coding agent:', (k) => `"${handOver(k)}"`);
  group('host', 'In an agent\'s own settings:', (k) => `→ ${k.command}`);
  group('stays', 'Stays where it is for now:', (k) => k.why);
  const inChats = r.keys.filter((k) => k.replace);
  if (inChats.length > 0) {
    out.push('', 'Written in an AI chat, so replace it where you got it:');
    for (const k of inChats) out.push(`  ${k.label}${k.tail ? ` …${k.tail}` : ''}  ${plural(k.places.filter((p) => p.where === 'chat').length, 'chat')}`);
  }
  if (r.keys.length === 0) out.push('', 'No keys in plain text were found.');
  out.push('', `Looked at ${plural(r.files, 'file')} in ${plural(r.projects, 'project')}${chats ? ` and ${plural(r.chats, 'chat')}` : ''}.${r.moved.length ? ` ${plural(r.moved.length, 'key')} moved already.` : ''}`);
  if (!chats) out.push('AI chats were not opened. To look there too: aquaman scan --chats');
  if (r.unread.denied.length) out.push(`Not allowed to open: ${r.unread.denied.map(short).join(', ')}`);
  if (r.unread.size) out.push(`${plural(r.unread.size, 'file')} not read: too large, or only in the cloud.`);
  if (r.unread.time) out.push('Stopped before everything was looked at. Name the folders to look in: aquaman scan <folder>');
  const files = [...new Set(r.keys.filter((k) => k.action === 'move').map((k) => k.places[0]!.file))];
  if (files.length) out.push('', `Next: aquaman move ${files.slice(0, 3).map((f) => shellWord(short(f))).join(' ')}`);
  return out;
}

/** A path as it can be pasted into a shell; a leading `~` stays outside the quotes, where the shell reads it. */
function shellWord(text: string): string {
  if (/^[A-Za-z0-9_./~@%+=:,-]+$/.test(text)) return text;
  const [head, rest] = text.startsWith('~/') ? ['~/', text.slice(2)] : ['', text];
  return `${head}'${rest.replace(/'/g, `'\\''`)}'`;
}

/** Where apps reach aquaman, as the config has it; nothing has to run for this to be known. */
function originOf(): string {
  return `http://127.0.0.1:${loadConfig().loopback?.port ?? 8585}`;
}

/** The keys a move of these would change, the ones that go with them included, each with its lines before and after. */
function preview(items: Array<{ file: string; name: string }>): Array<Record<string, unknown>> {
  const folders = [...new Set(items.map((i) => path.dirname(i.file)))];
  const envs = folders.flatMap((d) => { try { return fs.readdirSync(d).filter(isEnvFile).sort().map((n) => path.join(d, n)); } catch { return []; } });
  const ready = scanForKeys({ envs }).keys.filter((k) => k.action === 'move');
  const at = (i: { file: string; name: string }): FoundKey | undefined => ready.find((k) => k.target!.file === i.file && k.target!.name === i.name);
  const wanted = new Set<FoundKey>();
  for (const i of items) {
    const key = at(i);
    if (!key) continue;
    wanted.add(key);
    for (const c of companions(i.file, i.name, key.target!.service)) { const other = at(c); if (other) wanted.add(other); }
  }
  return [...wanted].map((k) => ({ file: k.target!.file, name: k.target!.name, service: k.target!.service, ...change(k.target!.name, k.tail, k.target!.service, originOf()) }));
}

function isFolder(file: string): boolean {
  try { return fs.statSync(file).isDirectory(); } catch { return false; }
}

/** What `aquaman move` is told to move: a `.env` file or a folder for all that can be moved there, `<file>:<NAME>` for one. */
export function moveItems(words: string[], cwd: string): { items: Array<{ file: string; name: string }>; problems: string[] } {
  const items: Array<{ file: string; name: string }> = [];
  const problems: string[] = [];
  const real = (file: string): string => {
    // The folder as the system names it, so one file is one file whichever way it was reached.
    try { return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)); } catch { return file; }
  };
  const add = (file: string, name: string): void => { if (!items.some((i) => i.file === file && i.name === name)) items.push({ file, name }); };
  for (const word of words.length ? words : ['.env']) {
    const named = /^(.*):([A-Za-z_][A-Za-z0-9_]*)$/.exec(word);
    const file = real(path.resolve(cwd, named ? named[1]! : word));
    if (named) { add(file, named[2]!); continue; }
    const folder = isFolder(file);
    const envs = folder ? fs.readdirSync(file).filter(isEnvFile).map((n) => path.join(real(path.join(file, 'x')).slice(0, -2), n)) : [file];
    const found = scanForKeys({ envs }).keys.filter((k) => k.action === 'move');
    if (found.length === 0) problems.push(!fs.existsSync(file) ? `There is no file ${short(file)}` : `${short(file)} has no key that can be moved. To see why: aquaman scan ${shellWord(short(folder ? file : path.dirname(file)))}`);
    for (const k of found) add(k.target!.file, k.target!.name);
  }
  return { items, problems };
}

/** What to run, without the words before it: a fix is copied into a terminal. */
const command = (fix: string): string => fix.replace(/^Run: /, '');

/** A time as this machine's clock had it. */
function localTime(iso: string): string {
  const d = new Date(iso);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Whether the file still holds a local token under the name; the file is read, nothing of it is kept. */
function stateOf(file: string, name: string): 'ok' | 'changed' | 'gone' {
  const text = readPlain(file);
  if (text === null) return 'gone';
  const found = assignment(text, name);
  return found.ok && LOCAL_TOKEN.test(found.line.value) ? 'ok' : 'changed';
}

/** The agent hosts whose keys were moved. Names only, and only to show them: nothing is decided on this file. */
interface AgentKey { host: AgentHost; profile?: string; service: string; name: string }
const agentsFile = (): string => path.join(getConfigDir(), 'agents.json');
export function agentKeys(): AgentKey[] {
  try {
    const all = JSON.parse(fs.readFileSync(agentsFile(), 'utf-8'));
    return Array.isArray(all) ? all.filter((a) => isAgentHost(a?.host) && typeof a.service === 'string' && typeof a.name === 'string') : [];
  } catch { return []; }
}
function noteAgentKeys(added: AgentKey[]): void {
  const id = (a: AgentKey): string => `${a.host} ${a.profile ?? ''} ${a.name}`;
  const kept = agentKeys().filter((a) => !added.some((b) => id(a) === id(b)));
  try { fs.writeFileSync(agentsFile(), JSON.stringify([...kept, ...added], null, 2), { mode: 0o600 }); } catch { /* the list is shorter, nothing else */ }
}

export function registerKeyCommands(program: Command, helpers: KeyCliHelpers): void {
  const fail = (json: boolean, result: Record<string, unknown>, code = 1): never => {
    if (json) printJson({ ...result, status: result['status'] ?? 'error' });
    else {
      console.error(String(result['error'] ?? result['reason'] ?? result['status']).split('\n').map(plain).join('\n'));
      if (result['fix']) console.error(`Fix: ${plain(command(String(result['fix'])))}`);
    }
    process.exit(code);
  };
  const seconds = (raw: string, json: boolean): number => {
    if (!/^\d+$/.test(raw)) fail(json, { error: `Invalid --timeout: ${raw}`, fix: `Give a whole number of seconds between ${PROMPT_TIMEOUT_MIN_SECONDS} and ${PROMPT_TIMEOUT_MAX_SECONDS}` });
    return clampPromptTimeout(Number(raw));
  };
  /** On Linux each key is a password prompt of its own, and each waits as long. */
  const dialogs = process.platform === 'linux' ? KEYS_PER_DIALOG : 1;
  /** Asks the daemon; ends the process when there is none or it does not take the question. */
  const post = async (body: Record<string, unknown>, json: boolean, waits = 0): Promise<any> => {
    const r = await helpers.proxyPost(socketPath(), KEYS_PATH, waits ? { ...body, timeout_seconds: waits } : body, (waits * dialogs + 60) * 1000);
    if ('error' in r) return fail(json, { fix: 'aquaman start', ...noAnswer(r) }, 4);
    if (r.json?.status === undefined && r.status !== 200) return fail(json, { ...r.json }, 4);
    return r.json;
  };
  /** Prints what became of a question to the person, and ends with the code every such command uses. */
  const outcome = (r: any, json: boolean, words: (one: any) => string): never => {
    if (json) printJson(r);
    else {
      for (const one of r.results ?? []) {
        if (one.status === 'failed') { console.error(`  ✗ ${one.name}: ${plain(String(one.error))}`); if (one.fix) console.error(`    → ${plain(command(one.fix))}`); }
        else console.log(`  ✓ ${words(one)}`);
        if (one.still) console.log(`    • The key itself is still written in ${short(one.file)}, line ${one.still.join(', ')}`);
      }
      if (!r.results) (r.error || r.status === 'declined' || r.status === 'pending' ? console.error : console.log)(r.error ?? (r.reason ? `${r.status}: ${r.reason}` : words(r)));
      if (r.fix) console.error(`Fix: ${command(r.fix)}`);
    }
    process.exit(({ declined: 2, pending: 3, failed: 1, partly: 1 } as Record<string, number>)[r.status] ?? (r.error ? 1 : 0));
  };
  /** An agent host: its keys to the vault first, then its settings through its own program, then its plugin. */
  const moveHost = async (host: AgentHost, profile: string | undefined, waits: number, json: boolean): Promise<void> => {
    const called = AGENT_TITLE[host];
    const ready = await hostReady(host, profile);
    if (!ready.ok) fail(json, { ...ready, status: 'failed', code: 'host_not_ready' });
    if (!json) console.log(`Reading ${called}'s settings. If they hold a key that can be moved, a window asks you to confirm.`);
    const taken = await post({ action: 'take', host, file: await hostFile(host, profile), ...(profile ? { profile } : {}) }, json, waits);
    const stored: any[] = (taken.results ?? []).filter((r: any) => r.status === 'stored');
    if (taken.status === 'nothing') {
      if (json) printJson({ status: 'nothing', host }); else console.log(`${called} holds no key that can be moved.`);
      process.exit(0);
    }
    if (stored.length === 0) outcome(taken, json, () => '');
    const wired = await wireHost(host, stored.map((r) => r.service), profile);
    if (!wired.ok) {
      fail(json, { status: 'failed', host, code: 'host_not_changed', error: `The keys are in your vault, but ${called} still uses its own copy: ${wired.error}`, ...(wired.fix ? { fix: wired.fix } : {}), results: taken.results });
    }
    noteAgentKeys(stored.map((r) => ({ host, ...(profile ? { profile } : {}), service: r.service, name: r.name })));
    const plugin = pluginPresent(host, profile) ? null : pluginInstall(host, profile).join(' ');
    const copies = host === 'openclaw' ? backupsWithKeys(await hostFile(host, profile)) : [];
    const result = { ...taken, ...(copies.length ? { copies } : {}), status: stored.length === taken.results.length ? 'moved' : 'partly', host, ...(wired.ok && wired.note ? { note: wired.note } : {}), ...(plugin ? { plugin_install: plugin } : {}), results: taken.results.map((r: any) => (r.status === 'stored' ? { ...r, status: 'moved' } : r)) };
    if (!json) {
      if (wired.ok && wired.note) console.log(`  • ${wired.note}.`);
      for (const c of copies) console.log(`  • OpenClaw keeps a backup that still holds the old key. Once everything works, delete it: ${short(c)}`);
      if (plugin) console.log(`  • To see aquaman's state inside ${called}, add its plugin from ${called}'s own catalog: ${plugin}`);
    }
    outcome(result, json, (one) => `${one.name} is in your vault. ${called} holds a local token now`);
  };
  const CODES = `
Exit codes: 0 done, 1 not possible (or only some of them), 2 a person said no,
3 nobody answered, 4 the daemon is not running or does not take the question.`;

  program
    .command('start')
    .description('Start aquaman in the background: config, daemon, and the local address apps send their requests to. Safe to repeat')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (opts: { json?: boolean }) => {
      const json = Boolean(opts.json);
      const result = await helpers.bringUp(json, true);
      if (json) printJson(result);
      else if (!helpers.loginItemPresent() && !vaultLines().some((v) => (v.main || v.added) && NO_LOGIN_ITEM.has(v.name))) console.log('  • It stops when you log out. To start it at every login: aquaman service install');
      process.exit(0);
    });

  program
    .command('scan')
    .description('Find API keys in plain text on this machine. Reads only, needs no daemon, sends nothing anywhere, prints no key')
    .argument('[folders...]', 'Look only in these folders or .env files (default: your home folder, shell files and agent settings)')
    .option('--chats', 'Also look in your chats with agents (Claude Code, Codex, OpenClaw, Antigravity, Copilot CLI) for keys you typed there')
    .option('--json', 'Print one JSON object and nothing else')
    .action((folders: string[], opts: { chats?: boolean; json?: boolean }) => {
      const roots: string[] = [];
      const envs: string[] = [];
      for (const f of folders) {
        if (!fs.existsSync(f)) fail(Boolean(opts.json), { error: `There is no file or folder ${f}` });
        const real = fs.realpathSync.native(f);
        if (isFolder(real)) roots.push(real);
        else if (isEnvFile(path.basename(real)) || path.basename(real) === '.envrc') envs.push(real);
        else fail(Boolean(opts.json), { error: `${short(real)} is not a .env file`, fix: 'Name a folder or a .env file' });
      }
      const result = scanForKeys({ chats: Boolean(opts.chats), ...(roots.length ? { roots } : {}), ...(envs.length ? { envs } : {}) });
      if (opts.json) printJson({ ...result, keys: result.keys.map((k) => ({ ...k, ...(k.target ? { change: change(k.target.name, k.tail, k.target.service, originOf()) } : {}), ...(k.action === 'code' ? { request: handOver(k) } : {}) })) });
      else for (const line of renderScan(result, Boolean(opts.chats))) console.log(line);
    });

  program
    .command('move')
    .description('Move keys from a .env file, Hermes or OpenClaw into your vault. What uses them keeps working. A person approves it in a dialog')
    .argument('[what...]', 'A .env file or a folder for every key that can be moved there, or <file>:<NAME> for one (default: .env here); or hermes, or openclaw')
    .option('--profile <name>', 'With hermes or openclaw: the profile whose keys to move')
    .option('--to <vault>', 'Store them in this vault, or in a place inside it: 1password/Work')
    .option('--for-project', 'With --to: new keys of the same project go there as well from now on')
    .option('--preview', 'Show the lines before and after, and change nothing')
    .option('--timeout <seconds>', `How long the dialog waits for an answer (${PROMPT_TIMEOUT_MIN_SECONDS}-${PROMPT_TIMEOUT_MAX_SECONDS})`, String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else')
    .addHelpText('after', CODES)
    .action(async (what: string[], opts: { json?: boolean; timeout: string; profile?: string; preview?: boolean; to?: string; forProject?: boolean }) => {
      const json = Boolean(opts.json);
      const waits = seconds(opts.timeout, json);
      if (what.length === 1 && isAgentHost(what[0]) && opts.preview) fail(json, { error: '--preview shows changes to .env files; the settings of Hermes and OpenClaw are changed by their own programs' });
      const [to, ...inside] = opts.to?.split('/') ?? [];
      if (to !== undefined && !isVaultName(to)) fail(json, { error: `aquaman does not know a vault called ${to}`, fix: `One of: ${Object.keys(VAULT_TITLE).join(', ')}` });
      if (what.length === 1 && isAgentHost(what[0]) && to !== undefined) fail(json, { error: '--to goes with .env files', fix: 'To choose where every new key goes: aquaman vault place' });
      if (opts.forProject && to === undefined) fail(json, { error: '--for-project goes with --to' });
      if (what.length === 1 && isAgentHost(what[0])) return moveHost(what[0], opts.profile, waits, json);
      if (opts.profile !== undefined) fail(json, { error: '--profile goes with hermes or openclaw: aquaman move hermes --profile <name>' });
      const { items, problems } = moveItems(what, process.cwd());
      if (items.length === 0) fail(json, { error: problems.join('\n') });
      if (opts.preview) {
        const changes = preview(items);
        if (json) printJson({ status: 'preview', results: changes, ...(problems.length ? { problems } : {}) });
        else {
          for (const c of changes) {
            console.log(`\n${short(String(c['file']))}`);
            for (const l of c['before'] as string[]) console.log(`  - ${grey(l)}`);
            for (const l of c['after'] as string[]) console.log(`  + ${aqua(l)}`);
          }
          for (const p of problems) console.error(p);
          for (const i of items) if (!changes.some((c) => c['file'] === i.file && c['name'] === i.name)) console.error(`${i.name} in ${short(i.file)} cannot be moved. To see why: aquaman scan ${shellWord(short(i.file))}`);
          if (changes.length) console.log('\nEvery other line stays as it is. Nothing was changed yet.');
        }
        process.exit(changes.length ? 0 : 1);
      }
      if (items.length > KEYS_PER_DIALOG) fail(json, { error: `${items.length} keys at once are more than one question can show`, fix: `Name at most ${KEYS_PER_DIALOG}: aquaman move <file>:<NAME> ...` });
      if (!json) console.log('If a window opens, answer it there.');
      const answer = await post({ action: 'move', items, ...(to === undefined ? {} : { to: { vault: to, ...(inside.length ? { folder: inside.join('/') } : {}) }, ...(opts.forProject ? { remember: true } : {}) }) }, json, waits);
      if (problems.length && answer.results) {
        answer.results.push(...problems.map((error) => ({ status: 'failed', name: 'Not moved', error })));
        if (answer.status === 'moved') answer.status = 'partly';
      }
      outcome(answer, json, (one) => `${one.name} is in your vault. ${short(one.file)} holds a local token now`);
    });

  const keys = program
    .command('keys')
    .description('The keys aquaman holds for your projects, and what used them')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (opts: { json?: boolean }) => {
      const json = Boolean(opts.json);
      const pid = await helpers.proxyPid(socketPath());
      const backend = loadConfig().credentials.backend;
      const daemon = { running: pid !== null, starts_at_login: helpers.loginItemPresent(), can_start_at_login: !vaultLines().some((v) => (v.main || v.added) && NO_LOGIN_ITEM.has(v.name)) };
      const listed = pid === null ? null : await helpers.proxyPost(socketPath(), KEYS_PATH, { action: 'list' }, 60_000);
      const answer: any = listed && !('error' in listed) ? listed.json : null;
      const activity = await helpers.readLog().then(activityIn, () => []);
      const list = ((answer?.keys ?? []) as any[]).map((k) => ({
        ...k, state: k.ended ? 'ended' : stateOf(k.file, k.name), ...usage(activity, (u) => u.caller === `project:${k.project}` && u.service === k.service),
      }));
      // A host set up before each had a token of its own uses the shared one; what that was used for is known by its service only.
      const agents = agentKeys().map((a) => ({ ...a, ...usage(activity, (u) => (u.caller === `agent:${a.host}` || u.caller === 'loopback') && u.service === a.service) }));
      const problem = pid === null ? { error: 'aquaman is not running, so apps whose keys were moved cannot reach their services', fix: 'aquaman start' }
        : listed && 'error' in listed ? (listed.code === 'bad_response' ? { error: 'An older version of aquaman is still running', fix: 'aquaman start' } : { error: listed.error })
        : answer?.keys === undefined ? { error: answer?.error ?? 'The daemon did not answer', code: answer?.code, fix: answer?.fix }
        : answer.origin === null ? { error: 'The address apps send their requests to is not switched on', fix: 'aquaman start' } : null;
      if (json) {
        printJson({ version: helpers.version, daemon, backend, vault_asks: VAULT_READ_CAN_PROMPT.has(backend), vaults: vaultLines().map((v) => (answer?.locked?.includes(v.name) ? { ...v, locked: true } : v)), ...(problem ?? {}), keys: list, agents });
        process.exit(0);
      }
      if (problem) { console.error(problem.error); if (problem.fix) console.error(`Fix: ${command(problem.fix)}`); if (list.length === 0) process.exit(4); }
      if (list.length + agents.length === 0) console.log('No keys were moved yet. To find some: aquaman scan');
      for (const k of list) {
        console.log(`${k.id}  ${k.name.padEnd(24)} ${k.project}  ${k.last_used ? `last used ${localTime(k.last_used)}` : 'no use recorded'}`);
        const file = short(k.file);
        if (k.state === 'ended') console.log(`          Its access was ended. To put the key back into ${file}: aquaman keys restore ${k.id}. To take it off this list: aquaman keys revoke ${k.id}`);
        else if (k.state === 'gone') console.log(`          ${file} is not there. If you moved the folder, it goes on working from its new place. If you deleted it: aquaman keys revoke ${k.id}`);
        else if (k.state === 'changed') console.log(`          ${file} was changed and holds no local token there now. To end its token: aquaman keys revoke ${k.id}`);
      }
      for (const a of agents) console.log(`${'agent'.padEnd(8)}  ${a.name.padEnd(24)} ${a.host}${a.profile ? ` (${a.profile})` : ''}  ${a.last_used ? `last used ${localTime(a.last_used)}` : 'no use recorded'}`);
      process.exit(0);
    });

  /** `--json` may stand before or after the subcommand's name. */
  const wantsJson = (opts: { json?: boolean }): boolean => Boolean(opts.json ?? keys.opts()['json']);

  keys
    .command('restore <ids...>')
    .description('Write keys back into the files they came from, as plain text. A person approves it in a dialog')
    .option('--timeout <seconds>', 'How long the dialog waits for an answer', String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else')
    .addHelpText('after', CODES)
    .action(async (ids: string[], opts: { json?: boolean; timeout: string }) => {
      const json = wantsJson(opts);
      outcome(await post({ action: 'restore', ids }, json, seconds(opts.timeout, json)), json, (one) => `${one.name} is back in ${short(one.file)}. Your vault keeps a copy`);
    });

  keys
    .command('replace <id>')
    .description('Replace the stored key with a new one from the vendor. You type it into a dialog; the projects need no change')
    .option('--timeout <seconds>', 'How long the dialog waits for an answer', String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else')
    .addHelpText('after', CODES)
    .action(async (id: string, opts: { json?: boolean; timeout: string }) => {
      const json = wantsJson(opts);
      outcome(await post({ action: 'replace', id }, json, seconds(opts.timeout, json)), json, (r) => `The new ${r.service} key is in use for: ${r.projects.join(', ')}`);
    });

  keys
    .command('revoke <id>')
    .description('End a project\'s local token at once; the key stays in your vault. For one that was ended: take it off the list')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (id: string, opts: { json?: boolean }) => {
      const json = wantsJson(opts);
      outcome(await post({ action: 'revoke', id }, json), json, (r) => (r.status === 'removed' ? `${r.project} is off the list. The key is still in your vault` : `${r.project} can no longer use ${r.service} through aquaman. To put the key back into its file: aquaman keys restore ${id}`));
    });
}
