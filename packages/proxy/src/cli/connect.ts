/**
 * `aquaman agents connect`: everything between an agent that knows nothing of
 * aquaman and one that uses the keys in the vault. It says what will change
 * first (`--preview`), and each change is made by the program it belongs to:
 * OpenClaw and Hermes install the plugin and store their settings themselves,
 * `aquaman-coder` writes the hooks. A key an agent has of its own is not
 * touched; moving one is `aquaman move`.
 */

import { printJson } from './json.js';
import type { Command } from 'commander';
import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { loadConfig, isAquamanPlaceholder } from '../core/index.js';
import { AGENT_TITLE, isAgentHost, type AgentHost } from '../core/credentials/agent-access.js';
import { findOnPath, helperEnv } from '../core/credentials/vault-cli.js';
import { createHermesIntegration } from '../hermes/integration.js';
import { openclawPaths } from '../openclaw/config-file.js';
import { openclawVersion, pluginInstallNeedsCapabilityConsent } from '../openclaw/integration.js';
import { isAquamanRef } from '../openclaw/secretref.js';
import { isOurAddress, isVendorAddress, openclawRoutable } from '../move/openclaw-routes.js';
import { hostReady, pluginInstall, pluginPresent, wireHost } from './hosts.js';
import { stored, type KeyCliHelpers } from './keys.js';
import { CODING, codingProgram, isCoding, pluginOff, valueOf, wroteForCoding, type CodingAgent } from './agent-files.js';

type AgentName = AgentHost | CodingAgent;
const titleOf = (agent: AgentName): string => (isAgentHost(agent) ? AGENT_TITLE[agent] : CODING[agent].title);
const SERVICES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', telegram: 'Telegram' };
const and = (names: string[]): string => names.map((n) => SERVICES[n] ?? n).join(' and ');

/** What OpenClaw's consent is for, in a person's words: what its own question lists, and what the plugin's manifest declares. */
export const PLUGIN_MAY = [
  'start together with OpenClaw, and start aquaman if it is not running',
  'add one tool, aquaman_status, which says whether aquaman works',
  'answer when OpenClaw needs a key, with a local token and never with the key',
  'add text to what your agent is told, which aquaman does not do. It may not read your conversations',
];

export interface ConnectPlan {
  agent: AgentName;
  /** What will change, a sentence each. */
  changes: string[];
  /** What stays as it is although a person might expect otherwise. */
  left: string[];
  /** Set where the agent asks a person to agree to what the plugin may do. */
  plugin_may?: string[];
  /** What the person does afterwards. */
  after: string[];
}
interface Work extends ConnectPlan { services: string[]; install: string[] | null }
type Refused = { error: string; code?: string; fix?: string };

/** The services an agent host can be given: the vault has the key, and the host has neither a key nor an address of its own. */
async function serviceable(host: AgentHost, held: Set<string>): Promise<{ services: string[]; own: string[] }> {
  const served = loadConfig().credentials.proxiedServices;
  const has = (s: string): boolean => held.has(s) && served.includes(s);
  const services: string[] = [], own: string[] = [];
  const put = (s: string, free: boolean): void => { (free ? services : own).push(s); };
  if (host === 'openclaw') {
    const config = JSON.parse(fs.readFileSync(openclawPaths().configPath, 'utf-8'));
    const free = (value: unknown): boolean => value === undefined || value === 'aquaman-proxy-managed' || isAquamanRef(value);
    for (const s of ['anthropic', 'openai'].filter(has)) put(s, openclawRoutable(config, s) && free(config.models?.providers?.[s]?.apiKey));
    if (config.channels?.telegram && has('telegram')) put('telegram', openclawRoutable(config, 'telegram') && (free(config.channels.telegram.botToken) || isAquamanPlaceholder(config.channels.telegram.botToken)));
    return { services, own };
  }
  const mine = ['anthropic', 'openai'].filter(has);
  const names = mine.flatMap((s) => [`${s.toUpperCase()}_API_KEY`, `${s.toUpperCase()}_BASE_URL`]);
  const have = await createHermesIntegration({ port: 0, token: '', services: [], config: loadConfig().hermes }).storedSettings(names);
  for (const s of mine) {
    const key = have[`${s.toUpperCase()}_API_KEY`]!, address = have[`${s.toUpperCase()}_BASE_URL`]!;
    // What Hermes did not answer about counts as its own.
    put(s, (key.state === 'unset' || (key.state === 'set' && (key.value === '' || isAquamanPlaceholder(key.value))))
      && (address.state === 'unset' || (address.state === 'set' && (address.value === '' || isOurAddress(address.value, valueOf(key)) || isVendorAddress(s, address.value)))));
  }
  return { services, own };
}

