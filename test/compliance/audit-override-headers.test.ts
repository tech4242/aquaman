/**
 * Conformance: the audit entry of a forwarded request names what else the
 * request may be.
 *
 * `X-HTTP-Method-Override: DELETE` on a POST, or `X-Original-URL: /v1/admin`
 * on a request for `/v1/models`, goes upstream as sent, and an upstream that
 * honours it carries out the other method or path with the injected
 * credential. Policy already checks every such reading; without this the
 * entry of a request that was allowed said `POST /v1/models` and nothing more.
 *
 * NIST SP 800-53 AU-3 (content of audit records), AU-10 (non-repudiation).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { createCredentialProxy, createServiceRegistry, type CredentialProxy, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { requestOverrides } from '../../packages/proxy/src/request-target.js';
import { tmpSocketPath, cleanupSocket } from '../helpers/uds-proxy.js';

type Header = [name: string, value: string];
const LOOPBACK_TOKEN = 'aqm_lb_' + 'override_header_test_0123456789';

describe('override headers in the audit entry', () => {
  const log: RequestInfo[] = [];
  const reached: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
  let server: http.Server;
  let proxy: CredentialProxy;
  let socketPath: string;
  let bodySocket: string;
  let bodyProxy: CredentialProxy;

  function send(method: string, target: string, headers: Header[] = []): Promise<number> {
    return new Promise((resolve) => {
      const socket = net.connect(socketPath);
      let raw = '';
      const finish = () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0));
      socket.on('data', (chunk) => { raw += chunk; });
      socket.on('close', finish);
      socket.on('error', finish);
      const extra = headers.map(([k, v]) => `${k}: ${v}\r\n`).join('');
      socket.write(`${method} ${target} HTTP/1.1\r\nHost: aquaman.local\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
    });
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      reached.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      req.resume();
      res.end('ok');
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
    const registry = createServiceRegistry();
    registry.override('anthropic', { upstream: `http://127.0.0.1:${port}` });
    const store = new MemoryStore();
    await store.set('anthropic', 'api_key', 'REAL-VAULT-KEY-OVERRIDES-0042');
    socketPath = tmpSocketPath();
    const lbPort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
    });
    proxy = createCredentialProxy({
      socketPath,
      store,
      allowedServices: ['anthropic'],
      serviceRegistry: registry,
      loopback: { port: lbPort, token: LOOPBACK_TOKEN },
      // No policy: the entry must name the override whether or not anything checks it.
      onRequest: (info) => { log.push({ ...info }); },
    });
    await proxy.start();
    // A second proxy whose policy refuses nothing and says the upstream takes a method from a body.
    bodySocket = tmpSocketPath();
    bodyProxy = createCredentialProxy({
      socketPath: bodySocket,
      store,
      allowedServices: ['anthropic'],
      serviceRegistry: registry,
      policyConfig: { anthropic: { defaultAction: 'allow', rules: [], methodInBody: true } },
      onRequest: (info) => { log.push({ ...info }); },
    });
    await bodyProxy.start();
  });

  afterAll(async () => {
    await proxy.stop();
    cleanupSocket(socketPath);
    await bodyProxy.stop();
    cleanupSocket(bodySocket);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const entriesOf = async (method: string, target: string, headers: Header[]) => {
    const before = log.length;
    const sentBefore = reached.length;
    const status = await send(method, target, headers);
    return { status, entries: log.slice(before), sent: reached.slice(sentBefore) };
  };

  const rows: Array<{ name: string; method: string; target: string; headers: Header[]; also: RequestInfo['also'] }> = [
    { name: 'a method named in X-HTTP-Method-Override', method: 'POST', target: '/anthropic/v1/models', headers: [['X-HTTP-Method-Override', 'DELETE']], also: { methods: ['DELETE'] } },
    { name: 'a method named in X-Method-Override, lower case', method: 'POST', target: '/anthropic/v1/models', headers: [['X-Method-Override', 'delete']], also: { methods: ['DELETE'] } },
    { name: 'two methods in one X-HTTP-Method header', method: 'POST', target: '/anthropic/v1/models', headers: [['X-HTTP-Method', 'PUT, DELETE']], also: { methods: ['PUT', 'DELETE'] } },
    { name: 'the same header sent twice', method: 'POST', target: '/anthropic/v1/models', headers: [['X-HTTP-Method-Override', 'PUT'], ['X-HTTP-Method-Override', 'DELETE']], also: { methods: ['PUT', 'DELETE'] } },
    { name: 'a _method query parameter', method: 'POST', target: '/anthropic/v1/models?_method=DELETE', headers: [], also: { methods: ['DELETE'] } },
    { name: 'a path named in X-Original-URL', method: 'GET', target: '/anthropic/v1/models', headers: [['X-Original-URL', '/v1/admin/users']], also: { paths: ['/v1/admin/users'] } },
    { name: 'a path named in X-Rewrite-URL as a full URL with a query', method: 'GET', target: '/anthropic/v1/models', headers: [['X-Rewrite-URL', 'https://api.example/v1/admin/users?key=value-in-a-query']], also: { paths: ['/v1/admin/users'] } },
    { name: 'a method and a path together', method: 'POST', target: '/anthropic/v1/models', headers: [['X-HTTP-Method-Override', 'DELETE'], ['X-Original-URL', '/v1/admin/users']], also: { methods: ['DELETE'], paths: ['/v1/admin/users'] } },
    { name: 'a path the proxy cannot read', method: 'GET', target: '/anthropic/v1/models', headers: [['X-Original-URL', '/v1/models/../admin']], also: { unread: true } },
    { name: 'a _method parameter that is not a method name', method: 'POST', target: '/anthropic/v1/models?_method=%1b%5b2JDELETE', headers: [], also: { unread: true } },
  ];

  it.each(rows)('names $name, in the entry written before sending and in the outcome', async ({ method, target, headers, also }) => {
    const { status, entries, sent } = await entriesOf(method, target, headers);
    expect(status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(entries.map((e) => e.phase)).toEqual(['intent', 'outcome']);
    for (const entry of entries) expect(entry.also).toEqual(also);
  });

  it('says nothing for a request that names nothing else', async () => {
    const { entries } = await entriesOf('GET', '/anthropic/v1/models', [['X-Something-Else', 'DELETE']]);
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry.also).toBeUndefined();
  });

  it('does not write a local token that an override path carries into the entry', async () => {
    const { entries } = await entriesOf('GET', '/anthropic/v1/models', [['X-Original-URL', `/v1/${LOOPBACK_TOKEN}/x`]]);
    expect(JSON.stringify(entries)).not.toContain(LOOPBACK_TOKEN);
    for (const entry of entries) expect(entry.also).toEqual({ unread: true });
  });

  it('keeps the entry bounded: eight of each, the rest marked as not recorded', () => {
    const methods = Array.from({ length: 30 }, (_, i) => `M${i}`).join(',');
    const paths = Array.from({ length: 30 }, (_, i) => `/p/${i}`).join(',');
    const also = requestOverrides('POST', { 'x-http-method-override': methods, 'x-original-url': paths });
    expect(also?.methods).toHaveLength(8);
    expect(also?.paths).toHaveLength(8);
    expect(also?.unread).toBe(true);
    expect(requestOverrides('POST', { 'x-original-url': `/${'a'.repeat(600)}` })).toEqual({ unread: true });
    expect(requestOverrides('POST', { 'x-http-method-override': 'D'.repeat(40) })).toEqual({ unread: true });
    expect(requestOverrides('POST', { 'x-http-method-override': 'post' })).toBeUndefined();
  });

  it('names a method the request body names (a _method form field), in the entry written before sending and in the outcome, where the policy has bodies read', async () => {
    const before = log.length;
    await new Promise<void>((resolve) => {
      const socket = net.connect(bodySocket);
      socket.on('close', () => resolve());
      socket.on('data', () => {});
      const body = '_method=DELETE';
      socket.write(`POST /anthropic/v1/models HTTP/1.1\r\nHost: aquaman.local\r\nConnection: close\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    });
    const entries = log.slice(before);
    expect(entries.map((e) => e.phase)).toEqual(['intent', 'outcome']);
    for (const entry of entries) expect(entry.also).toEqual({ methods: ['DELETE'] });
  });
});
