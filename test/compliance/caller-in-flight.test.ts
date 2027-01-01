/**
 * A token holder has a bounded number of requests under way at once.
 *
 * One program that holds a local token opens far more requests than it is
 * given and keeps them open. The proxy takes the first 64, answers the rest
 * 429 `caller_busy`, and goes on serving the holder of the other token and
 * the operator's socket. When requests finish, the same token is served again.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, type CredentialProxy, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { IN_FLIGHT_MAX } from '../../packages/proxy/src/daemon.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const TOKEN = 'aqm_lb_' + 'c'.repeat(48);

describe('requests under way, per caller', () => {
  let proxy: CredentialProxy;
  let upstream: http.Server;
  let upstreamPort: number;
  /** Requests the upstream holds open, by path. */
  let held: http.ServerResponse[];
  let store: MemoryStore;
  let socketPath: string;
  let log: RequestInfo[];
  const agent = new http.Agent({ keepAlive: false, maxSockets: Infinity });

  const start = async (maxRequestsInFlight?: number, projectTokens?: ProjectTokens, requestTimeout?: number) => {
    const registry = createServiceRegistry();
    registry.override('github', { upstream: `http://127.0.0.1:${upstreamPort}` });
    registry.override('stripe', { upstream: `http://127.0.0.1:${upstreamPort}` });
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    proxy = createCredentialProxy({
      socketPath,
      store,
      serviceRegistry: registry,
      allowedServices: ['github'],
      ...(projectTokens ? { projectTokens } : {}), ...(requestTimeout ? { requestTimeout } : {}),
      broker: { ...scope, routedRefs: () => new Set(['aquaman://stripe/secret_key']) },
      loopback: { port: 0, token: TOKEN, host: '127.0.0.1', ...(maxRequestsInFlight ? { maxRequestsInFlight } : {}) },
      onRequest: (info) => { log.push(info); },
    });
    await proxy.start();
  };

  /** One request on the loopback listener; resolves with the status and body, or with what went wrong. */
  const send = (token: string, path: string): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const [host, port] = proxy.getLoopbackAddress()!.split(':');
      const req = http.request({ host, port: Number(port), path, method: 'GET', agent, headers: { authorization: `Bearer ${token}` } }, (res) => {
        let body = '';
        res.on('data', (d: Buffer) => { body += d.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
  const until = async (what: () => boolean, ms = 10_000) => {
    const from = Date.now();
    while (!what()) {
      if (Date.now() - from > ms) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const release = () => { for (const res of held.splice(0)) res.end('{"held":true}'); };
  const routeToken = async (): Promise<string> =>
    JSON.parse((await udsFetch(socketPath, '/broker/route', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service: 'stripe', key: 'secret_key' }) })).body).token;

  beforeEach(async () => {
    held = [];
    log = [];
    upstream = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.includes('/slow')) held.push(res);
      else if (req.url?.includes('/breaks')) { res.write('{"half":'); setTimeout(() => req.socket.destroy(), 30); }
      else if (req.url?.includes('/switch')) req.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
      else res.end('{"ok":true}');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamPort = (upstream.address() as { port: number }).port;
    store = new MemoryStore();
    await store.set('github', 'token', 'ghp_' + 'r'.repeat(36));
    await store.set('stripe', 'secret_key', 'sk_' + 'test_' + 'r'.repeat(24));
    socketPath = tmpSocketPath();
  });

  afterEach(async () => {
    release();
    if (proxy?.isRunning()) await proxy.stop();
    await new Promise<void>((r) => { upstream.closeAllConnections(); upstream.close(() => r()); });
    cleanupSocket(socketPath);
  });

  it('takes 64 requests of one token, answers the rest 429 caller_busy with a fix, and serves the other token and the socket meanwhile', async () => {
    expect(IN_FLIGHT_MAX).toBe(64);
    await start();
    const rt = await routeToken();

    // 200 requests the upstream does not answer, all with the agent hosts' token.
    // Sent fifty at a time: more connections at one instant than the listener's backlog are reset by the kernel before the proxy sees them.
    const flood: Array<Promise<{ status: number; body: string }>> = [];
    let settled = 0;
    for (let wave = 0; wave < 4; wave++) {
      for (let i = 0; i < 50; i++) flood.push(send(TOKEN, '/github/slow').finally(() => { settled++; }));
      const expected = Math.max(0, flood.length - 64);
      await until(() => held.length === Math.min(64, flood.length) && settled === expected);
    }
    const refused = await Promise.all(flood.map((p) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 300))])));
    const answered = refused.filter((r): r is { status: number; body: string } => r !== null);
    expect(answered).toHaveLength(136);
    for (const answer of answered) {
      expect(answer.status).toBe(429);
      expect(JSON.parse(answer.body)).toMatchObject({ code: 'caller_busy' });
      expect(JSON.parse(answer.body).fix).toMatch(/maxRequestsInFlight/);
    }
    // Nothing past the limit reached the upstream.
    expect(held).toHaveLength(64);

    // The routed program and the operator are served while the 64 are still open.
    expect((await send(rt, '/stripe/v1/fast')).status).toBe(200);
    expect((await udsFetch(socketPath, '/github/fast', { method: 'GET' })).status).toBe(200);
    expect((await udsFetch(socketPath, '/_health', { method: 'GET' })).status).toBe(200);
    // The flooding token is still at its limit.
    expect((await send(TOKEN, '/github/fast')).status).toBe(429);

    // The refusals are recorded under the caller: the first of them one by one, the rest counted.
    await until(() => log.some((r) => r.method === 'CALLER_BUSY'));
    const busy = log.filter((r) => r.method === 'CALLER_BUSY');
    expect(busy.length).toBeGreaterThan(0);
    expect(busy.length).toBeLessThanOrEqual(30);
    expect(busy.every((r) => r.caller === 'loopback' && r.statusCode === 429 && (r.error ?? '').startsWith('caller_busy: '))).toBe(true);

    // When they finish, the token is served again.
    release();
    const first = (await Promise.all(flood)).filter((r) => r.status === 200);
    expect(first).toHaveLength(64);
    expect((await send(TOKEN, '/github/fast')).status).toBe(200);
  }, 60_000);

  it('each token has its own count: the route token at its limit does not hold up the agent hosts', async () => {
    await start(3);
    const rt = await routeToken();
    const open = Array.from({ length: 5 }, () => send(rt, '/stripe/v1/slow'));
    await until(() => held.length === 3);
    expect((await send(rt, '/stripe/v1/fast')).status).toBe(429);
    expect((await send(TOKEN, '/github/fast')).status).toBe(200);
    release();
    expect((await Promise.all(open)).map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429]);
  }, 60_000);

  it('a client that goes away gives its place back', async () => {
    await start(2);
    const [host, port] = proxy.getLoopbackAddress()!.split(':');
    const gone = Array.from({ length: 2 }, () => {
      const req = http.request({ host, port: Number(port), path: '/github/slow', agent, headers: { authorization: `Bearer ${TOKEN}` } });
      req.on('error', () => { /* destroyed below */ });
      req.end();
      return req;
    });
    await until(() => held.length === 2);
    expect((await send(TOKEN, '/github/fast')).status).toBe(429);
    for (const req of gone) req.destroy();
    let status = 429;
    for (let i = 0; i < 200 && status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 20));
      status = (await send(TOKEN, '/github/fast')).status;
    }
    expect(status).toBe(200);
  }, 60_000);

  it('a client that left while the tokens were read leaves no place taken', async () => {
    const { token } = await new ProjectTokens(store).make({ project: 'p', file: '/p/.env', name: 'GITHUB_TOKEN', service: 'github', key: 'token', address: 'GITHUB_API_URL' });
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const slow = new Proxy(store, { get: (of, name) => {
      const v = Reflect.get(of, name);
      if (name === 'get') return async (...a: [string, string]) => { if (a[0] === 'aquaman_internal') await gate; return of.get(...a); };
      return typeof v === 'function' ? v.bind(of) : v;
    } });
    await start(2, new ProjectTokens(slow));
    const [host, port] = proxy.getLoopbackAddress()!.split(':');
    for (let i = 0; i < 2; i++) {
      const req = http.request({ host, port: Number(port), path: '/github/fast', agent, headers: { authorization: `Bearer ${token}` } });
      req.on('error', () => { /* destroyed below */ });
      req.end();
      await new Promise((r) => setTimeout(r, 50));
      req.destroy();
    }
    await new Promise((r) => setTimeout(r, 50));
    open();
    await new Promise((r) => setTimeout(r, 50));
    expect((await send(token, '/github/fast')).status).toBe(200);
  }, 60_000);

  it.each([['an answer that breaks off', '/github/breaks'], ['an answer in another protocol', '/github/switch']])('%s ends for the client too, and has one outcome', async (_what, path) => {
    await start(1);
    const said = await Promise.race([fetch(`http://${proxy.getLoopbackAddress()}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(async (r) => { await r.text(); return r.status; }).catch(() => 'cut'), new Promise((r) => setTimeout(() => r('still waiting'), 3000))]);
    expect(['cut', 502]).toContain(said);
    await until(() => log.filter((e) => e.phase === 'outcome').length === 1);
    expect((await send(TOKEN, '/github/fast')).status).toBe(200);
  }, 60_000);

  it('the operator\'s socket is not counted', async () => {
    await start(1);
    const open = Array.from({ length: 5 }, () => udsFetch(socketPath, '/github/slow', { method: 'GET' }));
    await until(() => held.length === 5);
    release();
    expect((await Promise.all(open)).map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
  }, 60_000);
});
