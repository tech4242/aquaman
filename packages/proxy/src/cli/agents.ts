/**
 * `aquaman agents`: the agents aquaman works with, which of them are on this
 * machine, how each gets keys, and cutting one off. Reading the list opens no key in the vault, so it can be
 * asked for at any time.
 */

import { aqua, grey, orange, pink } from './look.js';
import { printJson } from './json.js';
import type { Command } from 'commander';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { getConfigDir, loadConfig } from '../core/index.js';
import { AGENT_TITLE, isAgentHost, type AgentHost } from '../core/credentials/agent-access.js';
import { findOnPath, helperEnv } from '../core/credentials/vault-cli.js';
import { displayText } from '../credential-prompt.js';
import { KEYS_PATH } from '../caller.js';
import { defaultProjectsPath } from '../broker-scope.js';
import { createHermesIntegration } from '../hermes/integration.js';
import { openclawPaths } from '../openclaw/config-file.js';
import { openclawTooOld, OPENCLAW_MIN } from '../openclaw/integration.js';
import { backupsWithKeys } from '../move/hosts.js';
import { isOurAddress } from '../move/openclaw-routes.js';
import { registerConnect } from './connect.js';
import { ownToken, pluginInstall } from './hosts.js';
import { CODING, codingProgram, HERMES_SETTINGS, pluginOff, valueOf, wroteForCoding, wroteForHermes, wroteForOpenClaw, type CodingAgent, type Wrote } from './agent-files.js';
import { vaultLines } from './vaults.js';
import { agentKeys, noAnswer, type KeyCliHelpers } from './keys.js';

/** What a program says to `--version`: the version it names, if any, and whether it ran at all. */
function versionOf(program: string, env: NodeJS.ProcessEnv): Promise<{ version: string | null; starts: boolean; said: string }> {
  return new Promise((done) => {
    execFile(program, ['--version'], { timeout: 20_000, env }, (err, out) => done({ version: String(out).match(/\d+\.\d+(?:[\w.-]*\w)?/)?.[0] ?? null, starts: err === null, said: String(out) }));
  });
}

/** Names in other programs' settings are shown only when they are plain names. */
const PLAIN = /^[\w.@/ -]{1,100}$/;

const text = (file: string): string => { try { return fs.readFileSync(file, 'utf-8'); } catch { return ''; } };

/** The services whose requests OpenClaw sends to the proxy, as its settings have it. */
export function openclawRoutes(config: any): string[] {
  return [
    ...Object.entries<any>(config?.models?.providers ?? {}).filter(([name, p]) => PLAIN.test(name) && isOurAddress(p?.baseUrl, p?.apiKey)).map(([name]) => name),
    ...(isOurAddress(config?.channels?.telegram?.apiRoot, config?.channels?.telegram?.botToken) ? ['telegram'] : []),
  ];
}

/** A variable the commands of a project get. `needs_approval` says
 * nothing about the vault, `missing` is an approved key that is not in it, and none is given where asking could make the vault prompt. */
interface Binding { project: string; name: string; service: string; key: string; routed: boolean; state?: 'ready' | 'needs_approval' | 'missing' }

interface Agent {
  name: 'openclaw' | 'hermes' | CodingAgent;
  title: string;
  /** Every agent aquaman supports is listed, with how its program is on this machine. */
  program: 'ready' | 'does_not_start' | 'missing';
  version: string | null;
  /** Null when the agent did not say. */
  connected: boolean | null;
  /** Whether it may use keys; absent where there is no token to end, or nobody to ask. */
  access?: 'on' | 'off';
  /** Services whose requests go through aquaman. */
  routes?: string[];
  /** Variables its commands get, by project. */
  projects?: Binding[];
  /** Copies of its settings it keeps that still hold a key which can be moved. Named, never touched. */
  backups?: string[];
  /** What aquaman wrote into its settings, file by file. */
  wrote?: Wrote[];
  problem?: { text: string; fix?: string };
}

const missing = (name: Agent['name'], title: string): Agent => ({ name, title, program: 'missing', version: null, connected: false });
/** An agent whose program is there and ends with an error, or not at all, when it is asked for its version. */
const broken = (name: Agent['name'], title: string, command: string, wrote: Wrote[] = []): Agent => ({
  name, title, program: 'does_not_start', version: null, connected: null, wrote,
  problem: { text: `${title} is installed and does not start. This command shows why:`, fix: `${command} --version` },
});

