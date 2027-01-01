/**
 * Conformance: who is calling decides what the proxy answers, endpoint by
 * endpoint. Every endpoint is tried as every kind of caller, one table row
 * each, against a real proxy with both listeners. A caller the table does not
 * list for an endpoint gets a refusal, never a value, never a dialog.
 *
 * NIST SP 800-53 AC-3 (access enforcement), AC-6 (least privilege);
 * MITRE ATLAS AML.T0055 (unsecured credentials).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, type CredentialProxy, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { MockUpstream, createMockUpstream } from '../helpers/mock-upstream.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';
import { CACHE_DROP_PATH, KEYS_PATH, CALLER_KINDS, ENDPOINTS, mayCall, callerLabel, endpointFor, type Caller, type CallerKind, type Endpoint } from '../../packages/proxy/src/caller.js';
import { OWN_LOOPBACK_REFUSAL } from '../../packages/proxy/src/daemon.js';
import { SERVICE_CONSENT_PATH } from '../../packages/proxy/src/service-consent.js';
import { SERVICE_APPROVE_PATH } from '../../packages/proxy/src/service-approval.js';
import { VAULT_UNLOCK_PATH, VAULT_LOCK_PATH } from '../../packages/proxy/src/vault-session.js';

const TOKEN = 'aqm_lb_caller_table_token_0123456789abcdef';
const REAL_KEY = 'sk_' + 'live_caller_table_vault_key_0123456789';

const REQUEST: Record<Endpoint, { method: string; path: string; body?: unknown }> = {
  health: { method: 'GET', path: '/_health' },
  hostmap: { method: 'GET', path: '/_hostmap' },
  'broker.resolve': { method: 'POST', path: '/broker/resolve', body: { service: 'stripe', key: 'secret_key' } },
  'broker.available': { method: 'POST', path: '/broker/available', body: { refs: [{ service: 'stripe', key: 'secret_key' }] } },
  'broker.route': { method: 'POST', path: '/broker/route', body: { service: 'stripe', key: 'secret_key' } },
  'broker.request': { method: 'POST', path: '/broker/request', body: { service: 'stripe', key: 'new_key' } },
  'service.consent': { method: 'POST', path: SERVICE_CONSENT_PATH, body: {} },
  'services.approve': { method: 'POST', path: SERVICE_APPROVE_PATH, body: { service: 'stripe' } },
  'vault.unlock': { method: 'POST', path: VAULT_UNLOCK_PATH, body: { check: true } },
  'vault.lock': { method: 'POST', path: VAULT_LOCK_PATH, body: {} },
  'cache.drop': { method: 'POST', path: CACHE_DROP_PATH, body: {} },
  keys: { method: 'POST', path: KEYS_PATH, body: { action: 'list' } },
  forward: { method: 'GET', path: '/stripe/v1/charges' },
};

/** The kinds a listener of today can produce. `agent` has no listener yet and is covered by the table rows below. */
const LIVE_KINDS = ['operator', 'loopback', 'route', 'anonymous'] as const satisfies readonly CallerKind[];