async function planHost(host: AgentHost, helpers: KeyCliHelpers): Promise<Work | Refused> {
  const title = titleOf(host);
  const ready = await hostReady(host, undefined, true);
  if (!ready.ok) return { error: ready.error, code: 'host_not_ready', ...(ready.fix ? { fix: ready.fix } : {}) };
  const vault = await stored(helpers);
  if ('error' in vault) return vault;
  const held = new Set(vault.stored.filter((c) => c.shared).map((c) => c.service));
  const { services, own } = await serviceable(host, held);
  if (services.length === 0) {
    return own.length > 0
      ? { error: `${title} has a key or an address of its own for ${and(own)}, and that is left alone`, code: 'host_has_own', fix: `Run: aquaman move ${host}` }
      : { error: `Your vault holds no key that ${title} can use yet. Store one for Anthropic or OpenAI first`, code: 'no_key', fix: 'Run: aquaman credentials add anthropic api_key' };
  }
  const there = pluginPresent(host);
  const version = host === 'openclaw' ? openclawVersion() : null;
  const off = host === 'openclaw' && pluginOff(JSON.parse(fs.readFileSync(openclawPaths().configPath, 'utf-8')));
  return {
    agent: host, services, install: there ? null : pluginInstall(host),
    changes: [
      ...(there ? [] : [`${title} installs aquaman's plugin from ${title}'s own catalog`]),
      ...(there && off ? ['aquaman\'s plugin, which is switched off in OpenClaw\'s settings, is switched on again'] : []),
      `${title}'s requests to ${and(services)} go through aquaman, which adds the key from your vault`,
      `${title} stores a local token that works only on this machine. It does not get the key`,
    ],
    left: own.length ? [`${title} goes on using its own ${and(own)} key or address`] : [],
    ...(!there && host === 'openclaw' && pluginInstallNeedsCapabilityConsent(version) ? { plugin_may: PLUGIN_MAY } : {}),
    after: [host === 'openclaw' ? 'Restart the OpenClaw gateway so that it reads its new settings' : 'Restart Hermes so that it reads its new settings'],
  };
}

/** What a person says to an agent to begin. The skill tells it the rest. */
const SAY = 'Set this project up with aquaman';

/** Those whose sandbox has no setting that opens one socket. */
const boxed = (agent: CodingAgent): boolean => agent === 'grok-build' || agent === 'antigravity' || agent === 'copilot';

function planCoding(agent: CodingAgent): Work | Refused {
  const title = titleOf(agent);
  if (!codingProgram(agent)) return { error: `${title} was not found on this machine`, code: 'agent_missing' };
  if (!findOnPath('aquaman-coder')) return { error: 'aquaman-coder is not installed', code: 'coder_missing', fix: 'Run: npm install -g aquaman-coder' };
  return {
    agent, services: [], install: null,
    changes: [
      `${title} gets a hook in its settings that runs aquaman before and after each tool call`,
      'It gets a skill, a page of instructions that tells it how to ask you for a key',
      'In a project that names keys, its commands get those keys, one command at a time',
      agent === 'grok-build' ? 'A key that a project gave a command is blacked out in what the command prints' : 'Keys that appear in what its commands print are blacked out before it reads them',
      ...(agent === 'claude-code' && process.platform === 'darwin' ? ['Its sandbox, if you use it, is allowed to reach aquaman'] : []),
    ],
    left: [
      ...(agent === 'claude-code' && process.platform !== 'darwin' ? ['Its sandbox stays closed to aquaman. If you use it, allow Unix sockets in Claude Code\'s settings: sandbox.network.allowAllUnixSockets'] : []),
      'No project gets a key by this. A project names the keys it needs, and aquaman asks you before a key is handed out for the first time',
      ...(boxed(agent) ? [`Its sandbox stays closed to aquaman. A command that runs in it gets no key and says so; ${title} can then run it outside, and asks you first`] : []),
    ],
    after: [
      agent === 'codex' ? 'Start Codex and choose to trust the aquaman hooks. Until then it does not run them' : `Start ${title} again if it is running`,
      ...(agent === 'codex' ? ['Allow network in Codex\'s sandbox if you use it, or its commands cannot reach aquaman. What to add to its config.toml: https://aquaman.sh/docs/codex/'] : []),
      `Tell ${title} in a project's folder: ${SAY}`,
    ],
  };
}