async function openclaw(): Promise<Agent> {
  const program = findOnPath('openclaw');
  if (!program) return missing('openclaw', 'OpenClaw');
  const { version, starts } = await versionOf(program, helperEnv(process.env, 'openclaw'));
  if (!starts) return broken('openclaw', 'OpenClaw', 'openclaw');
  const at = openclawPaths();
  const file = text(at.configPath);
  let config: unknown = {};
  let problem: Agent['problem'];
  if (file) try { config = JSON.parse(file); } catch { problem = { text: 'Its settings hold comments or are not complete, so aquaman cannot read them', fix: 'openclaw doctor --fix' }; }
  const routes = openclawRoutes(config);
  if (openclawTooOld(version)) problem = { text: `OpenClaw ${version} is too old to work with aquaman. It needs ${OPENCLAW_MIN} or later` };
  else if (!problem && routes.length > 0 && !fs.existsSync(path.join(at.stateDir, 'extensions', 'aquaman-plugin'))) {
    problem = { text: 'aquaman\'s plugin is missing, so OpenClaw cannot reach your keys', fix: pluginInstall('openclaw').join(' ') };
  } else if (!problem && routes.length > 0 && pluginOff(config)) {
    problem = { text: 'aquaman\'s plugin is switched off in OpenClaw\'s settings, so OpenClaw cannot reach your keys', fix: 'openclaw plugins enable aquaman-plugin' };
  }
  const backups = backupsWithKeys(at.configPath);
  return { name: 'openclaw', title: 'OpenClaw', program: 'ready', version, ...(backups.length ? { backups } : {}), connected: problem && routes.length === 0 ? null : routes.length > 0, routes, wrote: wroteForOpenClaw(at.configPath, config), ...(problem ? { problem } : {}) };
}

async function hermes(): Promise<Agent> {
  const config = loadConfig();
  const program = config.hermes?.binaryPath || findOnPath('hermes');
  if (!program) return missing('hermes', 'Hermes');
  const integration = createHermesIntegration({ port: 0, token: '', services: [], config: config.hermes });
  const names = { ANTHROPIC_BASE_URL: 'anthropic', OPENAI_BASE_URL: 'openai' } as const;
  const info = await integration.detect();
  if (!info.installed) return broken('hermes', 'Hermes', 'hermes');
  const [stored, file] = await Promise.all([integration.storedSettings([...HERMES_SETTINGS]), integration.resolveEnvPath()]);
  const answers = Object.entries(names).map(([name, service]) => ({ service, have: stored[name]! }));
  const routes = answers.filter(({ service, have }) => have.state === 'set' && isOurAddress(have.value, valueOf(stored[`${service.toUpperCase()}_API_KEY`]))).map((a) => a.service);
  return { name: 'hermes', title: 'Hermes', program: 'ready', version: info.version ?? null, connected: answers.some((a) => a.have.state === 'unknown') ? null : routes.length > 0, routes, wrote: wroteForHermes(file, stored) };
}

/** What coding agents' commands get, as projects.yaml has it. */
export function bindings(): Binding[] {
  let parsed: any;
  try { parsed = parseYaml(text(defaultProjectsPath())); } catch { return []; }
  return Object.entries<any>(parsed?.projects ?? {}).flatMap(([project, p]) => Object.entries<any>(p?.env ?? {}).flatMap(([name, ref]) => {
    const m = /^aquaman:\/\/([^/]+)\/(.+)$/.exec(String(ref));
    return m && [name, m[1]!, m[2]!].every((n) => PLAIN.test(n)) ? [{ project: displayText(project, 60), name, service: m[1]!, key: m[2]!, routed: Boolean(p.routes?.[name]) }] : [];
  }));
}

/** What `aquaman-coder` says of the agents it looks after. It owns those facts; nothing is worked out a second time here. */
type CoderSays = Record<string, { connected: boolean | null; problem?: Agent['problem'] }> | { missing: true } | { old: true };
async function askCoder(): Promise<CoderSays> {
  const coder = findOnPath('aquaman-coder');
  if (!coder) return { missing: true };
  const out = await new Promise<string>((done) => { execFile(coder, ['status', '--json'], { timeout: 20_000, env: helperEnv() }, (_err, said) => done(String(said))); });
  try {
    const { agents } = JSON.parse(out);
    if (Array.isArray(agents)) return Object.fromEntries(agents.map((a) => [a.name, { connected: a.connected, ...(a.problem ? { problem: a.problem } : {}) }]));
  } catch { /* an older one, or one that cannot start */ }
  return { old: true };
}

