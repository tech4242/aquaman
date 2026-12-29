/**
 * `aquaman start`, `scan`, `move` and `keys`: finding the keys that lie in
 * files, moving them into the vault, and looking after them there. The Mac
 * app runs these commands with `--json` and shows what they print; there is
 * nothing it can do that they cannot.
 */

import type { Command } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfigDir, loadConfig } from '../core/index.js';
import { KEYS_PATH } from '../caller.js';
import { clampPromptTimeout, PROMPT_TIMEOUT_SECONDS, PROMPT_TIMEOUT_MIN_SECONDS, PROMPT_TIMEOUT_MAX_SECONDS } from '../credential-prompt.js';
import { assignment } from '../move/env-file.js';
import { hostFile, hostReady, pluginInstall, pluginPresent, wireHost } from './hosts.js';
import { backupsWithKeys, isHostName, type HostName } from '../move/hosts.js';
import { KEYS_PER_DIALOG } from '../move/keys-endpoint.js';
import { codeRequest, scanForKeys, LOCAL_TOKEN, type FoundKey, type ScanResult } from '../move/scan.js';

interface LogEntry { timestamp: Date | string; type: string; data: unknown }

export interface KeyCliHelpers {
  version: string;
  proxyPost(socketPath: string, urlPath: string, body: Record<string, unknown>, timeoutMs: number):
    Promise<{ status: number; json: any } | { error: string; code: string }>;
  proxyPid(socketPath: string): Promise<number | null>;
  loginItemPresent(): boolean;
  /** The newest entries of the audit log. */
  readLog(): Promise<LogEntry[]>;
  /** Config, daemon and the address programs use; ends the process with an error when that is not possible. */
  bringUp(json: boolean): Promise<Record<string, any>>;
}

const home = os.homedir();
/** A path as a person reads it, with nothing in it that a terminal acts on. */
const short = (file: string): string => (file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file).replace(/[\p{Cc}\p{Cf}]/gu, '?');
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const socketPath = (): string => path.join(getConfigDir(), 'proxy.sock');

/** The text a coding agent is given for a key whose address is only in the code. */
function handOver(k: FoundKey): string {
  return codeRequest(k.target!.service, k.target!.name, k.target!.address, k.places[0]!.project ?? 'this project');
}

