/**
 * Conformance: no request of a token holder, and no answer of an upstream,
 * ends the daemon; and one that nobody waits for any more is ended upstream.
 *
 * Raw bytes on both sides, because an HTTP library does not send these.
 * NIST SP 800-53 SC-5, SI-10.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as net from 'node:net';
import { createCredentialProxy, createServiceRegistry, type CredentialProxy, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { tmpSocketPath, cleanupSocket } from '../helpers/uds-proxy.js';

const TOKEN = 'aqm_lb_' + 'd'.repeat(48);
const AT = `Host: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n`;

describe('what is about one connection stays on it', () => {
  let proxy: CredentialProxy, upstream: net.Server, socketPath: string;
  let got: string, answer: string, open: Set<net.Socket>, log: RequestInfo[], thrown: unknown[];
  const note = (e: unknown): void => { thrown.push(e); };
  let kept: { u: any[]; r: any[] };

  beforeEach(async () => {
    got = ''; log = []; thrown = []; open = new Set();
    answer = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';
    // vitest listens for these itself; here they are what the rows are about.
    kept = { u: process.listeners('uncaughtException'), r: process.listeners('unhandledRejection') };
    process.removeAllListeners('uncaughtException'); process.removeAllListeners('unhandledRejection');
    process.on('uncaughtException', note); process.on('unhandledRejection', note);
    upstream = net.createServer((s) => {
      open.add(s); s.on('close', () => open.delete(s)); s.on('error', () => {});
      // One answer for a request, also on a connection that is used again.
      s.on('data', (d) => { got += d.toString('latin1'); if (answer && /^(?:GET|POST) /.test(d.toString('latin1'))) s.write(answer); });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const registry = createServiceRegistry({ configPath: '/nonexistent' });
    registry.override('github', { upstream: `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}` });
    const store = new MemoryStore();
    await store.set('github', 'token', 'ghp_' + 'r'.repeat(36));
    socketPath = tmpSocketPath();
    proxy = createCredentialProxy({
      socketPath, store, serviceRegistry: registry, allowedServices: ['github'], requestTimeout: 20_000,
      loopback: { port: 0, token: TOKEN, host: '127.0.0.1', maxRequestsInFlight: 5 }, onRequest: (i) => { log.push(i); },
    });
    await proxy.start();
  });
  afterEach(async () => {
    process.removeAllListeners('uncaughtException'); process.removeAllListeners('unhandledRejection');
    for (const l of kept.u) process.on('uncaughtException', l);
    for (const l of kept.r) process.on('unhandledRejection', l);
    for (const s of open) s.destroy();
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
    cleanupSocket(socketPath);
  });

  const connect = (): net.Socket => { const [host, port] = proxy.getLoopbackAddress()!.split(':'); const s = net.connect(Number(port), host); s.on('error', () => {}); return s; };
  /** Sends the bytes and gives what came back once the answer is there, the connection is closed or two seconds are over. */
  const say = (bytes: string): Promise<string> => new Promise((resolve) => {
    const s = connect(); let back = '';
    const done = (): void => { s.destroy(); resolve(back); };
    setTimeout(done, 2000).unref();
    s.on('data', (d) => { back += d; if (/\r\n\r\n/.test(back)) setTimeout(done, 100); });
    s.on('close', done);
    s.write(bytes);
  });
  const until = async (what: () => boolean): Promise<void> => { for (let i = 0; !what(); i++) { if (i > 300) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

  const ok = 'HTTP/1.1 200 OK\r\n';
  it.each<[string, string, string, RegExp]>([
    ['a request that announces a trailer', `GET /github/x HTTP/1.1\r\n${AT}Trailer: x\r\n\r\n`, `${ok}Content-Length: 2\r\n\r\nok`, / 200 /],
    ['a chunked request with one', `POST /github/x HTTP/1.1\r\n${AT}Trailer: x\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\nx: 1\r\n\r\n`, `${ok}Content-Length: 2\r\n\r\nok`, / 200 /],
    ['an answer with a trailer and a length', `GET /github/x HTTP/1.1\r\n${AT}\r\n`, `${ok}Trailer: x\r\nContent-Length: 2\r\n\r\nok`, / 200 /],
    ['a 204 with a trailer', `GET /github/x HTTP/1.1\r\n${AT}\r\n`, 'HTTP/1.1 204 No Content\r\nTrailer: x\r\n\r\n', / 204 /],
    ['a chunked answer with one, to an HTTP/1.0 client', `GET /github/x HTTP/1.0\r\n${AT}\r\n`, `${ok}Trailer: x\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n`, / 200 /],
    ['a status that is none', `GET /github/x HTTP/1.1\r\n${AT}\r\n`, 'HTTP/1.1 099 No\r\nContent-Length: 2\r\n\r\nok', / 502 /],
    ['a protocol change nobody asked for', `GET /github/x HTTP/1.1\r\n${AT}\r\n`, 'HTTP/1.1 101 Switching Protocols\r\n\r\n', / 502 /],
  ])('%s leaves the proxy running, and has one outcome', async (_what, request, reply, status) => {
    answer = reply;
    expect(await say(request)).toMatch(status);
    expect(thrown).toEqual([]);
    expect(got).not.toMatch(/^trailer:/im);
    expect(log.filter((i) => i.phase === 'outcome')).toHaveLength(1);
    answer = `${ok}Content-Length: 2\r\n\r\nok`;
    expect(await say(`GET /github/x HTTP/1.1\r\n${AT}\r\n`)).toMatch(/ 200 /);
  });

  it.each([['before the answer', ''], ['while it is streamed', `${ok}Transfer-Encoding: chunked\r\n\r\n2\r\nok\r\n`]])('a client that leaves %s ends the request upstream', async (_what, reply) => {
    answer = reply;
    for (let n = 1; n <= 12; n++) {
      const s = connect();
      s.write(`GET /github/x HTTP/1.1\r\n${AT}\r\n`);
      await until(() => got.split('GET /x').length === n + 1);
      if (reply) await new Promise((r) => s.once('data', r));
      s.destroy();
    }
    await until(() => open.size === 0);
    await until(() => log.filter((i) => i.phase === 'outcome').length === 12);
    expect(thrown).toEqual([]);
  });
});
