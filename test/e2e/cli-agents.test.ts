/**
 * `aquaman agents`, `audit tail --json` and the doctors' `--json`: the real
 * commands against a proxy of this test, with stand-ins for the agents. The
 * person is scripted.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createServiceRegistry, createBrokerScope, type CredentialProxy } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { createAuditLogger } from '../../packages/proxy/src/core/audit/logger.js';
import { recordInAuditLog } from '../../packages/proxy/src/audit-record.js';
import { AgentAccess } from '../../packages/proxy/src/core/credentials/agent-access.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { agentTokensIn, generateLoopbackToken } from '../../packages/proxy/src/core/utils/config.js';
import { RefApprovals } from '../../packages/proxy/src/core/credentials/ref-approvals.js';
import { expectAppContract } from '../helpers/app-contract.js';
import { MockUpstream, createMockUpstream } from '../helpers/mock-upstream.js';
import { installFakeHermes } from '../helpers/fake-hermes.js';

const CLI = path.resolve(__dirname, '../../packages/proxy/dist/cli/index.js');
const SHARED = generateLoopbackToken();
/** Stands beside aquaman's entries in the agents' files. */
const SECRET = 'the-persons-own-secret-value';

describe('aquaman agents', () => {
  let home: string, bin: string, config: string, keptHome: string | undefined;
  let proxy: CredentialProxy, upstream: MockUpstream;
  let logger: ReturnType<typeof createAuditLogger>;
  let outcome: 'approved' | 'declined', approvals: RefApprovals, keys: MemoryStore;

  const program = (name: string, says: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${says}"\n`, { mode: 0o755 });
  const configText = (): string => fs.readFileSync(config, 'utf-8');
  const own = (host: string): string | undefined => new RegExp(`${host}Token: (aqm_lb_[0-9a-f]{48})`).exec(configText())?.[1];

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-ag-')));
    bin = path.join(home, 'bin');
    config = path.join(home, 'config.yaml');
    for (const d of ['bin', '.hermes', '.openclaw', '.claude']) fs.mkdirSync(path.join(home, d));
    // Node by itself: the folder it is installed in can hold the machine's own agents.
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    keptHome = process.env['HOME'];
    process.env['HOME'] = home;
    outcome = 'approved';
    upstream = createMockUpstream();
    await upstream.start(0);
    const registry = createServiceRegistry({ configPath: '/nonexistent' });
    registry.override('anthropic', { upstream: `http://127.0.0.1:${upstream.port}` });
    const store = new MemoryStore();
    await store.set('anthropic', 'api_key', 'sk-' + 'ant-agents-e2e');
    logger = createAuditLogger({ logDir: path.join(home, 'audit'), enabled: true });
    await logger.initialize();
    approvals = new RefApprovals(store);
    keys = store;
    const never = async (): Promise<never> => { throw new Error('not asked here'); };
    proxy = createCredentialProxy({
      role: 'daemon', socketPath: path.join(home, 'proxy.sock'), store, serviceRegistry: registry, allowedServices: ['anthropic'],
      projectTokens: new ProjectTokens(store), agentAccess: new AgentAccess(store),
      broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: path.join(home, 'projects.yaml') }), refApprovals: approvals,
      credentialRequests: { declare() {}, prompter: { askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askProjectKey: never, askAgent: async () => ({ outcome }) } },
      loopback: { port: 0, token: SHARED, host: '127.0.0.1', agentTokens: agentTokensIn(config) },
      onRequest: (info) => recordInAuditLog(logger, info),
    });
    await proxy.start();
    const port = proxy.getLoopbackAddress()!.split(':')[1];
    fs.writeFileSync(config, `credentials:\n  backend: encrypted-file\naudit:\n  enabled: true\n  logDir: ${home}/audit\nloopback:\n  enabled: true\n  port: ${port}\n  host: 127.0.0.1\n  token: ${SHARED}\n`, { mode: 0o600 });
    program('openclaw', 'OpenClaw 2026.12.23 (abc)');
    program('claude', '2.1.358 (Claude Code)');
    fs.writeFileSync(path.join(bin, 'aquaman-coder'), `#!/bin/sh\nexec "${process.execPath}" "${path.resolve('packages/coder/dist/cli/index.js')}" "$@"\n`, { mode: 0o755 });
    installFakeHermes(bin);
    const origin = `http://127.0.0.1:${port}`;
    fs.writeFileSync(path.join(home, '.openclaw/openclaw.json'), JSON.stringify({ models: { providers: { anthropic: { baseUrl: `${origin}/anthropic` } } } }));
    fs.writeFileSync(path.join(home, '.hermes/.env'), `ANTHROPIC_BASE_URL=${origin}/anthropic\nANTHROPIC_API_KEY=${SHARED}\nAQUAMAN_LOOPBACK_TOKEN=${SHARED}\nWEATHER_TOKEN=mine\n`, { mode: 0o600 });
    const plugin = path.join(home, '.openclaw/extensions/aquaman-plugin/dist');
    fs.mkdirSync(plugin, { recursive: true });
    fs.copyFileSync(path.resolve('packages/plugin/secrets-resolver.mjs'), path.join(plugin, 'secrets-resolver.mjs'));
  });
  afterEach(async () => {
    await proxy.stop();
    await upstream.stop();
    logger.close();
    if (keptHome === undefined) delete process.env['HOME']; else process.env['HOME'] = keptHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const run = (...args: string[]): Promise<{ code: number | null; out: string; json: any }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, AQUAMAN_CONFIG_DIR: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => { let json: any; try { json = JSON.parse(out); } catch { /* not asked for */ } resolve({ code, out: out + err, json }); });
  });
  const call = async (token: string): Promise<number> => (await fetch(`http://${proxy.getLoopbackAddress()}/anthropic/v1/messages`, { method: 'POST', headers: { 'x-api-key': token }, body: '{}' })).status;

  it('lists every supported agent, how each is connected, and no token', async () => {
    fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'aquaman-coder hook' }, { type: 'command', command: `KEY=${SECRET} /me/wrap aquaman-coder hook` }] }] }, env: { MINE: SECRET }, sandbox: { network: { allowUnixSockets: ['/mine.sock', `${home}/proxy.sock`] } } }));
    fs.writeFileSync(path.join(home, 'projects.yaml'), `projects:\n  shop:\n    paths: [/x]\n    env:\n      GITHUB_TOKEN: aquaman://github/token\n      NPM_TOKEN: aquaman://npm/token\n      WAITS: aquaman://linear/key\n`);
    for (const [s, k] of [['github', 'token'], ['linear', 'key']] as const) await keys.set(s, k, 'made-up');
    // An approved name with nothing behind it is what a deleted key leaves.
    for (const s of ['github', 'npm']) await approvals.approve(s, 'token');
    const r = await run('agents', '--json');
    expect(r.code).toBe(0);
    expect(r.json.agents).toEqual([
      { name: 'openclaw', title: 'OpenClaw', program: 'ready', version: '2026.12.23', connected: true, routes: ['anthropic'], access: 'on', wrote: [{ file: `${home}/.openclaw/openclaw.json`, lines: [`models › providers › anthropic › baseUrl: http://${proxy.getLoopbackAddress()}/anthropic`] }] },
      { name: 'hermes', title: 'Hermes', program: 'ready', version: expect.any(String), connected: true, routes: ['anthropic'], access: 'on', wrote: [{ file: `${home}/.hermes/.env`, lines: ['AQUAMAN_LOOPBACK_TOKEN: a local token, not the key', `ANTHROPIC_BASE_URL: http://${proxy.getLoopbackAddress()}/anthropic`, 'ANTHROPIC_API_KEY: a local token, not the key'] }] },
      { name: 'claude-code', title: 'Claude Code', program: 'ready', version: '2.1.358', connected: true, projects: [
        { project: 'shop', name: 'GITHUB_TOKEN', service: 'github', key: 'token', routed: false, state: 'ready' },
        { project: 'shop', name: 'NPM_TOKEN', service: 'npm', key: 'token', routed: false, state: 'missing' },
        { project: 'shop', name: 'WAITS', service: 'linear', key: 'key', routed: false, state: 'needs_approval' },
      ], wrote: [{ file: `${home}/.claude/settings.json`, lines: ['hooks › PreToolUse: aquaman-coder hook', 'hooks › PreToolUse: a command that runs aquaman', `sandbox › network › allowUnixSockets: ${home}/proxy.sock`] }] },
      ...[['codex', 'Codex'], ['grok-build', 'Grok Build'], ['antigravity', 'Antigravity'], ['copilot', 'Copilot CLI']].map(([name, title]) => ({ name, title, program: 'missing', version: null, connected: false })),
    ]);
    for (const never of [SHARED, SECRET, '/mine.sock']) expect(r.out).not.toContain(never);
    expectAppContract('agents', r.json, home);
  }, 60_000);

  it.each([['openclaw', 'openclaw'], ['hermes', 'hermes'], ['claude', 'claude-code'], ['codex', 'codex']])('%s that is installed and does not start is listed as that', async (command, name) => {
    // What is left of a Python program whose Python was removed.
    fs.writeFileSync(path.join(bin, command), '#!/nowhere/python3\n', { mode: 0o755 });
    const r = await run('agents', '--json');
    expect(r.json.agents).toHaveLength(7);
    expect(r.json.agents.find((a: any) => a.name === name)).toMatchObject({ program: 'does_not_start', version: null, connected: null, problem: { fix: `${command} --version` } });
    expect((await run('agents')).out).toMatch(/does not start/);
  }, 60_000);

  it('cutting one off that shared its token gives the other one its own, and only that one goes on', async () => {
    expect(await call(SHARED)).toBe(200);
    const r = await run('agents', 'off', 'openclaw', '--json');
    expect([r.code, r.json]).toEqual([0, { v: 1, status: 'off', agent: 'openclaw', note: expect.stringContaining('Restart Hermes') }]);
    expectAppContract('agents-off', r.json, home);
    const hermes = own('hermes')!;
    expect(fs.readFileSync(path.join(home, '.hermes/.env'), 'utf-8')).toBe(`ANTHROPIC_BASE_URL=http://${proxy.getLoopbackAddress()}/anthropic\nANTHROPIC_API_KEY=${hermes}\nAQUAMAN_LOOPBACK_TOKEN=${hermes}\nWEATHER_TOKEN=mine\n`);
    expect([await call(SHARED), await call(hermes)]).toEqual([403, 200]);
    expect(r.out).not.toMatch(/aqm_/);
    const listed = await run('agents', '--json');
    expect(listed.json.agents.map((a: any) => [a.name, a.access])).toEqual([['openclaw', 'off'], ['hermes', 'on'], ['claude-code', undefined], ['codex', undefined], ['grok-build', undefined], ['antigravity', undefined], ['copilot', undefined]]);
  }, 60_000);

  it('cutting Hermes off gives OpenClaw its own token, which its resolver then answers with', async () => {
    const r = await run('agents', 'off', 'hermes', '--json');
    expect(r.json.note).toContain('Restart the OpenClaw gateway');
    expect([await call(SHARED), await call(own('openclaw')!)]).toEqual([403, 200]);
  }, 60_000);

  it('a plugin without a token of its own is named, not passed over', async () => {
    fs.writeFileSync(path.join(home, '.openclaw/extensions/aquaman-plugin/dist/secrets-resolver.mjs'), '// an older one\n');
    const r = await run('agents', 'off', 'hermes');
    expect([r.code, r.out]).toEqual([0, expect.stringContaining('OpenClaw is cut off too. Update the plugin')]);
  }, 60_000);

  it('giving access back is a person\'s answer: exit codes 0 and 2', async () => {
    await run('agents', 'off', 'openclaw');
    outcome = 'declined';
    expect((await run('agents', 'on', 'openclaw', '--json'))).toMatchObject({ code: 2, json: { status: 'declined' } });
    await run('agents', 'off', 'hermes');
    outcome = 'approved';
    expect((await run('agents', 'on', 'hermes', '--json'))).toMatchObject({ code: 0, json: { status: 'on', agent: 'hermes' } });
  }, 60_000);

  it('a coding agent has no switch here, and without a daemon there is nobody to ask', async () => {
    expect(await run('agents', 'off', 'claude-code')).toMatchObject({ code: 1, out: expect.stringContaining('aquaman broker revoke') });
    await proxy.stop();
    expect(await run('agents', 'off', 'openclaw', '--json')).toMatchObject({ code: 4, json: { status: 'error', fix: 'aquaman start' } });
    expect((await run('agents', '--json')).json.agents[0]).not.toHaveProperty('access');
  }, 60_000);

  it('the activity has one line for a request and says what became of it', async () => {
    await call(SHARED);
    await run('agents', 'off', 'openclaw');
    await call(SHARED);
    const r = await run('audit', 'tail', '-n', '50', '--json');
    expect(r.json.entries.map((e: any) => [e.caller, e.service, e.what, e.result])).toEqual([
      ['loopback', 'anthropic', 'POST /', 'blocked'],
      ['operator', 'aquaman-proxy', "OpenClaw's access ended", 'ok'],
      ['loopback', 'anthropic', 'POST /v1/messages', 'ok'],
    ]);
    expect(r.json.entries.map((e: any) => [e.sent, e.to])).toEqual([[false, undefined], [undefined, undefined], [true, 'api.anthropic.com']]);
    expectAppContract('activity', r.json, home);
    expectAppContract('verify', (await run('audit', 'verify', '--chain-only', '--json')).json, home);
    expect(r.out).not.toContain(SHARED);
  }, 60_000);

  it.each([[['doctor']], [['hermes', 'doctor']], [['openclaw', 'doctor']]])('%j --json is one object with the findings of the text', async (args) => {
    const [plain, r] = await Promise.all([run(...args), run(...args, '--json')]);
    expect(r.code).toBe(plain.code);
    expect(r.json).toMatchObject({ v: 1, ok: r.code === 0 });
    expect(r.json.checks.length).toBeGreaterThan(3);
    expect(r.json.checks.filter((c: any) => c.result === 'problem').length).toBe((plain.out.match(/✗/gu) ?? []).length);
    expect(r.out).not.toMatch(/aqm_lb_|\x1b/);
    if (args[0] === 'hermes') expectAppContract('doctor', r.json, home);
  }, 60_000);
});