export function renderScan(r: ScanResult, chats: boolean): string[] {
  const out: string[] = [];
  const line = (k: FoundKey): string => {
    const p = k.places[0]!;
    return `  ${(p.name ?? k.label).padEnd(28)} ${k.label}${k.tail ? ` …${k.tail}` : ''}\n${' '.repeat(31)}${short(p.file)}${p.line ? `:${p.line}` : ''}`;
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

/** What `aquaman move` is told to move: `<file>` for all it can move there, `<file>:<NAME>` for one. */
export function moveItems(words: string[], cwd: string): { items: Array<{ file: string; name: string }>; problems: string[] } {
  const items: Array<{ file: string; name: string }> = [];
  const problems: string[] = [];
  for (const word of words.length ? words : ['.env']) {
    const named = /^(.*):([A-Za-z_][A-Za-z0-9_]*)$/.exec(word);
    const file = path.resolve(cwd, named ? named[1]! : word);
    let real = file;
    // The folder as the system names it, so one file is one file whichever way it was reached.
    try { real = path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch { /* reported by the daemon */ }
    if (named) { items.push({ file: real, name: named[2]! }); continue; }
    const found = scanForKeys({ roots: [path.dirname(real)] }).keys.filter((k) => k.target?.file === real && k.action === 'move');
    if (found.length === 0) problems.push(fs.existsSync(real) ? `${short(real)} has no key that can be moved. To see why: aquaman scan ${shellWord(short(path.dirname(real)))}` : `There is no file ${short(real)}`);
    for (const k of found) items.push({ file: real, name: k.target!.name });
  }
  return { items, problems };
}

/** Whether the file still holds a local token under the name; the file is read, nothing of it is kept. */
function stateOf(file: string, name: string): 'ok' | 'changed' | 'gone' {
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch { return 'gone'; }
  const found = assignment(text, name);
  return found.ok && LOCAL_TOKEN.test(found.line.value) ? 'ok' : 'changed';
}

interface Use { at: string; caller: string; service: string; method: string; path: string; status: number }

/** Finished requests in the log, newest first. */
export function usesIn(entries: LogEntry[]): Use[] {
  const out: Use[] = [];
  for (const e of entries) {
    const d = e.data as { phase?: string; method?: string; caller?: string; service?: string; path?: string; status?: number };
    if (e.type !== 'credential_access' || d.method === undefined || d.phase === 'intent' || d.service === 'aquaman-proxy') continue;
    out.push({ at: new Date(e.timestamp).toISOString(), caller: d.caller ?? '', service: d.service ?? '', method: d.method, path: d.path ?? '', status: d.status ?? 0 });
  }
  return out.reverse();
}

/** The agent hosts whose keys were moved. Names only, and only to show them: nothing is decided on this file. */
interface AgentKey { host: HostName; profile?: string; service: string; name: string }
const agentsFile = (): string => path.join(getConfigDir(), 'agents.json');
function agentKeys(): AgentKey[] {
  try {
    const all = JSON.parse(fs.readFileSync(agentsFile(), 'utf-8'));
    return Array.isArray(all) ? all.filter((a) => isHostName(a?.host) && typeof a.service === 'string' && typeof a.name === 'string') : [];
  } catch { return []; }
}
function noteAgentKeys(added: AgentKey[]): void {
  const id = (a: AgentKey): string => `${a.host} ${a.profile ?? ''} ${a.name}`;
  const kept = agentKeys().filter((a) => !added.some((b) => id(a) === id(b)));
  try { fs.writeFileSync(agentsFile(), JSON.stringify([...kept, ...added], null, 2), { mode: 0o600 }); } catch { /* the list is shorter, nothing else */ }
}

export function registerKeyCommands(program: Command, helpers: KeyCliHelpers): void {
  const fail = (json: boolean, result: Record<string, unknown>, code = 1): never => {
    if (json) console.log(JSON.stringify({ ...result, status: result['status'] ?? 'error' }, null, 2));
    else {
      console.error(String(result['error'] ?? result['reason'] ?? result['status']));
      if (result['fix']) console.error(`Fix: ${result['fix']}`);
    }
    process.exit(code);
  };
  const seconds = (raw: string, json: boolean): number => {
    if (!/^\d+$/.test(raw)) fail(json, { error: `Invalid --timeout: ${raw}`, fix: `Give a whole number of seconds between ${PROMPT_TIMEOUT_MIN_SECONDS} and ${PROMPT_TIMEOUT_MAX_SECONDS}` });
    return clampPromptTimeout(Number(raw));
  };
  /** Asks the daemon; ends the process when there is none or it does not take the question. */
  const post = async (body: Record<string, unknown>, json: boolean, waits = 0): Promise<any> => {
    const r = await helpers.proxyPost(socketPath(), KEYS_PATH, waits ? { ...body, timeout_seconds: waits } : body, (waits + 60) * 1000);
    if ('error' in r) return fail(json, { error: r.error, code: r.code, fix: 'aquaman start' }, 4);
    if (r.json?.status === undefined && r.status !== 200) return fail(json, { ...r.json }, 4);
    return r.json;
  };
  /** Prints what became of a question to the person, and ends with the code every such command uses. */
  const outcome = (r: any, json: boolean, words: (one: any) => string): never => {
    if (json) console.log(JSON.stringify(r, null, 2));
    else {
      for (const one of r.results ?? []) {
        if (one.status === 'failed') { console.error(`  ✗ ${one.name}: ${one.error}`); if (one.fix) console.error(`    → ${one.fix}`); }
        else console.log(`  ✓ ${words(one)}`);
      }
      if (!r.results) (r.error || r.status === 'declined' || r.status === 'pending' ? console.error : console.log)(r.error ?? (r.reason ? `${r.status}: ${r.reason}` : words(r)));
      if (r.fix) console.error(`Fix: ${r.fix}`);
    }
    process.exit(({ declined: 2, pending: 3, failed: 1, partly: 1 } as Record<string, number>)[r.status] ?? (r.error ? 1 : 0));
  };
  /** An agent host: its keys to the vault first, then its settings through its own program, then its plugin. */
  const moveHost = async (host: HostName, profile: string | undefined, waits: number, json: boolean): Promise<void> => {
    const called = host === 'hermes' ? 'Hermes' : 'OpenClaw';
    const ready = await hostReady(host, profile);
    if (!ready.ok) fail(json, { ...ready, status: 'failed', code: 'host_not_ready' });
    if (!json) console.log(`Reading ${called}'s settings. If they hold a key that can be moved, a window asks you to confirm.`);
    const taken = await post({ action: 'take', host, file: await hostFile(host, profile), ...(profile ? { profile } : {}) }, json, waits);
    const stored: any[] = (taken.results ?? []).filter((r: any) => r.status === 'stored');
    if (taken.status === 'nothing') {
      if (json) console.log(JSON.stringify({ status: 'nothing', host }, null, 2)); else console.log(`${called} holds no key that can be moved.`);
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
      const result = await helpers.bringUp(json);
      if (json) console.log(JSON.stringify(result, null, 2));
      else if (!helpers.loginItemPresent()) console.log('  • It stops when you log out. To start it at every login: aquaman service install');
      process.exit(0);
    });

  program
    .command('scan')
    .description('Find API keys in plain text on this machine. Reads only, needs no daemon, sends nothing anywhere, prints no key')
    .argument('[folders...]', 'Look only in these folders (default: your home folder, shell files and agent settings)')
    .option('--chats', 'Also look in Claude Code and Codex chats for keys you typed there')
    .option('--json', 'Print one JSON object and nothing else')
    .action((folders: string[], opts: { chats?: boolean; json?: boolean }) => {
      for (const f of folders) if (!fs.existsSync(f)) fail(Boolean(opts.json), { error: `There is no folder ${f}` });
      const roots = folders.map((f) => fs.realpathSync(f));
      const result = scanForKeys({ chats: Boolean(opts.chats), ...(roots.length ? { roots } : {}) });
      if (opts.json) console.log(JSON.stringify({ ...result, keys: result.keys.map((k) => (k.action === 'code' ? { ...k, request: handOver(k) } : k)) }, null, 2));
      else for (const line of renderScan(result, Boolean(opts.chats))) console.log(line);
    });

  program
    .command('move')
    .description('Move keys from a .env file, Hermes or OpenClaw into your vault. What uses them keeps working. A person approves it in a dialog')
    .argument('[what...]', 'A .env file for every key that can be moved, or <file>:<NAME> for one (default: .env here); or hermes, or openclaw')
    .option('--profile <name>', 'With hermes or openclaw: the profile whose keys to move')
    .option('--timeout <seconds>', `How long the dialog waits for an answer (${PROMPT_TIMEOUT_MIN_SECONDS}-${PROMPT_TIMEOUT_MAX_SECONDS})`, String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else')
    .addHelpText('after', CODES)
    .action(async (what: string[], opts: { json?: boolean; timeout: string; profile?: string }) => {
      const json = Boolean(opts.json);
      const waits = seconds(opts.timeout, json);
      if (what.length === 1 && isHostName(what[0])) return moveHost(what[0], opts.profile, waits, json);
      if (opts.profile !== undefined) fail(json, { error: '--profile goes with hermes or openclaw: aquaman move hermes --profile <name>' });
      const { items, problems } = moveItems(what, process.cwd());
      if (items.length === 0) fail(json, { error: problems.join('\n') });
      if (items.length > KEYS_PER_DIALOG) fail(json, { error: `${items.length} keys at once are more than one question can show`, fix: `Name at most ${KEYS_PER_DIALOG}: aquaman move <file>:<NAME> ...` });
      if (!json) for (const p of problems) console.error(p);
      if (!json) console.log('A window is asking you to confirm.');
      outcome(await post({ action: 'move', items }, json, waits), json, (one) => `${one.name} is in your vault. ${short(one.file)} holds a local token now`);
    });

  const keys = program
    .command('keys')
    .description('The keys aquaman holds for your projects, and what used them')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (opts: { json?: boolean }) => {
      const json = Boolean(opts.json);
      const pid = await helpers.proxyPid(socketPath());
      const daemon = { running: pid !== null, ...(pid === null ? {} : { pid }), starts_at_login: helpers.loginItemPresent() };
      const listed = pid === null ? null : await helpers.proxyPost(socketPath(), KEYS_PATH, { action: 'list' }, 60_000);
      const answer: any = listed && !('error' in listed) ? listed.json : null;
      let uses: Use[] = [];
      try { uses = usesIn(await helpers.readLog()); } catch { /* no log yet */ }
      const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
      const list = ((answer?.keys ?? []) as any[]).map((k) => {
        const mine = uses.filter((u) => u.caller === `project:${k.project}` && u.service === k.service);
        return { ...k, state: stateOf(k.file, k.name), ...(mine[0] ? { last_used: mine[0].at } : {}), uses_today: mine.filter((u) => new Date(u.at) >= midnight).length };
      });
      // Agent hosts share one local token, so a use is known by its service and not by the host.
      const agents = agentKeys().map((a) => {
        const mine = uses.filter((u) => u.caller === 'loopback' && u.service === a.service);
        return { ...a, ...(mine[0] ? { last_used: mine[0].at } : {}), uses_today: mine.filter((u) => new Date(u.at) >= midnight).length };
      });
      const problem = pid === null ? { error: 'aquaman is not running, so apps whose keys were moved cannot reach their services', fix: 'aquaman start' }
        : listed && 'error' in listed ? (listed.code === 'bad_response' ? { error: 'An older version of aquaman is still running', fix: 'aquaman start' } : { error: listed.error })
        : answer?.keys === undefined ? { error: answer?.error ?? 'The daemon did not answer', code: answer?.code, fix: answer?.fix }
        : answer.origin === null ? { error: 'The address apps send their requests to is not switched on', fix: 'aquaman start' } : null;
      if (json) {
        console.log(JSON.stringify({ v: 1, version: helpers.version, daemon, backend: loadConfig().credentials.backend, ...(problem ?? {}), origin: answer?.origin ?? null, dialogs: answer?.dialogs ?? false, keys: list, agents, recent: uses.slice(0, 20) }, null, 2));
        process.exit(0);
      }
      if (problem) { console.error(problem.error); if (problem.fix) console.error(`Fix: ${problem.fix}`); if (list.length === 0) process.exit(1); }
      if (list.length + agents.length === 0) console.log('No keys were moved yet. To find some: aquaman scan');
      for (const k of list) {
        console.log(`${k.id}  ${k.name.padEnd(24)} ${k.project}  ${k.last_used ? `last used ${k.last_used.slice(0, 16).replace('T', ' ')}` : 'no use recorded'}`);
        if (k.state !== 'ok') console.log(`          ${k.state === 'gone' ? `The file is gone: ${short(k.file)}` : `The file was changed: ${short(k.file)}`}. To end its token: aquaman keys revoke ${k.id}`);
      }
      for (const a of agents) console.log(`${'agent'.padEnd(8)}  ${a.name.padEnd(24)} ${a.host}${a.profile ? ` (${a.profile})` : ''}  ${a.last_used ? `last used ${a.last_used.slice(0, 16).replace('T', ' ')}` : 'no use recorded'}`);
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
    .description('End a project\'s local token at once. The key stays in your vault')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (id: string, opts: { json?: boolean }) => {
      const json = wantsJson(opts);
      outcome(await post({ action: 'revoke', id }, json), json, (r) => `${r.project} can no longer use ${r.service} through aquaman`);
    });
}