describe('each endpoint as each kind of caller', () => {
  let proxy: CredentialProxy;
  let upstream: MockUpstream;
  let socketPath: string;
  let routeToken: string;
  let dialogs = 0;
  const log: RequestInfo[] = [];

  beforeAll(async () => {
    upstream = createMockUpstream();
    await upstream.start(0);
    const store = new MemoryStore();
    await store.set('stripe', 'secret_key', REAL_KEY);
    const registry = createServiceRegistry();
    registry.override('stripe', { upstream: `http://127.0.0.1:${upstream.port}` });
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    const asked = async () => { dialogs += 1; return { outcome: 'declined' } as const; };
    socketPath = tmpSocketPath();
    proxy = createCredentialProxy({
      socketPath,
      store,
      serviceRegistry: registry,
      allowedServices: ['stripe'],
      broker: {
        ...scope,
        check: (service, key, caller) => (service === 'stripe' && key === 'secret_key' ? ({ allowed: true } as const) : scope.check(service, key, caller)),
        routedRefs: () => new Set(['aquaman://stripe/secret_key']),
      },
      credentialRequests: { prompter: { askValue: asked, askApproval: asked, askLoginItem: asked }, declare: () => {} },
      loopback: { port: 0, token: TOKEN, host: '127.0.0.1' },
      onRequest: (info) => { log.push({ ...info }); },
    });
    await proxy.start();
    const res = await udsFetch(socketPath, '/broker/route', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service: 'stripe', key: 'secret_key' }),
    });
    routeToken = JSON.parse(res.body).token;
  });

  afterAll(async () => {
    if (proxy?.isRunning()) await proxy.stop();
    await upstream.stop();
    cleanupSocket(socketPath);
  });

  async function call(kind: (typeof LIVE_KINDS)[number], endpoint: Endpoint): Promise<{ status: number; body: string }> {
    const { method, path, body } = REQUEST[endpoint];
    const headers: Record<string, string> = body === undefined ? {} : { 'Content-Type': 'application/json' };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (kind === 'operator') return udsFetch(socketPath, path, { method, headers, body: payload });
    if (kind === 'loopback') headers['x-aquaman-token'] = TOKEN;
    if (kind === 'route') headers.Authorization = `Bearer ${routeToken}`;
    const res = await fetch(`http://${proxy.getLoopbackAddress()}${path}`, { method, headers, body: payload });
    return { status: res.status, body: await res.text() };
  }

  const rows = ENDPOINTS.flatMap((endpoint) => LIVE_KINDS.map((kind) => ({ endpoint, kind, allowed: mayCall({ kind }, endpoint) })));

  /** The code each operator-only endpoint answers an agent host with. Clients read these. */
  const LOOPBACK_CODE: Partial<Record<Endpoint, string>> = {
    'broker.route': 'route_socket_only',
    'broker.request': 'broker_request_local_only',
    'service.consent': 'service_consent_local_only',
    'services.approve': 'service_approval_local_only',
    'vault.unlock': 'vault_unlock_socket_only',
    'vault.lock': 'vault_lock_socket_only',
    'cache.drop': 'cache_drop_socket_only',
    keys: 'keys_socket_only',
  };

  it.each(rows.filter((r) => !r.allowed && r.kind === 'loopback'))('an agent host is refused at $endpoint with that endpoint\'s own code: no value, no dialog', async ({ kind, endpoint }) => {
    const before = dialogs;
    const res = await call(kind, endpoint);
    expect(res.status, res.body).toBe(404);
    expect(JSON.parse(res.body).code).toBe(LOOPBACK_CODE[endpoint]);
    expect(res.body).not.toContain(REAL_KEY);
    expect(res.body).not.toContain(routeToken);
    expect(dialogs).toBe(before);
  });

  it('every endpoint the table closes to an agent host is one that refuses it itself, or gets the table\'s refusal', () => {
    const closed = ENDPOINTS.filter((e) => !mayCall({ kind: 'loopback' }, e));
    expect(closed.filter((e) => !OWN_LOOPBACK_REFUSAL.has(e))).toEqual([]);
    expect([...OWN_LOOPBACK_REFUSAL].filter((e) => mayCall({ kind: 'loopback' }, e))).toEqual([]);
    expect(Object.keys(LOOPBACK_CODE).sort()).toEqual([...OWN_LOOPBACK_REFUSAL].sort());
  });

  // A route token is read only on the path of a routed service, so at any
  // named endpoint its holder is nobody, like a caller with no token at all.
  it.each(rows.filter((r) => !r.allowed && r.kind !== 'loopback'))('$kind is nobody at $endpoint: 401, no value, no dialog', async ({ kind, endpoint }) => {
    const before = dialogs;
    const res = await call(kind, endpoint);
    expect(res.status, `${kind} ${endpoint}: ${res.body}`).toBe(401);
    expect(res.body).not.toContain(REAL_KEY);
    expect(res.body).not.toContain(routeToken);
    expect(dialogs).toBe(before);
  });

  /** What an allowed caller gets where the answer does not depend on the store or a dialog. */
  const OK: Partial<Record<Endpoint, number>> = {
    health: 200, hostmap: 200, 'broker.resolve': 200, 'broker.available': 200, 'broker.route': 200, 'cache.drop': 200, forward: 200,
  };

  it.each(rows.filter((r) => r.allowed))('$kind reaches $endpoint', async ({ kind, endpoint }) => {
    const res = await call(kind, endpoint);
    if (OK[endpoint] !== undefined) expect(res.status, `${kind} ${endpoint}: ${res.body}`).toBe(OK[endpoint]);
    expect(res.status, `${kind} ${endpoint}: ${res.body}`).not.toBe(401);
    expect(res.body).not.toContain('caller_not_allowed');
    expect(res.body).not.toContain('route_token_forward_only');
    expect(res.body).not.toMatch(/_socket_only|_local_only/);
  });

  it.each([
    '/broker/route/', '/broker/route?x=1', '/broker//route', '//broker/route', '/BROKER/ROUTE', '/%62roker/route', '/broker/route%2F', '/broker/./route', '/_cache/drop/', '/_CACHE/drop', '/_vault/lock?x=1',
  ])('another spelling of an operator-only path gives an agent host nothing: %s', async (path) => {
    const before = dialogs;
    const res = await fetch(`http://${proxy.getLoopbackAddress()}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-aquaman-token': TOKEN }, body: JSON.stringify({ service: 'stripe', key: 'secret_key' }),
    });
    const body = await res.text();
    expect(res.status, body).toBeGreaterThanOrEqual(400);
    expect(body).not.toContain(routeToken);
    expect(body).not.toContain(REAL_KEY);
    expect(body).not.toContain('"status":"dropped"');
    expect(body).not.toContain('no_cache');
    expect(dialogs).toBe(before);
  });

  it('a declared reference is handed to the operator and to an agent host, and to nobody else', async () => {
    const got = await Promise.all(LIVE_KINDS.map(async (kind) => [kind, (await call(kind, 'broker.resolve')).body.includes(REAL_KEY)] as const));
    expect(Object.fromEntries(got)).toEqual({ operator: true, loopback: true, route: false, anonymous: false });
  });

  it.each([
    ['operator', 'broker.resolve', '/broker/resolve'],
    ['loopback', 'broker.resolve', '/broker/resolve'],
    ['operator', 'broker.route', '/broker/route'],
    ['loopback', 'broker.route', '/broker/route'],
    ['operator', 'forward', '/stripe/v1/charges'],
    ['loopback', 'forward', '/stripe/v1/charges'],
    ['route', 'forward', '/stripe/v1/charges'],
  ] as const)('what %s does at %s is recorded under that name', async (kind, endpoint, path) => {
    log.length = 0;
    await call(kind, endpoint);
    const entries = log.filter((r) => r.path === path);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.map((r) => r.caller)).toEqual(entries.map(() => kind));
  });

  const RUN = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const said = { agent: 'claude-code', project: 'My shop', run: RUN };
  it.each<[string, string, unknown, unknown]>([
    ['the person\'s command is taken at its word', 'operator', said, said],
    ['an agent with a token of its own is known by that, whatever it says', 'loopback', said, undefined],
    ['a line break or a control character stays out', 'operator', { agent: 'claude-code\nx', project: 'a\u001b[2Jb', run: RUN }, { run: RUN }],
    ['a long text stays out', 'operator', { agent: 'a'.repeat(33), project: 'p'.repeat(81), run: 'r'.repeat(36) }, undefined],
    ['other fields and other types stay out', 'operator', { agent: ['codex'], project: { a: 1 }, note: REAL_KEY }, undefined],
    ['something that is no object is nothing', 'operator', 'codex', undefined],
  ])('who a command says it runs for, in the log: %s', async (_what, kind, by, kept) => {
    for (const path of kind === 'operator' ? ['/broker/resolve', '/broker/route'] : ['/broker/resolve']) {
      log.length = 0;
      const init = { method: 'POST', headers: { 'Content-Type': 'application/json', ...(kind === 'loopback' ? { 'x-aquaman-token': TOKEN } : {}) }, body: JSON.stringify({ service: 'stripe', key: 'secret_key', by }) };
      const status = kind === 'operator' ? (await udsFetch(socketPath, path, init)).status : (await fetch(`http://${proxy.getLoopbackAddress()}${path}`, init)).status;
      expect(status).toBe(200);
      expect(log.map((r) => [r.caller, r.key, r.by])).toEqual([[kind, 'secret_key', kept]]);
    }
  });

  it('only the operator is told the process id and given the route token', async () => {
    for (const kind of LIVE_KINDS) {
      const health = JSON.parse((await call(kind, 'health')).body);
      expect('pid' in health, kind).toBe(kind === 'operator');
      expect((await call(kind, 'broker.route')).body.includes(routeToken), kind).toBe(kind === 'operator');
    }
  });
});

