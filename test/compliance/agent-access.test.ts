/**
 * Conformance: each agent host is known by a token of its own, and one that a
 * person cut off gets nothing more, while the other goes on.
 *
 * One row per way of getting on after the cut. The person is a scripted
 * prompter; the real dialog lives in credential-prompt.ts.
 *
 * NIST SP 800-53 AC-3, AC-6, AC-12, AU-2; MITRE ATLAS AML.T0055; OWASP Agentic ASI03, ASI09.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, type CredentialProxy, type PromptResult, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore, type CredentialStore } from 'aquaman-core';
import { AgentAccess } from '../../packages/proxy/src/core/credentials/agent-access.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { AGENT_ACCESS_KEY, RESERVED_SERVICE } from '../../packages/proxy/src/core/credentials/reserved.js';
import { agentTokensIn, generateLoopbackToken } from '../../packages/proxy/src/core/utils/config.js';
import { agentMessage } from '../../packages/proxy/src/credential-prompt.js';
import { KEYS_PATH } from '../../packages/proxy/src/caller.js';
import { MockUpstream, createMockUpstream } from '../helpers/mock-upstream.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const SHARED = generateLoopbackToken();
const OPENCLAW = generateLoopbackToken();
const HERMES = generateLoopbackToken();
const KEY = 'sk-' + 'ant-api03-agent_access_test_value_0123456789';
const BOT = '123456:' + 'agent_access_bot_value';

describe('access of agent hosts', () => {
  let dir: string, config: string, socketPath: string;
  let proxy: CredentialProxy, store: MemoryStore, upstream: MockUpstream;
  let answer: PromptResult, asked: string[], log: RequestInfo[], logBroken: boolean;

  const tokens = (own: Record<string, string>): void => fs.writeFileSync(config, `loopback:\n  enabled: true\n  token: ${SHARED}\n${Object.entries(own).map(([k, v]) => `  ${k}: ${v}\n`).join('')}`);

  async function start(over: { store?: CredentialStore; upstreamUrl?: string } = {}): Promise<void> {
    if (proxy?.isRunning()) { await proxy.stop(); cleanupSocket(socketPath); }
    socketPath = tmpSocketPath();
    const registry = createServiceRegistry({ configPath: '/nonexistent/services.yaml' });
    for (const name of ['anthropic', 'telegram']) registry.override(name, { upstream: over.upstreamUrl ?? `http://127.0.0.1:${upstream.port}` });
    const never = async (): Promise<never> => { throw new Error('not asked in these rows'); };
    const used = over.store ?? store;
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    proxy = createCredentialProxy({
      socketPath, store: used, serviceRegistry: registry, allowedServices: ['anthropic', 'telegram'],
      projectTokens: new ProjectTokens(used), agentAccess: new AgentAccess(used),
      broker: { ...scope, check: (s, k, c) => (s === 'github' ? { allowed: true } as const : scope.check(s, k, c)) },
      credentialRequests: {
        prompter: {
          askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askProjectKey: never,
          async askAgent(r) { asked.push(r.agent); return answer; },
        },
        declare: () => {},
      },
      loopback: { port: 0, token: SHARED, host: '127.0.0.1', agentTokens: agentTokensIn(config) },
      onRequest: (info) => { if (logBroken) throw new Error('disk full'); log.push({ ...info }); },
    });
    await proxy.start();
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-access-'));
    config = path.join(dir, 'config.yaml');
    tokens({ openclawToken: OPENCLAW, hermesToken: HERMES });
    upstream = createMockUpstream();
    await upstream.start(0);
    store = new MemoryStore();
    await store.set('anthropic', 'api_key', KEY);
    await store.set('telegram', 'bot_token', BOT);
    await store.set('github', 'token', 'gh-value');
    asked = []; log = []; logBroken = false; answer = { outcome: 'approved' };
    await start();
  });
  afterEach(async () => {
    if (proxy.isRunning()) await proxy.stop();
    await upstream.stop();
    cleanupSocket(socketPath);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = async (body: unknown): Promise<{ status: number; json: any }> => {
    const r = await udsFetch(socketPath, KEYS_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: JSON.parse(r.body) };
  };
  const off = (agent = 'openclaw') => post({ action: 'agent_off', agent });
  const on = (agent = 'openclaw') => post({ action: 'agent_on', agent });
  const at = (p: string): string => `http://${proxy.getLoopbackAddress()}${p}`;
  const call = (token: string, p = '/anthropic/v1/messages', headers: Record<string, string> = { 'x-api-key': token }) => fetch(at(p), { method: 'POST', headers, body: '{}' });

  it('the log names the host that asked, and the shared token names none', async () => {
    for (const t of [OPENCLAW, HERMES, SHARED]) expect((await call(t)).status).toBe(200);
    expect(log.filter((e) => e.phase === 'outcome').map((e) => e.caller)).toEqual(['agent:openclaw', 'agent:hermes', 'loopback']);
    expect(upstream.getLastRequest()!.headers['x-api-key']).toBe(KEY);
  });

  it.each([
    ['its token as the key', (): Promise<Response> => call(OPENCLAW)],
    ['its token as a bearer', () => call(OPENCLAW, undefined, { Authorization: `Bearer ${OPENCLAW}` })],
    ['its token by name', () => call(OPENCLAW, undefined, { 'x-aquaman-token': OPENCLAW })],
    ['its token in the bot path', () => call(OPENCLAW, `/telegram/bot${OPENCLAW}/getMe`, {})],
    ['the shared token it may still hold', () => call(SHARED)],
    ['another service', () => call(OPENCLAW, '/telegram/x')],
    ['the list of services', () => fetch(at('/_hostmap'), { headers: { 'x-api-key': OPENCLAW } })],
    ['a value by reference', () => fetch(at('/broker/resolve'), { method: 'POST', headers: { 'x-api-key': OPENCLAW, 'Content-Type': 'application/json' }, body: '{"service":"github","key":"token"}' })],
  ])('a host that was cut off gets nothing with %s', async (_way, attempt) => {
    expect((await off()).json).toEqual({ status: 'off', agent: 'openclaw' });
    const res = await attempt();
    const body = await res.text();
    expect(res.status, body).toBe(403);
    expect(JSON.parse(body).code).toBe('agent_access_ended');
    expect(body).not.toMatch(/agents on|fix/);
    expect(upstream.getRequestCount()).toBe(0);
    expect(JSON.stringify(log)).not.toContain(OPENCLAW);
    expect(log.at(-1)!.error).toContain('agent_access_ended');
  });

  it('the other host goes on, and so does a program with nothing to do with agents', async () => {
    await off();
    expect((await call(HERMES)).status).toBe(200);
    expect((await udsFetch(socketPath, '/anthropic/v1/messages', { method: 'POST', body: '{}' })).status).toBe(200);
  });

  it('it stays cut off after a restart, after the copies in memory were dropped, and when its token is made anew', async () => {
    await off();
    await start();
    expect((await call(OPENCLAW)).status).toBe(403);
    await udsFetch(socketPath, '/_cache/drop', { method: 'POST' });
    expect((await call(OPENCLAW)).status).toBe(403);
    const fresh = generateLoopbackToken();
    tokens({ openclawToken: fresh, hermesToken: HERMES });
    expect((await call(fresh)).status).toBe(403);
    expect((await call(OPENCLAW)).status).toBe(401);
  });

  it('what is under way when it is cut off is not delivered', async () => {
    let arrived!: () => void;
    const there = new Promise<void>((r) => { arrived = r; });
    const slow = http.createServer((_q, s) => { s.write('first'); arrived(); });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    await start({ upstreamUrl: `http://127.0.0.1:${(slow.address() as { port: number }).port}` });
    const reading = call(OPENCLAW).then((r) => r.text());
    await there;
    const ended = expect(reading).rejects.toThrow();
    await off();
    await ended;
    slow.closeAllConnections(); slow.close();
  });

  it('only a person gives access back', async () => {
    await off();
    answer = { outcome: 'declined' };
    expect((await on()).json.status).toBe('declined');
    expect((await call(OPENCLAW)).status).toBe(403);
    // A no is not asked about again at once.
    expect((await on()).json.status).toBe('declined');
    expect(asked).toEqual(['OpenClaw']);
  });

  it('a yes gives it back, to that host alone', async () => {
    await off(); await off('hermes');
    expect((await on()).json).toEqual({ status: 'on', agent: 'openclaw' });
    expect((await call(OPENCLAW)).status).toBe(200);
    expect((await call(HERMES)).status).toBe(403);
    expect(JSON.parse((await store.get(RESERVED_SERVICE, AGENT_ACCESS_KEY))!)).toEqual({ v: 1, off: ['hermes'] });
    expect(log.filter((e) => e.method === 'PROJECT_KEY').map((e) => e.path)).toEqual([
      '/_keys/agent/off/openclaw', '/_keys/agent/off/hermes', '/_keys/agent/on/openclaw',
    ]);
  });

  it('access is not given back when that cannot be written down, and it is ended all the same', async () => {
    logBroken = true;
    expect((await off()).json.status).toBe('off');
    expect((await on()).json.code).toBe('audit_unavailable');
    logBroken = false;
    expect((await call(OPENCLAW)).status).toBe(403);
  });

  it('a vault that does not take the change cuts it off in this process, and says so', async () => {
    const stuck = Object.assign(Object.create(store) as MemoryStore, { set: async () => { throw new Error('the vault is read-only'); } });
    await start({ store: stuck });
    const r = await off();
    expect(r.json).toMatchObject({ status: 'off', note: expect.stringContaining('until aquaman is restarted') });
    expect((await call(OPENCLAW)).status).toBe(403);
    expect((await call(HERMES)).status).toBe(200);
  });

  it.each([['not JSON', '{'], ['another shape', '{"v":2,"off":[]}'], ['a text for the list', '{"v":1,"off":"openclaw"}']])('a record that cannot be read refuses every host: %s', async (_what, record) => {
    await store.set(RESERVED_SERVICE, AGENT_ACCESS_KEY, record);
    for (const t of [OPENCLAW, HERMES, SHARED]) {
      const res = await call(t);
      expect(res.status).toBe(503);
      expect((await res.json() as any).code).toBe('agent_access_unreadable');
    }
    expect(upstream.getRequestCount()).toBe(0);
  });

  it.each(['openclaw', 'hermes'])('no token opens the switch: %s asks over the listener', async (agent) => {
    const res = await fetch(at(KEYS_PATH), { method: 'POST', headers: { 'x-api-key': agent === 'openclaw' ? OPENCLAW : HERMES, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'agent_on', agent }) });
    expect(res.status).toBe(404);
    expect((await res.json() as any).code).toBe('keys_socket_only');
    expect(asked).toEqual([]);
  });

  it.each([['', 400], ['claude-code', 400], ['__proto__', 400], [['openclaw'], 400]])('a name that is not an agent host changes nothing: %j', async (agent, status) => {
    expect((await post({ action: 'agent_off', agent })).status).toBe(status);
    expect(await store.get(RESERVED_SERVICE, AGENT_ACCESS_KEY)).toBeNull();
  });

  it('OpenClaw is never handed a value, declared or not; Hermes gets the declared one', async () => {
    const resolve = (token: string) => fetch(at('/broker/resolve'), { method: 'POST', headers: { 'x-api-key': token, 'Content-Type': 'application/json' }, body: '{"service":"github","key":"token"}' });
    const refused = await resolve(OPENCLAW);
    expect([refused.status, (await refused.json() as any).code]).toEqual([404, 'broker_disabled']);
    expect((await resolve(HERMES)).status).toBe(200);
  });

  it.each([
    ['in a header', () => fetch(at('/anthropic/v1/messages'), { method: 'POST', headers: { 'x-api-key': HERMES, 'x-note': `was ${OPENCLAW}` }, body: '{}' })],
    ['in the query', () => call(HERMES, `/anthropic/v1/messages?t=${OPENCLAW}`)],
    ['in a body', () => fetch(at('/anthropic/v1/messages'), { method: 'POST', headers: { 'x-api-key': HERMES }, body: `{"t":"${OPENCLAW}"}` })],
  ])('a host\'s own token never goes to a vendor: %s', async (_where, attempt) => {
    await (await attempt()).text().catch(() => '');
    expect(JSON.stringify(upstream.getRequestCount() ? upstream.getLastRequest() : {})).not.toContain(OPENCLAW);
  });

  it.each([['an empty one', '""'], ['a short one', 'aqm_lb_1'], ['another kind', `aqm_pt_${'0'.repeat(48)}`], ['a number', '123456789']])('what is not a token in the config opens nothing: %s', async (_what, value) => {
    tokens({ openclawToken: value });
    expect((await call(value.replace(/"/g, ''))).status).toBe(401);
  });

  it('a config that does not parse at the moment leaves the tokens as they were', async () => {
    expect((await call(OPENCLAW)).status).toBe(200);
    fs.writeFileSync(config, 'loopback:\n  token: "unfinished');
    expect((await call(OPENCLAW)).status).toBe(200);
  });

  it('the dialog names the agent and says what a yes does', () => {
    const text = agentMessage({ agent: 'Hermes' });
    expect(text).toContain('Let Hermes use your keys again?');
    expect(text).toContain('adds your stored keys to Hermes\'s requests again');
  });
});
