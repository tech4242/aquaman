/**
 * `aquaman agents connect` and `aquaman vault`: the real commands against a
 * proxy of this test, with stand-ins for the agents. A preview changes
 * nothing, a key the agent has of its own is left alone, and each setting is
 * changed by the program it belongs to.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createServiceRegistry, createBrokerScope, type CredentialProxy } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { AgentAccess } from '../../packages/proxy/src/core/credentials/agent-access.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { CODING_AGENTS, HOSTS } from 'aquaman-coder';
import { CODING } from '../../packages/proxy/src/cli/agent-files.js';
import { PLUGIN_MAY } from '../../packages/proxy/src/cli/connect.js';
import { expectAppContract } from '../helpers/app-contract.js';
import { fakeOpenClawCalls, fakeOpenClawPatches, installFakeOpenClaw } from '../helpers/fake-openclaw.js';
import { fakeHermesCalls, installFakeHermes } from '../helpers/fake-hermes.js';

const CLI = path.resolve(__dirname, '../../packages/proxy/dist/cli/index.js');
const CODER = path.resolve(__dirname, '../../packages/coder/dist/cli/index.js');
const TOKEN = 'aqm_lb_' + 'ab'.repeat(24);
const VALUE = 'sk-' + 'ant-connect-e2e';
const OWN = 'sk-' + 'ant-the-persons-own';

describe('aquaman agents connect', () => {
  let home: string, bin: string, proxy: CredentialProxy, store: MemoryStore;

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-cn-')));
    bin = path.join(home, 'bin');
    for (const d of ['bin', '.hermes', '.openclaw', '.claude', '.codex', 'audit']) fs.mkdirSync(path.join(home, d));
    store = new MemoryStore();
    await store.set('anthropic', 'api_key', VALUE);
    const never = async (): Promise<never> => { throw new Error('nobody is asked here'); };
    proxy = createCredentialProxy({
      role: 'daemon', socketPath: path.join(home, 'proxy.sock'), store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: ['anthropic', 'openai'],
      projectTokens: new ProjectTokens(store), agentAccess: new AgentAccess(store),
      broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: '/nonexistent' }),
      credentialRequests: { declare() {}, prompter: { askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askProjectKey: never, askAgent: never } },
      loopback: { port: 0, token: TOKEN, host: '127.0.0.1' }, onRequest: () => {},
    });
    await proxy.start();
    fs.writeFileSync(path.join(home, 'config.yaml'), `credentials:\n  backend: encrypted-file\naudit:\n  enabled: true\n  logDir: ${home}/audit\nloopback:\n  enabled: true\n  port: ${proxy.getLoopbackAddress()!.split(':')[1]}\n  host: 127.0.0.1\n  token: ${TOKEN}\n`, { mode: 0o600 });
    openclaw({});
  });
  afterEach(async () => {
    if (proxy.isRunning()) await proxy.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const settings = (): string => path.join(home, '.openclaw/openclaw.json');
  const openclaw = (config: object): void => fs.writeFileSync(settings(), JSON.stringify(config));
  const plugin = (): boolean => fs.existsSync(path.join(home, '.openclaw/extensions/aquaman-plugin'));
  const program = (name: string, says: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${says}"\n`, { mode: 0o755 });
  const coder = (): void => fs.writeFileSync(path.join(bin, 'aquaman-coder'), `#!/bin/sh\nexec "${process.execPath}" "${CODER}" "$@"\n`, { mode: 0o755 });
  const run = (...args: string[]): Promise<{ code: number | null; out: string; json: any }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, AQUAMAN_CONFIG_DIR: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => { let json: any; try { json = JSON.parse(out); } catch { /* not asked for */ } resolve({ code, out: out + err, json }); });
  });

  /** The agents whose program is on this machine; the list also names those that are not. */
  const here = async (): Promise<any[]> => (await run('agents', '--json')).json.agents.filter((a: any) => a.program !== 'missing');

  it('OpenClaw: the preview changes nothing; with the person\'s consent OpenClaw installs the plugin and stores a reference, never the key', async () => {
    installFakeOpenClaw(bin, { version: '2026.12.23' });
    const seen = await run('agents', 'connect', 'openclaw', '--preview', '--json');
    expect([seen.code, seen.json.status, seen.json.plugin_may]).toEqual([0, 'preview', PLUGIN_MAY]);
    expect(seen.json.changes).toEqual([expect.stringContaining('installs aquaman\'s plugin'), expect.stringContaining('requests to Anthropic go through aquaman'), expect.stringContaining('local token')]);
    expectAppContract('connect-preview', seen.json, home);
    expect([fs.readFileSync(settings(), 'utf-8'), plugin(), fakeOpenClawPatches(bin)]).toEqual(['{}', false, []]);

    const r = await run('agents', 'connect', 'openclaw', '--accept-capabilities', '--json');
    expect([r.code, r.json]).toEqual([0, { v: 1, status: 'connected', agent: 'openclaw', note: expect.stringContaining('Restart the OpenClaw gateway') }]);
    expectAppContract('connect', r.json, home);
    expect(JSON.parse(fs.readFileSync(settings(), 'utf-8')).models.providers).toEqual({ anthropic: { apiKey: { source: 'exec', provider: 'aquaman', id: 'anthropic/api_key' }, baseUrl: `http://${proxy.getLoopbackAddress()}/anthropic` } });
    expect(plugin()).toBe(true);
    for (const text of [seen.out, r.out, fs.readFileSync(settings(), 'utf-8')]) { expect(text).not.toContain(VALUE); expect(text).not.toMatch(/aqm_lb_/); }
    // Once more is safe, and nothing is asked about a plugin that is there.
    const again = await run('agents', 'connect', 'openclaw', '--preview', '--json');
    expect([again.json.plugin_may, again.json.changes.length]).toEqual([undefined, 2]);
    expect((await run('agents', 'connect', 'openclaw', '--json')).code).toBe(0);
  }, 60_000);

  it.each(['openclaw', 'hermes'])('%s refuses the settings: that is said, and it is not called connected', async (host) => {
    if (host === 'openclaw') installFakeOpenClaw(bin, { version: '2026.12.23', refusePatch: 'not today' }); else installFakeHermes(bin, { refuseKey: 'ANTHROPIC_BASE_URL' });
    const r = await run('agents', 'connect', host, '--accept-capabilities', '--json');
    expect([r.code, r.json.status, r.json.code]).toEqual([1, 'failed', 'host_not_changed']);
  }, 60_000);

  it('OpenClaw: without the person\'s consent nothing is installed and nothing is changed', async () => {
    installFakeOpenClaw(bin, { version: '2026.12.23' });
    const r = await run('agents', 'connect', 'openclaw', '--json');
    expect([r.code, r.json.status, r.json.code]).toEqual([1, 'failed', 'consent_needed']);
    expect(fakeOpenClawCalls(bin).some((c) => c.argv.includes('install'))).toBe(false);
    expect([fs.readFileSync(settings(), 'utf-8'), plugin()]).toEqual(['{}', false]);
  }, 60_000);

  it('OpenClaw before 2026.8 has no such consent and is not given a flag it does not know', async () => {
    installFakeOpenClaw(bin, { version: '2026.7.33' });
    expect((await run('agents', 'connect', 'openclaw', '--preview', '--json')).json.plugin_may).toBeUndefined();
    expect((await run('agents', 'connect', 'openclaw', '--accept-capabilities')).code).toBe(0);
    expect(fakeOpenClawCalls(bin).find((c) => c.argv.includes('install'))!.argv).not.toContain('--accept-capabilities');
  }, 60_000);

  it.each([
    ['a key', { apiKey: OWN }],
    ['a key by reference', { apiKey: { source: 'env', provider: 'default', id: 'MINE' } }],
    ['an address', { baseUrl: 'https://models.example.com' }],
  ])('OpenClaw with %s of its own keeps it, and is not half connected', async (_what, anthropic) => {
    installFakeOpenClaw(bin, { version: '2026.12.23' });
    openclaw({ models: { providers: { anthropic } } });
    const r = await run('agents', 'connect', 'openclaw', '--accept-capabilities', '--json');
    expect([r.code, r.json.code, r.json.fix]).toEqual([1, 'host_has_own', 'Run: aquaman move openclaw']);
    expect(JSON.parse(fs.readFileSync(settings(), 'utf-8'))).toEqual({ models: { providers: { anthropic } } });
    expect(plugin()).toBe(false);
    // With a second key in the vault the other service is connected, and what stays is said.
    await store.set('openai', 'api_key', 'made-up-openai');
    expect((await run('agents', 'connect', 'openclaw', '--preview', '--json')).json.left).toEqual([expect.stringContaining('its own Anthropic key or address')]);
    expect((await run('agents', 'connect', 'openclaw', '--accept-capabilities')).code).toBe(0);
    const now = JSON.parse(fs.readFileSync(settings(), 'utf-8')).models.providers;
    expect([now.anthropic, now.openai.baseUrl]).toEqual([anthropic, `http://${proxy.getLoopbackAddress()}/openai/v1`]);
  }, 60_000);

  it('Hermes stores the settings itself; its plugin is a bonus whose absence is said', async () => {
    installFakeHermes(bin, { noPlugins: true });
    fs.writeFileSync(path.join(home, '.hermes/.env'), 'WEATHER_TOKEN=mine\n', { mode: 0o600 });
    const r = await run('agents', 'connect', 'hermes', '--json');
    expect([r.code, r.json.status, r.json.note]).toEqual([0, 'connected', expect.stringContaining('to add it: hermes plugins install aquaman --enable')]);
    const text = fs.readFileSync(path.join(home, '.hermes/.env'), 'utf-8');
    expect(text).toMatch(/^WEATHER_TOKEN=mine\n/);
    expect(text).toContain(`ANTHROPIC_BASE_URL=http://${proxy.getLoopbackAddress()}/anthropic\nANTHROPIC_API_KEY=aqm_lb_`);
    expect([text.includes(VALUE), text.includes('OPENAI')]).toEqual([false, false]);
    installFakeHermes(bin);
    expect((await run('agents', 'connect', 'hermes', '--json')).json.note).not.toContain('plugin');
    expect(fakeHermesCalls(bin).filter((c) => c[1] === 'install')).toHaveLength(2);
  }, 60_000);

  it.each([['key', `ANTHROPIC_API_KEY=${OWN}\n`], ['address', 'ANTHROPIC_BASE_URL=https://models.example.com\n']])('Hermes with its own %s keeps it', async (_what, line) => {
    installFakeHermes(bin);
    fs.writeFileSync(path.join(home, '.hermes/.env'), line, { mode: 0o600 });
    const r = await run('agents', 'connect', 'hermes', '--json');
    expect([r.code, r.json.code]).toEqual([1, 'host_has_own']);
    expect(r.out).not.toContain(OWN);
    expect(fs.readFileSync(path.join(home, '.hermes/.env'), 'utf-8')).toBe(line);
  }, 60_000);

  it.each(['hermes', 'openclaw'])('%s with a gateway of the person\'s own on this machine: it is not called ours, and stays', async (host) => {
    const gateway = 'http://127.0.0.1:4000/anthropic';
    if (host === 'hermes') { installFakeHermes(bin); fs.writeFileSync(path.join(home, '.hermes/.env'), `ANTHROPIC_BASE_URL=${gateway}\n`); }
    else { installFakeOpenClaw(bin); openclaw({ models: { providers: { anthropic: { baseUrl: gateway } } } }); }
    const before = (await here()).find((a) => a.name === host);
    expect([before.connected, before.routes, before.wrote]).toEqual([false, [], []]);
    expect((await run('agents', 'connect', host, '--json')).json).toMatchObject({ status: 'failed', code: 'host_has_own' });
    expect([fs.readFileSync(host === 'hermes' ? path.join(home, '.hermes/.env') : settings(), 'utf-8').includes(gateway), plugin()]).toEqual([true, false]);
  });

  it('OpenClaw with aquaman\'s plugin switched off is not called fine, and the preview says it is switched on again', async () => {
    installFakeOpenClaw(bin, { version: '2026.12.23' });
    expect((await run('agents', 'connect', 'openclaw', '--accept-capabilities', '--json')).code).toBe(0);
    const config = JSON.parse(fs.readFileSync(settings(), 'utf-8'));
    config.plugins.entries['aquaman-plugin'].enabled = false;
    openclaw(config);
    expect((await here())[0]).toMatchObject({ connected: true, problem: { text: expect.stringContaining('switched off') } });
    expect((await run('agents', 'connect', 'openclaw', '--preview', '--json')).json.changes).toContainEqual(expect.stringContaining('switched on again'));
  });

  it('another program with the name of Copilot\'s is not taken for it', async () => {
    program('copilot', 'copilot version: v1.34.1');
    expect(await here()).toEqual([]);
  });

  it('a Hermes that hangs does not hold the list up for good', async () => {
    fs.writeFileSync(path.join(bin, 'hermes'), '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o755 });
    const began = Date.now();
    expect((await here()).find((a) => a.name === 'hermes')).toMatchObject({ program: 'does_not_start' });
    expect(Date.now() - began).toBeLessThan(45_000);
  }, 60_000);

  it('a vault without a key for it, and a daemon that does not run, are said before anything is changed', async () => {
    installFakeOpenClaw(bin, { version: '2026.12.23' });
    await store.delete('anthropic', 'api_key');
    await store.set('openai', 'api_key_shop', 'a project\'s own');
    expect((await run('agents', 'connect', 'openclaw', '--accept-capabilities', '--json')).json).toMatchObject({ code: 'no_key', fix: 'Run: aquaman credentials add anthropic api_key' });
    await proxy.stop();
    expect(await run('agents', 'connect', 'openclaw', '--preview', '--json')).toMatchObject({ code: 4, json: { code: 'not_running', fix: 'aquaman start' } });
    expect(plugin()).toBe(false);
  }, 60_000);

  it.each([['claude-code', 'claude', '.claude/settings.json'], ['codex', 'codex', '.codex/hooks.json'], ['grok-build', 'grok', '.grok/hooks/aquaman.json'], ['antigravity', 'agy', '.gemini/config/hooks.json'], ['copilot', 'copilot', '.copilot/hooks/aquaman.json']])('%s gets its hook from aquaman-coder, and other settings stay', async (name, command, file) => {
    expect((await run('agents', 'connect', name, '--json')).json.code).toBe('agent_missing');
    program(command, name === 'copilot' ? 'GitHub Copilot CLI 2.1.358.' : '2.1.358');
    expect((await run('agents', 'connect', name, '--json')).json.code).toBe('coder_missing');
    coder();
    const { after } = (await run('agents', 'connect', name, '--preview', '--json')).json;
    expect(after[0]).toMatch(name === 'codex' ? /trust the aquaman hooks/ : /^Start (Claude Code|Grok Build|Antigravity|Copilot CLI) again/);
    expect(after.at(-1)).toMatch(/in a project's folder: Set this project up with aquaman$/);
    expect(fs.existsSync(path.join(home, file))).toBe(false);
    if (name === 'claude-code') fs.writeFileSync(path.join(home, file), '{"model":"mine"}');
    const r = await run('agents', 'connect', name, '--json');
    expect([r.code, r.json.status]).toEqual([0, 'connected']);
    const text = fs.readFileSync(path.join(home, file), 'utf-8');
    expect(text).toContain('coder hook');
    if (name === 'claude-code') expect(JSON.parse(text).model).toBe('mine');
    expect(await here()).toEqual([expect.objectContaining({ name, connected: true, wrote: [
      { file: path.join(home, file), lines: expect.arrayContaining([expect.stringMatching(/PreToolUse: aquaman-coder hook/)]) },
      { file: path.join(home, name === 'claude-code' ? '.claude' : '.agents', 'skills/aquaman-credentials/SKILL.md'), lines: [expect.stringContaining('how to ask you')] },
    ] })]);
    // What the agent does with it is the coder's to know, and is passed on.
    expect((await here())[0].problem?.text).toEqual(name === 'codex' ? expect.stringContaining('until you trust it') : undefined);
    const back = await run('agents', 'disconnect', name, '--json');
    expect([back.code, back.json]).toEqual([0, { v: 1, status: 'disconnected', agent: name, note: expect.stringContaining('Your keys stay in your vault') }]);
    expect(await here()).toEqual([expect.objectContaining({ name, connected: false, wrote: [] })]);
    if (name === 'claude-code') expect(JSON.parse(fs.readFileSync(path.join(home, file), 'utf-8'))).toEqual({ model: 'mine' });
    expect((await run('agents', 'disconnect', 'hermes', '--json')).json).toMatchObject({ status: 'failed', code: 'has_switch', fix: 'Run: aquaman agents off hermes' });
  }, 60_000);

  it('an agent that has the hook, and no program or an older one behind it, is not called fine', async () => {
    program('claude', '2.1.358');
    fs.writeFileSync(path.join(home, '.claude/settings.json'), '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"aquaman-coder hook"}]}]}}');
    const agent = async () => (await here())[0];
    expect(await agent()).toMatchObject({ connected: true, problem: { text: expect.stringContaining('not installed'), fix: 'npm install -g aquaman-coder' } });
    program('aquaman-coder', '{"version":"1.1.3","projects":[]}');
    expect(await agent()).toMatchObject({ connected: true, problem: { text: expect.stringContaining('older than this aquaman'), fix: 'npm install -g aquaman-coder' } });
    fs.writeFileSync(path.join(home, '.claude/settings.json'), '{}');
    expect(await agent()).not.toHaveProperty('problem');
  }, 60_000);

  it('connecting a coding agent leaves the local address switched off, which only apps and agent hosts need', async () => {
    program('claude', '2.1.358');
    coder();
    await proxy.stop();
    const config = path.join(home, 'config.yaml');
    fs.writeFileSync(config, `credentials:\n  backend: encrypted-file\naudit:\n  enabled: true\n  logDir: ${home}/audit\n`, { mode: 0o600 });
    // Nobody gave the vault's password, so aquaman cannot be started, and a hook without it would refuse every command.
    expect((await run('agents', 'connect', 'claude-code', '--json')).code).not.toBe(0);
    expect(fs.existsSync(path.join(home, '.claude/settings.json'))).toBe(false);
    expect(fs.readFileSync(config, 'utf-8')).not.toContain('loopback');
  }, 60_000);

  it('the two packages agree on where each agent keeps its settings and skills', async () => {
    const env = { HOME: process.env['HOME'], CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x', GROK_HOME: '/g' };
    for (const vars of [{}, env]) {
      const kept = { ...process.env };
      Object.assign(process.env, vars);
      try {
        for (const name of CODING_AGENTS) {
          for (const file of HOSTS[name].paths()) expect(CODING[name].files(), name).toContain(file);
          expect(CODING[name].skills()).toBe(HOSTS[name].skills(os.homedir()));
          expect(CODING[name].title).toBe(HOSTS[name].title);
        }
      } finally { for (const k of Object.keys(env)) if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
    }
  });

  it.each([['a skill that is a link', 'link'], ['hooks that are a list', 'list']])('Claude Code with %s: refused before anything is written', async (_what, how) => {
    coder(); program('claude', '2.1.358');
    const file = path.join(home, '.claude/settings.json');
    const text = JSON.stringify(how === 'list' ? { hooks: [] } : { model: 'x' });
    fs.writeFileSync(file, text);
    if (how === 'link') { fs.mkdirSync(path.join(home, '.claude/skills/aquaman-credentials'), { recursive: true }); fs.symlinkSync(path.join(home, 'elsewhere'), path.join(home, '.claude/skills/aquaman-credentials/SKILL.md')); }
    expect((await run('agents', 'connect', 'claude-code', '--json')).json).toMatchObject({ status: 'failed', code: 'hook_not_installed' });
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  }, 60_000);

  it('disconnecting one agent leaves the instructions a project still uses', async () => {
    coder(); program('grok', '2.0.31');
    const skill = path.join(home, '.agents/skills/aquaman-credentials/SKILL.md');
    await run('agents', 'connect', 'grok-build', '--json');
    fs.writeFileSync(path.join(home, 'projects.yaml'), `version: 1\nprojects:\n  p:\n    paths: [${home}/p]\n    env: {}\n`);
    expect((await run('agents', 'disconnect', 'grok-build', '--json')).code).toBe(0);
    expect(fs.existsSync(skill)).toBe(true);
    fs.rmSync(path.join(home, 'projects.yaml'));
    await run('agents', 'disconnect', 'grok-build', '--json');
    expect(fs.existsSync(skill)).toBe(false);
  }, 60_000);

  it('a hook that cannot be written is not called connected', async () => {
    program('claude', '2.1.358');
    coder();
    fs.writeFileSync(path.join(home, '.claude/settings.json'), '{ not json');
    expect(await run('agents', 'connect', 'claude-code', '--json')).toMatchObject({ code: 1, json: { status: 'failed', code: 'hook_not_installed' } });
    expect(await run('agents', 'disconnect', 'claude-code', '--json')).toMatchObject({ code: 1, json: { status: 'failed', code: 'hook_not_removed' } });
    expect(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf-8')).toBe('{ not json');
    expect((await run('agents', 'connect', 'constructor', '--json')).json.code).toBe('agent_invalid');
  }, 60_000);

  it('the plugin\'s consent text covers what its manifest declares', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve('packages/plugin/openclaw.plugin.json'), 'utf-8'));
    expect(manifest.contracts).toEqual({ tools: ['aquaman_status'] });
    expect(Object.keys(manifest.secretProviderIntegrations)).toEqual(['aquaman']);
    expect(PLUGIN_MAY.join('\n')).toMatch(/start together[^]*aquaman_status[^]*needs a key/);
  });

  it('with a vault that can ask the person among the added ones, the list asks the daemon about no key', async () => {
    coder(); program('claude', '2.1.358');
    await run('agents', 'connect', 'claude-code', '--json');
    fs.writeFileSync(path.join(home, 'projects.yaml'), `version: 1\nprojects:\n  p:\n    paths: [${home}/p]\n    env: { KEY: 'aquaman://github/token' }\n`);
    const binding = async () => (await here()).find((a) => a.name === 'claude-code').projects[0];
    expect((await binding()).state).toBeDefined();
    fs.writeFileSync(path.join(home, 'vaults.json'), JSON.stringify({ main: 'encrypted-file', added: ['1password'], new_keys: 'encrypted-file' }));
    expect((await binding()).state).toBeUndefined();
  }, 60_000);

  it('aquaman vault names what is held and for whom, and never a value', async () => {
    await store.set('github', 'token', 'made-up-github');
    await store.set('aquaman_internal', 'ref_approvals', '{}');
    fs.writeFileSync(path.join(home, 'projects.yaml'), 'projects:\n  shop:\n    paths: [/x]\n    env:\n      GITHUB_TOKEN: aquaman://github/token\n');
    const r = await run('vault', '--json');
    expect(r.json).toMatchObject({ v: 1, backend: 'encrypted-file', held: [
      { service: 'anthropic', key: 'api_key', linked: false, vault: 'encrypted-file', shared: true, projects: [], uses_today: 0 },
      { service: 'github', key: 'token', linked: false, vault: 'encrypted-file', shared: true, projects: ['shop'], uses_today: 0 },
    ] });
    expect(r.out).not.toMatch(/made-up|sk-/);
    expect((await run('vault')).out).toMatch(/github\/token +shop/);
    await proxy.stop();
    expect(await run('vault', '--json')).toMatchObject({ code: 4, json: { held: [], fix: 'aquaman start' } });
  }, 60_000);
});