describe('the table itself', () => {
  const agent: Caller = { kind: 'agent', name: 'nightly' };

  it('gives a named agent forwarding and the health check, and nothing else', () => {
    expect(ENDPOINTS.filter((e) => mayCall(agent, e))).toEqual(['health', 'forward']);
  });

  it('gives a routed program forwarding and the health check, and nothing else', () => {
    expect(ENDPOINTS.filter((e) => mayCall({ kind: 'route' }, e))).toEqual(['health', 'forward']);
  });

  it('gives a caller with no token the health check alone', () => {
    expect(ENDPOINTS.filter((e) => mayCall({ kind: 'anonymous' }, e))).toEqual(['health']);
  });

  it.each(['broker.route', 'broker.request', 'service.consent', 'services.approve', 'vault.unlock', 'vault.lock', 'cache.drop'] as const)('%s is the operator\'s alone', (endpoint) => {
    expect(CALLER_KINDS.filter((kind) => mayCall(kind === 'agent' ? agent : { kind }, endpoint))).toEqual(['operator']);
  });

  it('writes an agent into a record by name', () => {
    expect(callerLabel(agent)).toBe('agent:nightly');
    expect(callerLabel({ kind: 'operator' })).toBe('operator');
  });

  it('reads anything that is not a named endpoint as a request to forward', () => {
    const paths = { consent: SERVICE_CONSENT_PATH, approve: SERVICE_APPROVE_PATH, unlock: VAULT_UNLOCK_PATH, lock: VAULT_LOCK_PATH };
    expect(endpointFor('/broker/resolve', 'GET', paths)).toBe('forward');
    expect(endpointFor('/broker/resolve/', 'POST', paths)).toBe('broker.resolve');
    expect(endpointFor('/_health?x=1', 'GET', paths)).toBe('forward');
    expect(endpointFor('/stripe/v1/charges', 'POST', paths)).toBe('forward');
  });
});
