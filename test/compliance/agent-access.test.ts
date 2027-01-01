/**
 * Conformance: each agent host is known by a token of its own, and one that a
 * person cut off gets nothing more, while the other goes on.
 *
 * One row per way of getting on after the cut. The person is a scripted
 * prompter; the real dialog lives in credential-prompt.ts.
 *
 * NIST SP 800-53 AC-3, AC-6, AC-12, AU-2; MITRE ATLAS AML.T0055; OWASP Agentic ASI03, ASI09.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
import { createHttpInterceptor } from '../../packages/plugin/src/http-interceptor.js';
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
    registry.override('ms-teams', { upstream: `http://127.0.0.1:${upstream.port}`, oauthConfig: { ...registry.get('ms-teams')!.oauthConfig!, tokenUrl: `http://127.0.0.1:${upstream.port}/token` } });
    const never = async (): Promise<never> => { throw new Error('not asked in these rows'); };
    const used = over.store ?? store;
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    proxy = createCredentialProxy({
      socketPath, store: used, serviceRegistry: registry, allowedServices: ['anthropic', 'telegram', 'ms-teams'],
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

  it.each([['a known one', '/openai/v1/models', 'openai'], ['an unknown one', '/made-up-name/x', 'aquaman-proxy'], ['none', '/', 'aquaman-proxy']])('a service the host is not set up for is refused and recorded: %s', async (_what, p, service) => {
    expect((await call(OPENCLAW, p)).status).toBe(404);
    expect(log).toEqual([expect.objectContaining({ service, path: '/', caller: 'agent:openclaw', error: 'service_not_proxied' })]);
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

  it('a client secret does not leave for a sign-in once the host was cut off', async () => {
    const { credentialKey } = createServiceRegistry({ configPath: '/nonexistent/services.yaml' }).get('ms-teams')!;
    let open!: () => void, reading!: () => void;
    const gate = new Promise<void>((r) => { open = r; }), there = new Promise<void>((r) => { reading = r; });
    for (const k of ['client_id', 'client_secret', 'tenant_id', credentialKey]) await store.set('ms-teams', k, 'made-up');
    const get = store.get.bind(store);
    store.get = async (s, k) => { if (s === 'ms-teams' && k === credentialKey) { reading(); await gate; } return get(s, k); };
    const answer = call(OPENCLAW, '/ms-teams/v1/x').then((r) => r.status, () => 'cut');
    await there;
    await off();
    open();
    expect([403, 'cut']).toContain(await answer);
    await vi.waitFor(() => expect(log.some((e) => e.error?.includes('agent_access_ended'))).toBe(true));
    expect(upstream.getRequestCount()).toBe(0);
  });

  it('a record that was forgotten while it was being read is read again', async () => {
    const access = new AgentAccess(store);
    const get = store.get.bind(store);
    let first = true;
    store.get = async (s, k) => {
      const old = await get(s, k);
      if (first && k === AGENT_ACCESS_KEY) { first = false; await store.set(RESERVED_SERVICE, AGENT_ACCESS_KEY, '{"v":1,"off":["hermes"]}'); access.forget(); }
      return old;
    };
    await access.load();
    expect(access.isOff('hermes')).toBe(true);
  });

  it('aquaman\'s own plugin in the gateway gets nothing either, and is on record as OpenClaw', async () => {
    const real = globalThis.fetch;
    const plugin = createHttpInterceptor({ socketPath, hostMap: new Map([['api.anthropic.com', 'anthropic']]) });
    plugin.activate();
    const ways = [
      () => globalThis.fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': 'x' }, body: '{}' }),
      () => globalThis.fetch(new Request('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}' })),
      () => globalThis.fetch('https://api.anthropic.com/v1/models'),
      () => globalThis.fetch('http://aquaman.local/anthropic/v1/messages', { method: 'POST', headers: { a: 'b' }, body: '{}' }),
    ];
    try {
      for (const way of ways) expect((await way()).status).toBe(200);
      const bad = globalThis.fetch('https://api.anthropic.com/x', { headers: { 'not a name': 'x' } });
      await expect(bad).rejects.toThrow();
      expect(new Set(log.map((e) => e.caller))).toEqual(new Set(['agent:openclaw']));
      expect(JSON.stringify(upstream.getLastRequest())).not.toContain('x-aquaman-agent');
      await off();
      for (const way of ways) expect((await way()).status).toBe(403);
      expect(upstream.getRequestCount()).toBe(4);
    } finally { plugin.deactivate(); globalThis.fetch = real; }
  });

  it.each(['hermesx', 'claude-code', 'operator', '', 'openclaw, hermes'])('a name on the socket that is no agent host is nobody: %j', async (name) => {
    const res = await udsFetch(socketPath, '/anthropic/v1/messages', { method: 'POST', headers: { 'x-aquaman-agent': name }, body: '{}' });
    expect(res.status).toBe(401);
  });

  /** A store whose reads or writes of one item wait until they are let go. */
  function held(what: 'get' | 'set', key: string): { store: CredentialStore; reached: Promise<void>; release(fail?: boolean): void } {
    let reached!: () => void, go!: (fail: boolean) => void;
    const there = new Promise<void>((r) => { reached = r; }), gate = new Promise<boolean>((r) => { go = r; });
    let first = true;
    const wrapped = Object.assign(Object.create(store) as MemoryStore, {
      [what]: async (service: string, k: string, value: string) => {
        if (k === key && first) { first = false; reached(); if (await gate) throw new Error('the vault went away'); }
        return what === 'get' ? store.get(service, k) : store.set(service, k, value);
      },
    });
    return { store: wrapped, reached: there, release: (fail = false) => go(fail) };
  }

  it('a request whose key was being read when it was cut off is not sent', async () => {
    const slow = held('get', 'api_key');
    await start({ store: slow.store });
    const asking = call(OPENCLAW).then((r) => r.status, () => 'hung up');
    await slow.reached;
    await off();
    slow.release();
    expect(await asking).toBe('hung up');
    await vi.waitFor(() => expect(log.at(-1)).toMatchObject({ phase: 'outcome', statusCode: 403, error: 'not_sent: agent_access_ended' }));
    expect(upstream.getRequestCount()).toBe(0);
  });

  it('a cut made while an earlier yes is still being written stands', async () => {
    await off();
    const slow = held('set', AGENT_ACCESS_KEY);
    await start({ store: slow.store });
    const giving = on();
    await slow.reached;
    const ending = off();
    await new Promise((r) => setTimeout(r, 30));
    slow.release();
    await giving;
    expect((await call(OPENCLAW)).status).toBe(403);
    await ending;
    expect((await call(OPENCLAW)).status).toBe(403);
    expect(JSON.parse((await store.get(RESERVED_SERVICE, AGENT_ACCESS_KEY))!).off).toEqual(['openclaw']);
  });

  it('a record that cannot be read is not asked for again with every request', async () => {
    let reads = 0;
    const shut = Object.assign(Object.create(store) as MemoryStore, { get: async (s: string, k: string) => { if (k === AGENT_ACCESS_KEY) { reads++; throw new Error('dismissed'); } return store.get(s, k); } });
    await start({ store: shut });
    for (let i = 0; i < 5; i++) expect((await call(OPENCLAW)).status).toBe(503);
    expect(reads).toBe(1);
  });

  it('requests that wait for the record count towards the most a host may have under way', async () => {
    const slow = held('get', AGENT_ACCESS_KEY);
    await start({ store: slow.store });
    const all = Array.from({ length: 70 }, () => call(OPENCLAW).then(async (r) => { await r.text(); return r.status; }));
    await slow.reached;
    await vi.waitFor(() => expect(log.filter((e) => e.statusCode === 429)).not.toHaveLength(0));
    slow.release();
    const statuses = await Promise.all(all);
    expect(statuses.filter((s) => s === 200)).toHaveLength(64);
    expect(statuses.filter((s) => s === 429)).toHaveLength(6);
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
    ['one that was just replaced', () => { tokens({ hermesToken: HERMES }); return fetch(at('/anthropic/v1/messages'), { method: 'POST', headers: { 'x-api-key': HERMES, 'x-note': OPENCLAW }, body: '{}' }); }],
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
    for (const half of ['loopback:\n  token: "unfinished', '']) {
      fs.writeFileSync(config, half);
      expect((await call(OPENCLAW)).status).toBe(200);
    }
  });

  it('the dialog names the agent and says what a yes does', () => {
    const text = agentMessage({ agent: 'Hermes' });
    expect(text).toContain('Let Hermes use your keys again?');
    expect(text).toContain('adds your stored keys to Hermes\'s requests again');
  });
});
