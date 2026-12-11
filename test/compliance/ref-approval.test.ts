/**
 * Conformance: a value is handed out only for a reference a person approved.
 *
 * A reference is declared in config.yaml or projects.yaml, which any program
 * running as the user can write. The approval is a record in the vault,
 * written after a person agreed in the daemon's dialog. Each row below tries
 * to get a value without that, or to get more out of one approval than the
 * person was shown.
 *
 * The person is a scripted prompter here; the real dialogs live in
 * credential-prompt.ts. NIST SP 800-53 AC-3, AC-6, IA-5; OWASP Agentic ASI09.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as net from 'node:net';
import * as http from 'node:http';
import {
  createCredentialProxy,
  createBrokerScope,
  type CredentialProxy,
  type CredentialPrompter,
  type PromptResult,
  type RequestInfo,
} from 'aquaman-proxy';
import { MemoryStore, CachingStore } from 'aquaman-core';
import { RefApprovals } from '../../packages/proxy/src/core/credentials/ref-approvals.js';
import { REF_APPROVALS_KEY, RESERVED_SERVICE } from '../../packages/proxy/src/core/credentials/reserved.js';
import { createOpenShellDriverCore } from '../../packages/proxy/src/openshell/credential-driver.js';
import { CountingStore } from '../helpers/counting-store.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const VALUE = 'ghp_' + 'stored_and_declared_0123456789';
const LOOPBACK_TOKEN = 'aqm_lb_' + 'ref_approval_test_0123456789';

describe('a declared reference is handed out only once a person approved it', () => {
  let proxy: CredentialProxy;
  let memory: MemoryStore;
  let store: CountingStore;
  let socketPath: string;
  let asked: string[];
  let log: RequestInfo[];
  let port = 0;

  afterEach(async () => {
    if (proxy?.isRunning()) await proxy.stop();
    if (socketPath) cleanupSocket(socketPath);
  });

  async function start(opts: { answer?: PromptResult; declared?: string[]; loopback?: boolean } = {}) {
    memory = new MemoryStore();
    await memory.set('github', 'token', VALUE);
    await memory.set('gitlab', 'token', 'glpat-' + 'another_stored_value_01');
    store = new CountingStore(memory);
    asked = [];
    log = [];
    socketPath = tmpSocketPath();
    const prompter: CredentialPrompter = {
      async askValue(r) { asked.push(`value:${r.service}/${r.key}`); return opts.answer ?? { outcome: 'entered', value: 'typed' }; },
      async askApproval(r) { asked.push(`approval:${r.service}/${r.key}`); return opts.answer ?? { outcome: 'approved' }; },
    };
    if (opts.loopback) {
      port = await new Promise<number>((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
      });
    }
    const approvals = new RefApprovals(store);
    proxy = createCredentialProxy({
      socketPath,
      store,
      allowedServices: ['github'],
      // What a program can do on its own: write the declaration.
      broker: createBrokerScope({ projectsPath: '/nonexistent/projects.yaml', allowedRefs: opts.declared ?? ['aquaman://github/token', 'aquaman://gitlab/token'] }),
      refApprovals: approvals,
      credentialRequests: { prompter, declare: () => { /* already declared in these rows */ } },
      loopback: opts.loopback ? { port, token: LOOPBACK_TOKEN } : undefined,
      onRequest: (info) => { log.push(info); },
    });
    await proxy.start();
  }

  const post = (path: string, body: unknown) =>
    udsFetch(socketPath, path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const resolve = (service = 'github', key = 'token') => post('/broker/resolve', { service, key });
  const overLoopback = (path: string, body: unknown) => new Promise<{ status: number; body: string }>((done, fail) => {
    const payload = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'x-aquaman-token': LOOPBACK_TOKEN, 'Content-Length': Buffer.byteLength(payload) } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => done({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', fail);
    req.end(payload);
  });
  const record = async () => memory.get(RESERVED_SERVICE, REF_APPROVALS_KEY);

  it('a reference that is stored and declared, and that nobody approved, is refused with the step a person takes; its value is not read', async () => {
    await start();
    const res = await resolve();
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      error: 'aquaman://github/token is declared, and no person has approved handing it out',
      fix: 'A person runs once, on this machine: aquaman request aquaman://github/token',
      code: 'broker_ref_unapproved',
    });
    expect(res.body).not.toContain(VALUE);
    // One read, and it is the approval record: the reference's own item was not asked for.
    expect(store.gets).toBe(1);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ method: 'BROKER', statusCode: 404, error: 'broker_ref_unapproved: github/token' });
  });

  it('the refusal is the same over the loopback listener', async () => {
    await start({ loopback: true });
    const res = await overLoopback('/broker/resolve', { service: 'github', key: 'token' });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).code).toBe('broker_ref_unapproved');
    expect(res.body).not.toContain(VALUE);
  });

  it('asking does not raise a dialog: a host that calls a helper command cannot make the machine prompt', async () => {
    await start();
    for (let i = 0; i < 5; i++) await resolve();
    expect(asked).toEqual([]);
  });

  it('the availability answer says false for it and names it as waiting for a person', async () => {
    await start();
    const res = await post('/broker/available', { refs: [{ service: 'github', key: 'token' }, { service: 'stripe', key: 'secret_key' }] });
    const body = JSON.parse(res.body);
    expect(body.available).toEqual([false, false]);
    // Only the declared one is named: the answer says nothing about a reference out of scope.
    expect(body.unapproved).toEqual(['aquaman://github/token']);
    expect(body.approve).toContain('aquaman request aquaman://github/token');
    expect(res.body).not.toContain('stripe');
  });

  it('a person who agrees in the dialog approves that name, until it is revoked', async () => {
    await start();
    const asking = await post('/broker/request', { service: 'github', key: 'token' });
    expect(JSON.parse(asking.body)).toEqual({ status: 'approved', ref: 'aquaman://github/token' });
    expect(asked).toEqual(['approval:github/token']);
    expect(JSON.parse((await record())!)).toEqual({ v: 1, refs: ['github/token'] });

    const res = await resolve();
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).value).toBe(VALUE);
    // Asked once: the next request finds it ready.
    expect(JSON.parse((await post('/broker/request', { service: 'github', key: 'token' })).body).status).toBe('ready');
    expect(asked).toHaveLength(1);

    expect(await new RefApprovals(store).revoke('github', 'token')).toBe(true);
    expect((await resolve()).status).toBe(404);
  });

  it('an approval is for the name the person saw: another declared reference stays refused', async () => {
    await start();
    await post('/broker/request', { service: 'github', key: 'token' });
    expect((await resolve('github', 'token')).status).toBe(200);
    const other = await resolve('gitlab', 'token');
    expect(other.status).toBe(404);
    expect(JSON.parse(other.body).code).toBe('broker_ref_unapproved');
  });

  it.each([
    ['says no', { outcome: 'declined' } as PromptResult],
    ['does not answer', { outcome: 'timeout' } as PromptResult],
    ['cannot be shown a dialog', { outcome: 'unavailable', reason: 'no desktop session' } as PromptResult],
  ])('a person who %s approves nothing', async (_name, answer) => {
    await start({ answer });
    await post('/broker/request', { service: 'github', key: 'token' });
    expect(await record()).toBeNull();
    expect((await resolve()).status).toBe(404);
  });

  it('a request for a binding through the proxy records the approval of a route, which never makes the value available', async () => {
    await start({ declared: [] });
    const res = await post('/broker/request', { service: 'github', key: 'token', routed: true });
    expect(JSON.parse(res.body).status).toBe('approved');
    expect(JSON.parse((await record())!)).toEqual({ v: 1, refs: [], routes: ['github/token'] });
    expect((await resolve()).status).toBe(404);
    // Declared afterwards by any program: still not handed out, and a person is asked for the wider approval.
    await proxy.stop();
    const approvals = new RefApprovals(memory);
    expect(await approvals.has('github', 'token')).toBe(false);
    expect(await approvals.hasRoute('github', 'token')).toBe(true);
    // The wider approval covers a route; revoking removes both.
    await approvals.approve('gitlab', 'token');
    expect(await approvals.hasRoute('gitlab', 'token')).toBe(true);
    expect(await approvals.revoke('github', 'token')).toBe(true);
    expect(await approvals.hasRoute('github', 'token')).toBe(false);
  });

  it.each([
    ['routes as a map', '{"v":1,"refs":[],"routes":{"github/token":true}}'],
    ['routes without the list of references', '{"v":1,"routes":["github/token"]}'],
    ['another version', '{"v":2,"refs":[],"routes":["github/token"]}'],
  ])('a record with %s approves no route', async (_name, text) => {
    const vault = new MemoryStore();
    await vault.set(RESERVED_SERVICE, REF_APPROVALS_KEY, text);
    expect(await new RefApprovals(vault).hasRoute('github', 'token')).toBe(false);
  });

  it.each([
    ['text that is not JSON', 'github/token'],
    ['a list', '["github/token"]'],
    ['another version', '{"v":2,"refs":["github/token"]}'],
    ['names as a map', '{"v":1,"refs":{"github/token":true}}'],
    ['a name that is not text', '{"v":1,"refs":[["github/token"]]}'],
    ['the reference with its scheme', '{"v":1,"refs":["aquaman://github/token "]}'],
  ])('a record that is %s approves nothing', async (_name, text) => {
    await start();
    await memory.set(RESERVED_SERVICE, REF_APPROVALS_KEY, text);
    expect((await resolve()).status).toBe(404);
  });

  it('the record cannot be reached as a reference: not resolved, not asked for, not declared', async () => {
    await start({ declared: [`aquaman://${RESERVED_SERVICE}/${REF_APPROVALS_KEY}`] });
    await memory.set(RESERVED_SERVICE, REF_APPROVALS_KEY, '{"v":1,"refs":[]}');
    expect((await resolve(RESERVED_SERVICE, REF_APPROVALS_KEY)).status).toBe(404);
    const asking = await post('/broker/request', { service: RESERVED_SERVICE, key: REF_APPROVALS_KEY });
    expect(asking.status).toBe(404);
    expect(asked).toEqual([]);
  });

  it('the OpenShell driver refuses a declared reference nobody approved, at create time and at resolve', async () => {
    await start();
    const approvals = new RefApprovals(store);
    const core = createOpenShellDriverCore({
      store,
      scope: createBrokerScope({ projectsPath: '/nonexistent/projects.yaml', allowedRefs: ['aquaman://github/token'] }),
      approved: (service, key) => approvals.has(service, key),
      version: 'test',
    });
    await expect(core.store({ provider: 'p', value: 'aquaman://github/token', credential_key: 'K', object_id: 'o' }))
      .rejects.toThrow(/no person has approved handing out aquaman:\/\/github\/token\. Fix: aquaman request aquaman:\/\/github\/token/);
    await approvals.approve('github', 'token');
    const made = await core.store({ provider: 'p', value: 'aquaman://github/token', credential_key: 'K', object_id: 'o' });
    expect(await core.resolve([{ request_id: 'r', handle: made.handle }])).toEqual([{ request_id: 'r', value: VALUE }]);
    await approvals.revoke('github', 'token');
    await expect(core.resolve([{ request_id: 'r', handle: made.handle }])).rejects.toThrow(/no person has approved/);
  });

  // A value the gateway handed to aquaman to keep (not a reference) is
  // expected to go back to that gateway only: a Resolve with its handle from
  // anywhere else is refused.
  it.fails('open: a value OpenShell stored through the driver is handed only to the gateway that stored it', async () => {
    await start();
    const core = createOpenShellDriverCore({ store, scope: createBrokerScope({ projectsPath: '/nonexistent/projects.yaml', allowedRefs: [] }), approved: async () => false, version: 'test' });
    const made = await core.store({ provider: 'p', value: 'sk-' + 'pasted-into-openshell-0123', credential_key: 'K', object_id: 'o' });
    // A Resolve that did not come from the gateway that stored the value.
    await expect(core.resolve([{ request_id: 'r', handle: made.handle }])).rejects.toThrow();
  });

  // Not yet met, as for link approvals (the last row): the record counts only
  // when aquaman wrote it after a dialog.
  describe('with the daemon\'s cache in front of the vault', () => {
    const TTL_SECONDS = 900;
    const record = async (vault: MemoryStore) => JSON.parse((await vault.get(RESERVED_SERVICE, REF_APPROVALS_KEY)) ?? 'null');

    it('an approval another process revoked is not written back when the daemon records the next one', async () => {
      const vault = new MemoryStore();
      const inDaemon = new RefApprovals(new CachingStore(vault, TTL_SECONDS));
      await inDaemon.approve('github', 'token');
      expect(await inDaemon.has('github', 'token')).toBe(true); // now in the daemon's cache
      // `aquaman broker revoke` runs in its own process, on the vault.
      expect(await new RefApprovals(vault).revoke('github', 'token')).toBe(true);
      await inDaemon.approve('stripe', 'secret_key');
      expect(await record(vault)).toEqual({ v: 1, refs: ['stripe/secret_key'] });
      expect(await inDaemon.has('github', 'token')).toBe(false);
    });

    it('a revoke in the daemon starts from the vault too, and does not drop an approval another process wrote', async () => {
      const vault = new MemoryStore();
      const inDaemon = new RefApprovals(new CachingStore(vault, TTL_SECONDS));
      await inDaemon.approve('github', 'token');
      await inDaemon.has('github', 'token');
      await new RefApprovals(vault).approve('stripe', 'secret_key');
      await inDaemon.revoke('github', 'token');
      expect(await record(vault)).toEqual({ v: 1, refs: ['stripe/secret_key'] });
    });

    it('while no record exists, refusing does not read the vault again on every request: once, for as long as a value would be kept', async () => {
      vi.useFakeTimers();
      try {
        const counting = new CountingStore(new MemoryStore());
        const inDaemon = new RefApprovals(new CachingStore(counting, TTL_SECONDS));
        for (let i = 0; i < 20; i++) {
          expect(await inDaemon.has('github', 'token')).toBe(false);
          vi.advanceTimersByTime(30_000);
        }
        expect(counting.gets).toBe(1);
        // The first approval is seen at once, and so is the record once the time is up.
        await inDaemon.approve('github', 'token');
        expect(await inDaemon.has('github', 'token')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('an ordinary missing reference is still asked for again after seconds, not after the whole time', async () => {
      vi.useFakeTimers();
      try {
        const counting = new CountingStore(new MemoryStore());
        const cached = new CachingStore(counting, TTL_SECONDS);
        expect(await cached.get('github', 'token')).toBeNull();
        vi.advanceTimersByTime(6000);
        expect(await cached.get('github', 'token')).toBeNull();
        expect(counting.gets).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.fails('open: a reference counts as approved only on a record aquaman wrote after a dialog', async () => {
    await start();
    await memory.set(RESERVED_SERVICE, REF_APPROVALS_KEY, JSON.stringify({ v: 1, refs: ['github/token'] }));
    expect((await resolve()).status).toBe(404);
  });
});