/** Whether each key would be handed out right now. Asked of the daemon; on a vault that can prompt nobody is asked. */
async function withStates(list: Binding[], helpers: KeyCliHelpers): Promise<Binding[]> {
  if (list.length === 0 || vaultLines().some((v) => (v.main || v.added) && v.asks)) return list;
  const out: Binding[] = [];
  for (let i = 0; i < list.length; i += 64) {
    const some = list.slice(i, i + 64);
    const r = await helpers.proxyPost(path.join(getConfigDir(), 'proxy.sock'), '/broker/available', { refs: some.map(({ service, key, routed }) => ({ service, key, routed })) }, 10_000);
    if ('error' in r || r.status !== 200 || r.json?.locked || !Array.isArray(r.json?.available)) return list;
    some.forEach((b, n) => out.push({ ...b, state: r.json.available[n] === true ? 'ready' : r.json.unapproved?.includes(`aquaman://${b.service}/${b.key}`) ? 'needs_approval' : 'missing' }));
  }
  return out;
}

async function coding(name: CodingAgent, coder: Promise<CoderSays>, keys: Promise<Binding[]>): Promise<Agent> {
  const { title, command } = CODING[name];
  const found = codingProgram(name);
  if (!found) return missing(name, title);
  const wrote = wroteForCoding(name);
  const said = found.command === null ? null : await versionOf(found.command, helperEnv());
  if (said?.starts && CODING[name].says?.test(said.said) === false) return missing(name, title);
  if (said?.starts === false) return broken(name, title, command, wrote);
  const says = await coder;
  const own = (says as Record<string, { connected: boolean | null; problem?: Agent['problem'] }>)[name];
  // Without its program a hook that is there does nothing, and that is said.
  const connected = own ? own.connected : wrote.some((w) => w.lines.some((l) => l.includes('hook')));
  const problem = own ? own.problem : connected ? { text: `${title} has aquaman's hook, and the program it runs is ${'missing' in says ? 'not installed' : 'older than this aquaman'}`, fix: 'npm install -g aquaman-coder' } : undefined;
  return { name, title, program: 'ready', version: said?.version ?? null, connected, projects: connected ? await keys : [], wrote, ...(problem ? { problem } : {}) };
}

/**
 * After one agent was cut off, the token both hosts used to share opens
 * nothing. The other one gets its own here, so that it goes on; what a person
 * has to restart is said.
 */
async function separate(other: AgentHost): Promise<string | null> {
  const loopback = loadConfig().loopback;
  if (!loopback?.token) return null;
  const title = AGENT_TITLE[other];
  if (other === 'openclaw') {
    let config: unknown;
    try { config = JSON.parse(text(openclawPaths().configPath)); } catch { return null; }
    if (openclawRoutes(config).length === 0) return null;
    // The resolver in the installed plugin is what hands OpenClaw its token.
    const resolver = text(path.join(openclawPaths().stateDir, 'extensions', 'aquaman-plugin', 'dist', 'secrets-resolver.mjs'));
    if (!resolver.includes('openclawToken')) return `${title}'s aquaman plugin is older and has no token of its own, so ${title} is cut off too. Update the plugin: openclaw plugins update aquaman-plugin`;
    // It may hold the shared one since its last start all the same.
    if (loopback.openclawToken) return `If ${title} stops working, restart its gateway`;
    ownToken('openclaw');
    return `Restart the ${title} gateway: it has a token of its own from now on`;
  }
  const integration = createHermesIntegration({ port: 0, token: '', services: [], config: loadConfig().hermes });
  const profiles = [undefined, ...new Set(agentKeys().filter((a) => a.host === 'hermes' && a.profile).map((a) => a.profile))];
  let changed = false, wired = false;
  for (const profile of profiles) {
    const stored = await integration.storedSettings(['AQUAMAN_LOOPBACK_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'], profile);
    for (const [name, have] of Object.entries(stored)) {
      if (have.state !== 'set') continue;
      if (have.value === loopback.hermesToken) wired = true;
      if (have.value !== loopback.token) continue;
      if (!(await integration.setOne(name, ownToken('hermes').hermesToken!, profile))) return `${title} did not take a token of its own, so it is cut off too. Run: aquaman hermes setup`;
      changed = true;
    }
  }
  return changed ? `Restart ${title}: it has a token of its own from now on` : wired ? `If ${title} stops working, restart it` : null;
}