/** Runs a program with a listed environment. With a terminal of its own the person answers what it asks. */
function run(program: string, args: string[], env: NodeJS.ProcessEnv, terminal = false): Promise<{ ok: boolean; said: string }> {
  if (terminal) return new Promise((done) => { spawn(program, args, { env, stdio: 'inherit' }).on('error', () => done({ ok: false, said: '' })).on('close', (code) => done({ ok: code === 0, said: '' })); });
  return new Promise((done) => {
    execFile(program, args, { env, timeout: 300_000, encoding: 'utf-8' }, (err, out, bad) => {
      const last = `${out}\n${bad}`.replace(/\p{Cc}\[[0-9;]*m/gu, '').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
      done({ ok: !err, said: last.slice(0, 300) });
    }).stdin?.end();
  });
}

async function connectHost(work: Work, host: AgentHost, accepts: boolean, terminal: boolean): Promise<Refused | { note: string }> {
  const title = titleOf(host);
  const notes: string[] = [];
  if (work.install) {
    const program = (host === 'hermes' && loadConfig().hermes?.binaryPath) || work.install[0]!;
    const asks = work.plugin_may !== undefined && !accepts;
    if (asks && !terminal) return { error: `${title} asks you to agree to what aquaman's plugin may do`, code: 'consent_needed', fix: `Run: ${work.install.join(' ')}` };
    const r = await run(program, [...work.install.slice(1), ...(work.plugin_may && accepts ? ['--accept-capabilities'] : [])], helperEnv(process.env, host), asks);
    const there = r.ok && pluginPresent(host);
    // OpenClaw gets its token through the plugin. Hermes works without; there it only shows aquaman's state.
    if (!there && host === 'openclaw') return { error: `OpenClaw did not install aquaman's plugin, so nothing else was changed${r.said ? `: ${r.said}` : ''}`, code: 'plugin_not_installed', fix: `Run: ${work.install.join(' ')}` };
    if (!there) notes.push(`Its plugin was not installed. Hermes works without it; to add it: ${work.install.join(' ')}`);
  }
  const wired = await wireHost(host, work.services, undefined, false);
  if (!wired.ok) return { error: wired.error, code: 'host_not_changed', ...(wired.fix ? { fix: wired.fix } : {}) };
  return { note: [...work.after, ...notes].join('. ') };
}

const failing = (json: boolean) => (r: Refused): never => {
  if (json) printJson({ status: 'failed', ...r });
  else { console.error(r.error); if (r.fix) console.error(`Fix: ${r.fix.replace(/^Run: /, '')}`); }
  process.exit(r.code === 'not_running' ? 4 : 1);
};

export function registerConnect(agents: Command, helpers: KeyCliHelpers): void {
  agents.command('connect <name>')
    .description('Connect an agent (openclaw, hermes, claude-code, codex, grok-build, antigravity, copilot) to the keys in your vault. Safe to repeat')
    .option('--preview', 'Say what will change, and change nothing')
    .option('--accept-capabilities', 'openclaw: you agree to what aquaman\'s plugin may do, as --preview lists it')
    .option('--json', 'Print one JSON object and nothing else')
    .addHelpText('after', '\nExit codes: 0 done, 1 not possible, 4 the daemon is not running (with --preview; without it, it is started).')
    .action(async (name: string, opts: { preview?: boolean; acceptCapabilities?: boolean; json?: boolean }) => {
      const json = Boolean(opts.json ?? agents.opts()['json']);
      const fail = failing(json);
      if (!isAgentHost(name) && !isCoding(name)) return fail({ error: 'Give an agent: openclaw, hermes, claude-code, codex, grok-build, antigravity or copilot', code: 'agent_invalid' });
      const agent: AgentName = name;
      // A hook without a running aquaman refuses commands, so it runs before anything is changed.
      if (!opts.preview) await helpers.bringUp(json, isAgentHost(agent));
      const work = isAgentHost(agent) ? await planHost(agent, helpers) : planCoding(agent);
      if ('error' in work) return fail(work);
      const { services: _s, install: _i, ...plan } = work;
      if (opts.preview) {
        if (json) printJson({ status: 'preview', ...plan });
        else {
          for (const c of plan.changes) console.log(`  • ${c}`);
          if (plan.plugin_may) { console.log('\nThe plugin may:'); for (const m of plan.plugin_may) console.log(`  • ${m}`); }
          for (const l of plan.left) console.log(`\n${l}.`);
          for (const t of plan.after) console.log(`Afterwards: ${t}.`);
          console.log('\nNothing was changed yet.');
        }
        process.exit(0);
      }
      let r: Refused | { note: string };
      if (isAgentHost(agent)) r = await connectHost(work, agent, Boolean(opts.acceptCapabilities), !json && Boolean(process.stdin.isTTY));
      else {
        const done = await run(findOnPath('aquaman-coder')!, ['setup', agent], helperEnv());
        const hooked = wroteForCoding(agent).some((w) => w.lines.some((l) => l.includes('hook')));
        r = done.ok && !hooked ? { error: `aquaman-coder ran, and ${titleOf(agent)}'s settings hold no hook of aquaman's`, code: 'hook_not_installed', fix: `Run: aquaman coder setup ${agent}` } : done.ok ? { note: `${work.after.join('. ')}. To undo it: aquaman agents disconnect ${agent}` } : { error: `The hook was not installed: ${done.said || 'aquaman-coder did not start'}`, code: 'hook_not_installed', fix: `Run: aquaman coder setup ${agent}` };
      }
      if ('error' in r) return fail(r);
      if (json) printJson({ status: 'connected', agent, note: r.note });
      else console.log(`${titleOf(agent)} is connected. ${r.note}.`);
      process.exit(0);
    });

  agents.command('disconnect <name>')
    .description('Take aquaman\'s hook out of a coding agent\'s settings again (claude-code, codex, grok-build, antigravity, copilot). Nothing else in them changes')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (name: string, opts: { json?: boolean }) => {
      const json = Boolean(opts.json ?? agents.opts()['json']);
      const fail = failing(json);
      if (isAgentHost(name)) return fail({ error: `${titleOf(name)} gets its keys through a token of its own, and that is what ends its access`, code: 'has_switch', fix: `Run: aquaman agents off ${name}` });
      if (!isCoding(name)) return fail({ error: 'Give an agent: claude-code, codex, grok-build, antigravity or copilot', code: 'agent_invalid' });
      const coder = findOnPath('aquaman-coder');
      if (!coder) return fail({ error: 'aquaman-coder is not installed', code: 'coder_missing', fix: 'Run: npm install -g aquaman-coder' });
      const done = await run(coder, ['setup', name, '--uninstall'], helperEnv());
      if (!done.ok) return fail({ error: `The hook was not removed: ${done.said || 'aquaman-coder did not start'}`, code: 'hook_not_removed', fix: `Run: aquaman coder setup ${name} --uninstall` });
      const note = `Start ${titleOf(name)} again if it is running. Your keys stay in your vault`;
      if (json) printJson({ status: 'disconnected', agent: name, note });
      else console.log(`${titleOf(name)} is no longer connected. ${note}.`);
      process.exit(0);
    });
}
