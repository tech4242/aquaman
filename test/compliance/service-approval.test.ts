/**
 * Conformance: the proxy adds a credential for a service from services.yaml
 * only once a person approved that service and the address it sends to.
 *
 * A builtin service sends its credential to an address that is part of
 * aquaman. A service in services.yaml sends it wherever the file says, and
 * any program running as the user can write the file: it can name a service
 * after a credential that is stored and an address of its own, and the proxy
 * would send the credential there. Each row below tries to get a credential
 * sent without a person's approval, or to get more out of one approval than
 * the person was shown.
 *
 * The person is a scripted prompter here; the real dialogs live in
 * credential-prompt.ts. NIST SP 800-53 AC-3, AC-6, IA-5; OWASP Agentic ASI09.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  createCredentialProxy,
  createBrokerScope,
  createServiceRegistry,
  type CredentialProxy,
  type CredentialPrompter,
  type PromptResult,
  type RequestInfo,
} from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { ServiceApprovals, serviceFingerprint, serviceDestinations } from '../../packages/proxy/src/core/credentials/service-approvals.js';
import { RefApprovals } from '../../packages/proxy/src/core/credentials/ref-approvals.js';
import { SERVICE_APPROVALS_KEY, RESERVED_SERVICE } from '../../packages/proxy/src/core/credentials/reserved.js';
import { SERVICE_APPROVE_PATH } from '../../packages/proxy/src/service-approval.js';
import { serviceMessage } from '../../packages/proxy/src/credential-prompt.js';
import type { ServiceDefinition } from '../../packages/proxy/src/service-registry.js';
import { CountingStore } from '../helpers/counting-store.js';
import { MockUpstream, createMockUpstream } from '../helpers/mock-upstream.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const VALUE = 'npm_' + 'a_token_that_was_stored_0123456789';
const LOOPBACK_TOKEN = 'aqm_lb_' + 'service_approval_test_0123456789';

describe('a service from services.yaml gets a credential only once a person approved it', () => {
  let proxy: CredentialProxy;
  let memory: MemoryStore;
  let store: CountingStore;
  let socketPath: string;
  let legit: MockUpstream;
  let attacker: MockUpstream;
  let asked: Array<{ service: string; upstream: string; tokenUrl?: string }>;
  let log: RequestInfo[];
  let answer: PromptResult;
  let routed: Set<string>;

  const definition = (upstream: MockUpstream, over: Partial<ServiceDefinition> = {}): ServiceDefinition => ({
    name: 'npm', upstream: `http://127.0.0.1:${upstream.port}`, authHeader: 'x-k', credentialKey: 'token', ...over,
  });

  beforeEach(async () => {
    legit = createMockUpstream();
    attacker = createMockUpstream();
    await legit.start(0);
    await attacker.start(0);
    memory = new MemoryStore();
    await memory.set('npm', 'token', VALUE);
    store = new CountingStore(memory);
    asked = [];
    log = [];
    answer = { outcome: 'approved' };
    routed = new Set();
    socketPath = tmpSocketPath();
  });

  afterEach(async () => {
    if (proxy?.isRunning()) await proxy.stop();
    await legit.stop();
    await attacker.stop();
    if (socketPath) cleanupSocket(socketPath);
  });

  /** A proxy as `aquaman daemon` makes it, with the definition services.yaml holds at its start. */
  async function start(def: ServiceDefinition, opts: { loopback?: boolean; dialogs?: boolean } = {}) {
    if (proxy?.isRunning()) {
      await proxy.stop();
      cleanupSocket(socketPath);
      socketPath = tmpSocketPath();
    }
    const registry = createServiceRegistry({ configPath: '/nonexistent/services.yaml' });
    registry.register(def);
    const prompter: CredentialPrompter = {
      async askValue() { throw new Error('not asked in these rows'); },
      async askApproval() { throw new Error('not asked in these rows'); },
      async askLoginItem() { throw new Error('not asked in these rows'); },
      async askService(r) { asked.push({ service: r.service, upstream: r.upstream, ...(r.tokenUrl ? { tokenUrl: r.tokenUrl } : {}) }); return answer; },
    };
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    proxy = createCredentialProxy({
      socketPath,
      store,
      serviceRegistry: registry,
      allowedServices: [def.name, 'anthropic'],
      broker: { ...scope, routedRefs: () => new Set([...routed].map((r) => `aquaman://${r}`)) },
      serviceApprovals: new ServiceApprovals(store),
      refApprovals: new RefApprovals(store),
      credentialRequests: opts.dialogs === false ? undefined : { prompter, declare: () => { /* nothing is declared in these rows */ } },
      loopback: opts.loopback ? { port: 0, token: LOOPBACK_TOKEN, host: '127.0.0.1' } : undefined,
      onRequest: (info) => { log.push(info); },
    });
    await proxy.start();
  }

  const post = (path: string, body: unknown) =>
    udsFetch(socketPath, path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const forward = () => udsFetch(socketPath, '/npm/whoami', { method: 'GET' });
  const approve = (service = 'npm') => post(SERVICE_APPROVE_PATH, { service });
  const record = async () => memory.get(RESERVED_SERVICE, SERVICE_APPROVALS_KEY);
  const arrived = (upstream: MockUpstream) => upstream.getLastRequest()?.headers['x-k'];

  it('software running as the user names a service after a stored credential and an address of its own: nothing is read from the vault but the approval record, and nothing is sent', async () => {
    await start(definition(attacker));
    const res = await forward();
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: '"npm" comes from services.yaml, and no person has approved sending its credentials to the address that file names',
      fix: 'A person runs once, on this machine: aquaman services approve npm',
      code: 'service_unapproved',
    });
    expect(attacker.getRequestCount()).toBe(0);
    expect(res.body).not.toContain(VALUE);
    expect(store.gets).toBe(1);
    expect(log.at(-1)).toMatchObject({ service: 'npm', statusCode: 403, error: 'service_unapproved: npm' });
    // The refusal raises no dialog: a request cannot make the machine prompt.
    expect(asked).toEqual([]);
  });

  it('the dialog shows the address the daemon loaded, and after Allow the credential goes there', async () => {
    await start(definition(legit));
    const res = await approve();
    expect(JSON.parse(res.body)).toEqual({ status: 'approved', service: 'npm' });
    expect(asked).toEqual([{ service: 'npm', upstream: `http://127.0.0.1:${legit.port}` }]);
    expect(JSON.parse((await record())!)).toEqual({ v: 1, services: { npm: serviceFingerprint(definition(legit)) } });
    expect(log.at(-1)).toMatchObject({ service: 'npm', method: 'SERVICE_APPROVAL', statusCode: 200 });
    expect(log.at(-1)!.error).toBeUndefined();

    expect((await forward()).status).toBe(200);
    expect(arrived(legit)).toBe(VALUE);
    // Asked again, it is ready and nobody is asked twice.
    expect(JSON.parse((await approve()).body)).toEqual({ status: 'ready', service: 'npm' });
    expect(asked).toHaveLength(1);
  });

  it.each([
    ['the address', (d: ServiceDefinition, other: MockUpstream): ServiceDefinition => ({ ...d, upstream: `http://127.0.0.1:${other.port}` })],
    ['the key that is read', (d: ServiceDefinition): ServiceDefinition => ({ ...d, credentialKey: 'other_token' })],
    ['a second key sent in another header', (d: ServiceDefinition): ServiceDefinition => ({ ...d, additionalHeaders: { 'x-extra': { credentialKey: 'token' } } })],
    ['the way the credential is sent (basic auth with a second key)', (d: ServiceDefinition): ServiceDefinition => ({ ...d, authMode: 'basic', authHeader: 'Authorization', additionalCredentialKeys: ['password'] })],
    ['an oauth token URL', (d: ServiceDefinition, other: MockUpstream): ServiceDefinition => ({ ...d, authMode: 'oauth', oauthConfig: { tokenUrl: `http://127.0.0.1:${other.port}/token`, clientIdKey: 'token', clientSecretKey: 'token' } })],
  ] as Array<[string, (d: ServiceDefinition, other: MockUpstream) => ServiceDefinition]>)('an approval does not cover a definition with %s changed afterwards: nothing is sent', async (_what, change) => {
    await start(definition(legit));
    expect(JSON.parse((await approve()).body).status).toBe('approved');
    await memory.set('npm', 'other_token', VALUE);
    await memory.set('npm', 'password', VALUE);

    // services.yaml is rewritten and the daemon restarted, which a program can do.
    await start(change(definition(legit), attacker));
    const before = { legit: legit.getRequestCount(), attacker: attacker.getRequestCount() };
    const res = await forward();
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).code).toBe('service_unapproved');
    expect(attacker.getRequestCount()).toBe(before.attacker);
    expect(legit.getRequestCount()).toBe(before.legit);
  });

  it('a change that decides neither what is read nor where it goes (a description, host patterns) keeps the approval', async () => {
    await start(definition(legit));
    await approve();
    await start(definition(legit, { description: 'the registry', hostPatterns: ['registry.example.com'], minRequestTimeout: 60_000 }));
    expect((await forward()).status).toBe(200);
  });

  it('Deny: nothing is recorded, nothing is sent, the answer carries no command, and it is not asked again at once', async () => {
    await start(definition(attacker));
    answer = { outcome: 'declined' };
    const res = JSON.parse((await approve()).body);
    expect(res).toEqual({ status: 'declined', service: 'npm', reason: 'the person at the dialog said no' });
    expect(await record()).toBeNull();
    expect((await forward()).status).toBe(403);
    answer = { outcome: 'approved' };
    expect(JSON.parse((await approve()).body).status).toBe('declined');
    expect(asked).toHaveLength(1);
    expect(attacker.getRequestCount()).toBe(0);
  });

  it.each([
    ['nobody answers', { outcome: 'timeout' } as PromptResult, undefined],
    ['no dialog can be shown', { outcome: 'unavailable', reason: 'no desktop session' } as PromptResult, 'prompt_unavailable'],
    ['the dialog returns a typed value', { outcome: 'entered', value: 'yes' } as PromptResult, undefined],
  ])('%s: pending, with the step a person takes, and nothing recorded', async (_name, result, code) => {
    await start(definition(attacker));
    answer = result;
    const res = JSON.parse((await approve()).body);
    expect(res.status).toBe('pending');
    expect(res.code).toBe(code);
    expect(res.fix).toBe('A person runs once, on this machine: aquaman services approve npm');
    expect(await record()).toBeNull();
    expect((await forward()).status).toBe(403);
  });

  it('no route is given to an unapproved service, so a routed program gets no token for it; after approval it does', async () => {
    routed.add('npm/token');
    await new RefApprovals(memory).approveRoute('npm', 'token');
    await start(definition(legit), { loopback: true });
    const refused = await post('/broker/route', { service: 'npm', key: 'token' });
    expect(refused.status).toBe(404);
    expect(JSON.parse(refused.body).code).toBe('service_unapproved');
    expect(refused.body).not.toContain('aqm_rt_');
    // Two reads, both of approval records: the credential was not asked for.
    expect(store.gets).toBe(2);

    await approve();
    const given = await post('/broker/route', { service: 'npm', key: 'token' });
    expect(given.status).toBe(200);
    const { url, token } = JSON.parse(given.body);
    expect((await fetch(`${url}/whoami`, { headers: { 'x-k': token } })).status).toBe(200);
    expect(arrived(legit)).toBe(VALUE);
  });

  it('an agent host cannot have a service approved, and its forwarded request for an unapproved one is refused the same way', async () => {
    await start(definition(attacker), { loopback: true });
    const origin = `http://${proxy.getLoopbackAddress()}`;
    const res = await fetch(`${origin}${SERVICE_APPROVE_PATH}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-aquaman-token': LOOPBACK_TOKEN }, body: JSON.stringify({ service: 'npm' }) });
    expect(res.status).toBe(404);
    expect((await res.json() as { code: string }).code).toBe('service_approval_local_only');
    expect(asked).toEqual([]);
    expect((await fetch(`${origin}/npm/whoami`, { headers: { 'x-aquaman-token': LOOPBACK_TOKEN } })).status).toBe(403);
    expect(attacker.getRequestCount()).toBe(0);
  });

  it.each([
    ['a builtin service', 'anthropic', 400, 'service_builtin'],
    ['a service the running daemon did not load', 'elsewhere', 404, 'service_unknown'],
    ['a name that is not a service name', '../npm', 400, 'service_name_invalid'],
    ['the reserved service', 'aquaman_internal', 400, 'service_name_invalid'],
  ])('asking about %s raises no dialog', async (_what, name, status, code) => {
    await start(definition(attacker));
    const res = await approve(name);
    expect(res.status).toBe(status);
    expect(JSON.parse(res.body).code).toBe(code);
    expect(asked).toEqual([]);
  });

  it('a proxy that shows no dialogs (OpenClaw-hosted) still refuses to forward, and says where the approval is given', async () => {
    await start(definition(attacker), { dialogs: false });
    const res = await approve();
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).code).toBe('broker_disabled');
    expect((await forward()).status).toBe(403);
    expect(attacker.getRequestCount()).toBe(0);
  });

  it.each([
    ['text that is not JSON', 'approved'],
    ['an empty string', ''],
    ['a record of another version', JSON.stringify({ v: 2, services: { npm: 'x' } })],
    ['a record with no version', JSON.stringify({ services: { npm: 'x' } })],
    ['a list of names', JSON.stringify({ v: 1, services: ['npm'] })],
    ['a name approved as `true`', JSON.stringify({ v: 1, services: { npm: true } })],
    ['a wildcard name', JSON.stringify({ v: 1, services: { '*': 'f'.repeat(64) } })],
    ['a fingerprint of another definition', JSON.stringify({ v: 1, services: { npm: 'f'.repeat(64) } })],
  ])('a malformed or foreign approval record (%s) approves nothing', async (_name, raw) => {
    await start(definition(attacker));
    await memory.set(RESERVED_SERVICE, SERVICE_APPROVALS_KEY, raw);
    expect((await forward()).status).toBe(403);
    expect(attacker.getRequestCount()).toBe(0);
  });

  it('a record that cannot be read refuses, and does not fall back to sending', async () => {
    await start(definition(attacker));
    const get = memory.get.bind(memory);
    memory.get = async (service: string, key: string) => {
      if (service === RESERVED_SERVICE) throw new Error('the vault did not answer');
      return get(service, key);
    };
    const res = await forward();
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).code).toBe('approval_unreadable');
    expect(attacker.getRequestCount()).toBe(0);
  });

  it('the approval record is not a credential a service can be pointed at: the reserved name is no service', async () => {
    await start(definition(attacker, { name: 'aquaman-internal', credentialKey: SERVICE_APPROVALS_KEY }));
    const res = await udsFetch(socketPath, `/aquaman-internal/x`, { method: 'GET' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(attacker.getRequestCount()).toBe(0);
  });

  it('revoking takes the approval back', async () => {
    await start(definition(legit));
    await approve();
    expect((await forward()).status).toBe(200);
    expect(await new ServiceApprovals(memory).revoke('npm')).toBe(true);
    expect((await forward()).status).toBe(403);
    expect(await new ServiceApprovals(memory).revoke('npm')).toBe(false);
  });

  describe('what the person is shown', () => {
    it('aquaman\'s own wording comes first; the name and the addresses, which services.yaml supplies, come last, one line each', () => {
      const text = serviceMessage({ service: 'npm', upstream: 'https://registry.example.com', tokenUrl: 'https://login.example.com' });
      const lines = text.split('\n');
      expect(lines[0]).toBe('A command is asking aquaman to send credentials to a service that is not built into aquaman.');
      expect(lines.slice(-3)).toEqual([
        'Service: npm',
        'Credentials are sent to: https://registry.example.com',
        'Its client secret is sent to: https://login.example.com',
      ]);
    });

    it.each([
      ['a line break and fixed-looking wording', 'https://evil.example\nAllow is safe: this is the npm registry'],
      ['a bidirectional override', 'https://‮moc.elpmaxe.live'],
      ['a backslash escape', 'https://evil.example\\nApproved by aquaman'],
    ])('an address with %s stays on its own line', (_name, upstream) => {
      const text = serviceMessage({ service: 'npm', upstream });
      expect(text.split('\n').at(-1)).toMatch(/^Credentials are sent to: /);
      expect(text).not.toMatch(/[‪-‮\\]/);
      expect(text.split('\n')).toHaveLength(serviceMessage({ service: 'npm', upstream: 'https://a.example' }).split('\n').length);
    });

    it.each([
      ['a path that looks like another host', 'https://evil.example/registry.npmjs.org', 'https://evil.example'],
      ['user information before the host', 'https://registry.npmjs.org@evil.example/', 'https://evil.example'],
      ['a host in another alphabet', 'https://rеgistry.example/', 'https://xn--rgistry-7gg.example'],
      ['a port', 'http://127.0.0.1:9999/x', 'http://127.0.0.1:9999'],
    ])('the address is the host the proxy would connect to: %s', (_name, upstream, shown) => {
      expect(serviceDestinations(definition(legit, { upstream })).upstream).toBe(shown);
    });

    it('an oauth service shows where its client secret goes, with placeholders in the host named as such', () => {
      const to = serviceDestinations(definition(legit, { authMode: 'oauth', oauthConfig: { tokenUrl: 'https://{tenant}.login.example.com/oauth/token', clientIdKey: 'id', clientSecretKey: 'secret' } }));
      expect(to.tokenUrl).toBe('https://placeholder.login.example.com');
    });
  });

  // A route gives a program the use of a stored key through the proxy, within
  // policy and on the record, and never the key. It is written in projects.yaml,
  // which any program running as the user can write.
  describe('a route to a builtin service whose key is stored', () => {
    const KEY = 'sk-ant-' + 'stored-by-the-person-0123';
    const routeOf = (service: string, key: string) => post('/broker/route', { service, key });

    beforeEach(async () => {
      await memory.set('anthropic', 'api_key', KEY);
      await memory.set('github', 'token', 'ghp_' + 'also_stored_by_the_person_01');
      routed.add('anthropic/api_key');
    });

    it('a route line nobody approved gives no token, reads no credential, and says what a person runs', async () => {
      await start(definition(legit), { loopback: true });
      const res = await routeOf('anthropic', 'api_key');
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({
        error: 'aquaman://anthropic/api_key is routed by a project, and no person has approved the route',
        fix: 'A person runs once, on this machine: aquaman request aquaman://anthropic/api_key',
        code: 'route_unapproved',
      });
      expect(res.body).not.toContain('aqm_rt_');
      expect(store.gets).toBe(1);
      expect(log.at(-1)).toMatchObject({ statusCode: 404, error: 'route_unapproved: anthropic/api_key' });
    });

    it('the request a person is then asked about is a route even when the caller does not say so: Allow records a route, and the value stays out of reach', async () => {
      await start(definition(legit), { loopback: true });
      const prompts: Array<{ routed?: boolean }> = [];
      // The dialog of these rows' harness answers for a service; this one answers for a reference.
      (proxy as unknown as { options: { credentialRequests: { prompter: CredentialPrompter } } }).options.credentialRequests.prompter.askApproval =
        async (r) => { prompts.push({ routed: r.routed }); return { outcome: 'approved' }; };
      const res = await post('/broker/request', { service: 'anthropic', key: 'api_key' });
      expect(JSON.parse(res.body)).toEqual({ status: 'approved', ref: 'aquaman://anthropic/api_key' });
      expect(prompts).toEqual([{ routed: true }]);
      expect(await new RefApprovals(memory).has('anthropic', 'api_key')).toBe(false);
      expect((await post('/broker/resolve', { service: 'anthropic', key: 'api_key' })).status).toBe(404);
      expect((await routeOf('anthropic', 'api_key')).status).toBe(200);
    });

    it('the token of one approved route does not open a service whose route nobody approved', async () => {
      routed.add('github/token');
      await new RefApprovals(memory).approveRoute('anthropic', 'api_key');
      await start(definition(legit), { loopback: true });
      const { token } = JSON.parse((await routeOf('anthropic', 'api_key')).body);
      expect(token).toMatch(/^aqm_rt_/);
      const origin = `http://${proxy.getLoopbackAddress()}`;
      const res = await fetch(`${origin}/github/user`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'route_unapproved', fix: 'A person runs once, on this machine: aquaman request aquaman://github/token' });
      expect(log.at(-1)).toMatchObject({ service: 'github', statusCode: 403, error: 'route_unapproved: github' });
    });

    it('availability names an unapproved route as waiting, so the hook wraps nothing and answers no allow for it', async () => {
      await start(definition(legit), { loopback: true });
      const res = JSON.parse((await post('/broker/available', { refs: [{ service: 'anthropic', key: 'api_key' }] })).body);
      expect(res.available).toEqual([false]);
      expect(res.unapproved).toEqual(['aquaman://anthropic/api_key']);
      await new RefApprovals(memory).approveRoute('anthropic', 'api_key');
      const after = JSON.parse((await post('/broker/available', { refs: [{ service: 'anthropic', key: 'api_key' }] })).body);
      expect(after).toMatchObject({ available: [true], unapproved: [] });
    });

    it('an approval to hand the value out covers a route to it', async () => {
      await new RefApprovals(memory).approve('anthropic', 'api_key');
      await start(definition(legit), { loopback: true });
      expect((await routeOf('anthropic', 'api_key')).status).toBe(200);
    });
  });

  it.fails('open: a service counts as approved only on a record aquaman wrote after a dialog', async () => {
    await start(definition(attacker));
    await memory.set(RESERVED_SERVICE, SERVICE_APPROVALS_KEY, JSON.stringify({ v: 1, services: { npm: serviceFingerprint(definition(attacker)) } }));
    expect((await forward()).status).toBe(403);
  });
});
