/**
 * Unit: the small plugin modules. proxy-health against an HTTP server on a
 * Unix socket in a temp directory, and the interceptor's handling of the fetch argument shapes the existing tests
 * do not pass (Request objects, Headers, header tuples, non-URL input).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadHostMap, isProxyRunning, getProxyVersion } from '../../packages/plugin/src/proxy-health.js';
import { createHttpInterceptor, type HttpInterceptor } from '../../packages/plugin/src/http-interceptor.js';

describe('proxy-health over a Unix socket', () => {
  let dir: string;
  let socketPath: string;
  let server: http.Server;
  let routes: Record<string, { status: number; body: string }>;
  let seen: string[];

  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqh-')));
    socketPath = path.join(dir, 'proxy.sock');
    routes = {};
    seen = [];
    server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const route = routes[req.url ?? ''];
      if (!route) return; // never answers
      res.writeHead(route.status, { 'Content-Type': 'application/json' });
      res.end(route.body);
    });
    await new Promise<void>((r) => server.listen(socketPath, () => r()));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads the version and the host map from a running proxy', async () => {
    routes['/_health'] = { status: 200, body: JSON.stringify({ status: 'ok', version: '1.2.3' }) };
    routes['/_hostmap'] = { status: 200, body: JSON.stringify({ 'api.anthropic.com': 'anthropic', '*.slack.com': 'slack' }) };

    expect(await isProxyRunning(socketPath)).toBe(true);
    expect(await getProxyVersion(socketPath)).toBe('1.2.3');
    const map = await loadHostMap(socketPath);
    expect(map).toBeInstanceOf(Map);
    expect([...map]).toEqual([['api.anthropic.com', 'anthropic'], ['*.slack.com', 'slack']]);
    expect(seen).toEqual(['GET /_health', 'GET /_health', 'GET /_hostmap']);
  });

  it('a proxy that is up but reports no version has no version', async () => {
    routes['/_health'] = { status: 200, body: JSON.stringify({ status: 'ok' }) };
    expect(await isProxyRunning(socketPath)).toBe(true);
    expect(await getProxyVersion(socketPath)).toBeNull();
  });

  it('an error status or a body that is not JSON counts as not running, with an empty host map', async () => {
    routes['/_health'] = { status: 503, body: JSON.stringify({ status: 'starting', version: '1.2.3' }) };
    routes['/_hostmap'] = { status: 404, body: JSON.stringify({ error: 'no such endpoint' }) };
    expect(await isProxyRunning(socketPath)).toBe(false);
    expect(await getProxyVersion(socketPath)).toBeNull();
    expect((await loadHostMap(socketPath)).size).toBe(0);

    routes['/_health'] = { status: 200, body: '<html>not the proxy</html>' };
    routes['/_hostmap'] = { status: 200, body: 'null' };
    expect(await isProxyRunning(socketPath)).toBe(false);
    expect(await getProxyVersion(socketPath)).toBeNull();
    expect((await loadHostMap(socketPath)).size).toBe(0);
  });

  it('no socket, or something on the socket that hangs up, is not running', async () => {
    const missing = path.join(dir, 'none.sock');
    expect(await isProxyRunning(missing)).toBe(false);
    expect(await getProxyVersion(missing)).toBeNull();
    expect((await loadHostMap(missing)).size).toBe(0);

    const rawPath = path.join(dir, 'raw.sock');
    const raw = net.createServer((s) => s.destroy());
    await new Promise<void>((r) => raw.listen(rawPath, () => r()));
    try {
      expect(await isProxyRunning(rawPath)).toBe(false);
    } finally {
      await new Promise<void>((r) => raw.close(() => r()));
    }
  });

  it('gives up on a proxy that accepts and never answers', async () => {
    const started = Date.now();
    // No route registered: the server holds the request open. The module's own limit is 3 s.
    expect(await isProxyRunning(socketPath)).toBe(false);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(10_000);
  }, 20_000);
});

describe('HttpInterceptor: fetch argument shapes', () => {
  let interceptor: HttpInterceptor;
  let originalFetch: typeof globalThis.fetch;
  let calls: Array<{ input: unknown; init?: any }>;

  beforeEach(() => {
    calls = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: unknown) => {
      calls.push({ input, init });
      return new Response('ok');
    }) as typeof globalThis.fetch;
    interceptor = createHttpInterceptor({
      socketPath: '/tmp/aquaman-test/proxy.sock',
      hostMap: new Map([['api.telegram.org', 'telegram'], ['*.slack.com', 'slack']]),
    });
    interceptor.activate();
  });

  afterEach(() => {
    interceptor.deactivate();
    globalThis.fetch = originalFetch;
  });

  it('passes through, untouched, input it cannot read as a URL', async () => {
    const init = { method: 'POST' };
    await globalThis.fetch('/relative/path', init);
    await globalThis.fetch('not a url at all');
    await globalThis.fetch(42 as any);
    expect(calls.map((c) => c.input)).toEqual(['/relative/path', 'not a url at all', 42]);
    expect(calls[0].init).toBe(init);
    expect(calls[1].init).toBeUndefined();
  });

  it('redirects a Request object for a mapped host', async () => {
    await globalThis.fetch(new Request('https://api.telegram.org/bot123/getMe?x=1'));
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe('http://aquaman.local/telegram/bot123/getMe?x=1');
    expect(calls[0].init.redirect).toBe('manual');
    expect(calls[0].init.dispatcher).toBeDefined();
  });

  it('keeps the method, headers and body of a Request object, without its key', async () => {
    await globalThis.fetch(new Request('https://api.telegram.org/bot123/sendMessage', {
      method: 'POST', body: '{"text":"hi"}',
      headers: { Authorization: 'Bearer caller-token', 'X-Api-Key': 'caller-key', 'Content-Type': 'application/json' },
    }));
    const { method, headers, body } = calls[0].init;
    expect(method).toBe('POST');
    expect([...(headers as Headers).keys()]).toEqual(['content-type', 'x-aquaman-agent']);
    expect(await new Response(body).text()).toBe('{"text":"hi"}');
  });

  it('lets the init given beside a Request object win over it', async () => {
    await globalThis.fetch(new Request('https://api.telegram.org/bot123/x'), { method: 'DELETE', headers: { 'x-api-key': 'caller-key', accept: 'text/plain' } });
    expect(calls[0].init.method).toBe('DELETE');
    expect([...(calls[0].init.headers as Headers).entries()]).toEqual([['accept', 'text/plain'], ['x-aquaman-agent', 'openclaw']]);
  });

  it('leaves a Request object for an unmapped host alone', async () => {
    const request = new Request('https://example.com/data');
    await globalThis.fetch(request);
    expect(calls[0].input).toBe(request);
    expect(calls[0].init).toBeUndefined();
  });

  it('strips authorization and x-api-key from a Headers object, leaving the caller’s copy intact', async () => {
    const headers = new Headers({ Authorization: 'Bearer caller-token', 'X-Api-Key': 'caller-key', 'Content-Type': 'application/json' });
    await globalThis.fetch('https://hooks.slack.com/services/T/B/x', { method: 'POST', headers });
    const sent = calls[0].init.headers as Headers;
    expect(sent).toBeInstanceOf(Headers);
    expect(sent.has('authorization')).toBe(false);
    expect(sent.has('x-api-key')).toBe(false);
    expect(sent.get('content-type')).toBe('application/json');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].input).toBe('http://aquaman.local/slack/services/T/B/x');
    // The proxy adds the real credential; the caller's object is not modified.
    expect(headers.get('authorization')).toBe('Bearer caller-token');
  });

  it('strips authorization and x-api-key from header tuples, whatever their case', async () => {
    await globalThis.fetch('https://api.telegram.org/bot123/sendMessage', {
      headers: [['AUTHORIZATION', 'Bearer caller-token'], ['x-API-key', 'caller-key'], ['Accept', 'application/json']],
    });
    expect([...(calls[0].init.headers as Headers).entries()]).toEqual([['accept', 'application/json'], ['x-aquaman-agent', 'openclaw']]);
  });
});

describe('HttpInterceptor: a request over a real Unix socket', () => {
  it('arrives with its method, body and own headers, on the fetch of the Node that runs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-ic-'));
    const socketPath = path.join(dir, 'p.sock');
    const seen: Array<{ line: string; key: unknown; type: unknown; body: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ line: `${req.method} ${req.url}`, key: req.headers['authorization'], type: req.headers['content-type'], body });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => server.listen(socketPath, () => r()));
    const interceptor = createHttpInterceptor({ socketPath, hostMap: new Map([['api.openai.com', 'openai']]) });
    interceptor.activate();
    try {
      const url = 'https://api.openai.com/v1/responses';
      const init = { method: 'POST', body: '{"n":1}', headers: { authorization: 'Bearer caller-token', 'content-type': 'application/json' } };
      expect(await (await globalThis.fetch(url, init)).json()).toEqual({ ok: true });
      expect(await (await globalThis.fetch(new Request(url, init))).json()).toEqual({ ok: true });
      const one = { line: 'POST /openai/v1/responses', key: undefined, type: 'application/json', body: '{"n":1}' };
      expect(seen).toEqual([one, one]);
    } finally {
      interceptor.deactivate();
      server.closeAllConnections();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