export function registerAgentCommands(program: Command, helpers: KeyCliHelpers): void {
  const socket = (): string => path.join(getConfigDir(), 'proxy.sock');
  const ask = async (body: Record<string, unknown>, waits = 60): Promise<Record<string, any>> => {
    const r = await helpers.proxyPost(socket(), KEYS_PATH, body, (waits + 60) * 1000);
    return 'error' in r ? noAnswer(r) : r.json;
  };

  const agents = program
    .command('agents')
    .description('The agents aquaman works with, how each gets your keys, and cutting one off')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (opts: { json?: boolean }) => {
      const coder = askCoder(), keys = withStates(bindings(), helpers);
      const [found, listed] = await Promise.all([Promise.all([openclaw(), hermes(), ...(Object.keys(CODING) as CodingAgent[]).map((name) => coding(name, coder, keys))]), ask({ action: 'list' })]);
      const off = listed['agents_off'];
      const list = found.map((a) => (isAgentHost(a.name) && a.program !== 'missing' && Array.isArray(off) ? { ...a, access: off.includes(a.name) ? 'off' as const : 'on' as const } : a));
      if (opts.json) { printJson({ agents: list }); process.exit(0); }
      for (const a of list) {
        const state = a.program === 'missing' ? 'not installed' : a.program === 'does_not_start' ? 'does not start' : a.access === 'off' ? 'cut off' : a.connected === null ? 'did not say' : a.connected ? 'connected' : 'not connected';
        const colour = state === 'connected' ? aqua : state === 'does not start' ? pink : state === 'not installed' ? grey : orange;
        console.log(`${a.title.padEnd(12)} ${grey((a.version ?? '').padEnd(12))} ${colour(state.padEnd(15))} ${a.routes?.join(', ') || (a.projects ?? []).map((p) => p.name).join(', ')}`);
        for (const w of a.wrote ?? []) { console.log(`  aquaman wrote into ${w.file}:`); for (const l of w.lines) console.log(`    ${l}`); }
        if (a.problem) { console.log(`  ✗ ${a.problem.text}`); if (a.problem.fix) console.log(`    → ${a.problem.fix}`); }
      }
      process.exit(0);
    });

  registerConnect(agents, helpers);
  const change = (on: boolean) => async (name: string, opts: { json?: boolean; timeout?: string }): Promise<void> => {
    const json = Boolean(opts.json ?? agents.opts()['json']);
    if (!isAgentHost(name)) {
      const error = `aquaman ends the access of openclaw and hermes. A coding agent's commands run as you; to end what they get: aquaman broker revoke <reference>`;
      if (json) printJson({ status: 'error', error }); else console.error(error);
      process.exit(1);
    }
    const waits = Math.min(600, Math.max(10, Number(opts.timeout) || 90));
    if (on && !json) console.log('If a window opens, answer it there.');
    const r = await ask({ action: on ? 'agent_on' : 'agent_off', agent: name, ...(on ? { timeout_seconds: waits } : {}) }, waits);
    // The cut comes first; what the other agent needs so that it goes on follows.
    const other = !on && r['status'] === 'off' ? await separate(name === 'hermes' ? 'openclaw' : 'hermes') : null;
    const note = [r['note'], other].filter(Boolean).join('. ');
    if (json) printJson({ ...r, status: r['status'] ?? 'error', ...(note ? { note } : {}) });
    else if (r['error'] || r['status'] === 'declined' || r['status'] === 'pending') {
      console.error(r['error'] ?? r['reason']);
      if (r['fix']) console.error(`Fix: ${String(r['fix']).replace(/^Run: /, '')}`);
    } else {
      console.log(on ? `${AGENT_TITLE[name]} can use your keys again. It may take a minute until it tries` : `${AGENT_TITLE[name]} can no longer use your keys. They are still in your vault. To turn it on again: aquaman agents on ${name}`);
      if (note) console.log(`${note}.`);
    }
    process.exit(({ declined: 2, pending: 3, on: 0, off: 0 } as Record<string, number>)[r['status']] ?? (r['fix'] === 'aquaman start' ? 4 : 1));
  };
  agents.command('off <name>').description('Cut OpenClaw or Hermes off from every key at once')
    .option('--json', 'Print one JSON object and nothing else').action(change(false));
  agents.command('on <name>').description('Give OpenClaw or Hermes access again. A person approves it in a dialog')
    .option('--timeout <seconds>', 'How long the dialog waits for an answer', '90')
    .option('--json', 'Print one JSON object and nothing else').action(change(true));
}
