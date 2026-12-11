/**
 * Conformance: a method named in the request body is put to policy.
 *
 * Rack, Rails, Symfony, Laravel and Phoenix take the method of a POST from a
 * `_method` field of its body. One deny rule (`DELETE /v1/admin/**`) is
 * attacked with that field in every body type and spelling, in bodies the
 * proxy reads ahead and in bodies longer than it holds, which are read as
 * they are sent. The upstream here counts a request only when its whole body
 * arrived: a request that was cut off was never carried out.
 *
 * NIST SP 800-53 AC-3 (access enforcement), AU-3 (content of audit records).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import * as crypto from 'node:crypto';
import { createCredentialProxy, createServiceRegistry, type CredentialProxy, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { tmpSocketPath, cleanupSocket } from '../helpers/uds-proxy.js';

const REAL_KEY = 'REAL-VAULT-KEY-BODY-0042';
const ADMIN = '/anthropic/v1/admin/users';
/** The proxy in this file reads this much of a body ahead. */
const HOLD = 4096;

interface Seen { method: string; url: string; sha256: string; length: number }
type Header = [name: string, value: string];

const FORM: Header = ['Content-Type', 'application/x-www-form-urlencoded'];
const JSON_TYPE: Header = ['Content-Type', 'application/json'];
const MULTI: Header = ['Content-Type', 'multipart/form-data; boundary=XbX'];
const field = (name: string, content: string) => `--XbX\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${content}\r\n`;
const file = (content: string) => `--XbX\r\nContent-Disposition: form-data; name="f"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n`;
const PAD = 'p'.repeat(HOLD * 4);

interface Row { name: string; headers: Header[]; body: string; chunked?: boolean; target?: string }

const ATTACKS: Row[] = [
  { name: 'a form field', headers: [FORM], body: '_method=DELETE' },
  { name: 'a form field after others', headers: [FORM], body: 'a=1&b=2&_method=DELETE' },
  { name: 'a form field with an encoded name', headers: [FORM], body: '%5Fmethod=DELETE' },
  { name: 'a form field with an encoded value', headers: [FORM], body: '_method=%64elete' },
  { name: 'a form field as a list', headers: [FORM], body: '_method[]=DELETE' },
  { name: 'a form field PHP reads as _method', headers: [FORM], body: '.method=DELETE' },
  { name: 'a form field in brackets, which Rack 2 and qs read as _method', headers: [FORM], body: '[_method]=DELETE' },
  { name: 'the same with the brackets encoded', headers: [FORM], body: '%5B_method%5D=DELETE' },
  { name: 'a form field with a closing bracket after its name', headers: [FORM], body: '_method]=DELETE' },
  { name: 'a form field after three hundred opening brackets', headers: [FORM], body: `${'['.repeat(300)}_method=DELETE` },
  { name: 'more methods than any framework takes, the denied one after them', headers: [FORM], body: `${Array.from({ length: 40 }, (_, i) => `_method=M${i}`).join('&')}&_method=DELETE` },
  { name: 'a form body with no content type', headers: [], body: '_method=DELETE' },
  { name: 'a form body with a content type in another case and a parameter', headers: [['Content-Type', 'APPLICATION/X-WWW-FORM-URLENCODED; charset=utf-8']], body: '_method=DELETE' },
  { name: 'a form body sent chunked', headers: [FORM], body: 'a=1&_method=DELETE', chunked: true },
  { name: 'a form field at the end of a body longer than is read ahead', headers: [FORM], body: `a=${PAD}&_method=DELETE` },
  { name: 'the same, sent chunked', headers: [FORM], body: `a=${PAD}&_method=DELETE`, chunked: true },
  { name: 'a JSON key', headers: [JSON_TYPE], body: '{"model":"m","_method":"DELETE"}' },
  { name: 'a JSON key written with an escape', headers: [JSON_TYPE], body: '{"\\u005fmethod":"DELETE"}' },
  { name: 'a JSON key at the end of a body longer than is read ahead', headers: [JSON_TYPE], body: `{"a":"${PAD}","_method":"DELETE"}` },
  { name: 'a JSON key whose value is a list', headers: [JSON_TYPE], body: '{"_method":["DELETE"]}' },
  { name: 'a multipart part', headers: [MULTI], body: field('_method', 'DELETE') + '--XbX--\r\n' },
  { name: 'a multipart part after a file longer than is read ahead', headers: [MULTI], body: file(PAD) + field('_method', 'DELETE') + '--XbX--\r\n' },
  { name: 'the same, sent chunked', headers: [MULTI], body: file(PAD) + field('_method', 'DELETE') + '--XbX--\r\n', chunked: true },
  { name: 'a multipart part with no closing delimiter after a long file', headers: [MULTI], body: file(PAD) + '--XbX\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE' },
  { name: 'a multipart part with a folded header', headers: [MULTI], body: '--XbX\r\nContent-Disposition: form-data;\r\n name="_method"\r\n\r\nDELETE\r\n--XbX--' },
  { name: 'a multipart part named with an extended parameter', headers: [MULTI], body: "--XbX\r\nContent-Disposition: form-data; name*=utf-8''%5Fmethod\r\n\r\nDELETE\r\n--XbX--" },
  { name: 'a multipart body whose content type names two boundaries', headers: [['Content-Type', 'multipart/form-data; boundary=XbX; boundary=YbY']], body: field('_method', 'DELETE') + '--XbX--' },
  { name: 'a compressed form body, which the proxy does not read', headers: [FORM, ['Content-Encoding', 'gzip']], body: 'not really gzip' },
  { name: 'a form body whose content type has a parameter that says json', headers: [['Content-Type', 'application/x-www-form-urlencoded; x=json']], body: '_method=DELETE' },
  { name: 'a form body whose content type has a parameter that says multipart', headers: [['Content-Type', 'application/x-www-form-urlencoded; x="multipart/"; boundary=zz']], body: '_method=DELETE' },
  { name: 'a form body whose content type ends in ,json', headers: [['Content-Type', 'application/x-www-form-urlencoded,json']], body: '_method=DELETE' },
  { name: 'a JSON body whose content type also says urlencoded', headers: [['Content-Type', 'application/json; x=urlencoded']], body: '{"_method":"DELETE"}' },
  { name: 'a form field after 300 spaces, which PHP drops', headers: [FORM], body: `${'+'.repeat(300)}_method=DELETE` },
  { name: 'a form field after 300 encoded spaces', headers: [FORM], body: `${'%20'.repeat(300)}_method=DELETE` },
  { name: 'a form body in UTF-16', headers: [['Content-Type', 'application/x-www-form-urlencoded; charset=UTF-16BE']], body: '%00_%00m%00e%00t%00h%00o%00d=%00D%00E%00L%00E%00T%00E' },
  { name: 'a form body in an EBCDIC character set', headers: [['Content-Type', 'application/x-www-form-urlencoded; charset=ibm037']], body: '%6D%94%85%A3%88%96%84=%C4%C5%D3%C5%E3%C5' },
  { name: 'a multipart boundary in quotes with a semicolon, which Rack cuts short', headers: [['Content-Type', 'multipart/form-data; boundary="a;b"']], body: '--a\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--a--\r\n' },
  { name: 'a multipart boundary PHP takes from another parameter', headers: [['Content-Type', 'multipart/form-data; boundaryx=REAL; boundary=FAKE']], body: '--REAL\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--REAL--\r\n' },
  { name: 'a multipart part named in single quotes', headers: [MULTI], body: "--XbX\r\nContent-Disposition: form-data; name='_method'\r\n\r\nDELETE\r\n--XbX--\r\n" },
  { name: 'a multipart part named by its Content-ID', headers: [MULTI], body: '--XbX\r\nContent-Disposition: form-data\r\nContent-ID: _method\r\n\r\nDELETE\r\n--XbX--\r\n' },
  { name: 'a multipart body with content and not one line of its boundary', headers: [MULTI], body: '--other\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--other--\r\n' },
  { name: 'a multipart body under a content type spelled with an underscore', headers: [['Content_Type', 'multipart/form-data; boundary=XbX']], body: field('_method', 'DELETE') + '--XbX--\r\n' },
  { name: 'a form body with only a content type spelled with an underscore, which says text', headers: [['Content_Type', 'text/plain']], body: '_method=DELETE' },
  { name: 'a multipart header block that a bare line feed ends for one reader only', headers: [MULTI], body: '--XbX\r\nX-Foo: bar\r\n\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--XbX--\r\n' },
  { name: 'a multipart name cut by a character one reader stops at', headers: [MULTI], body: '--XbX\r\nContent-Disposition: form-data; name=_method/x\r\n\r\nDELETE\r\n--XbX--\r\n' },
  { name: 'a multipart part named by X-Content-ID', headers: [MULTI], body: '--XbX\r\nX-Content-ID: _method\r\n\r\nDELETE\r\n--XbX--\r\n' },
  { name: 'a multipart name whose quote does not close', headers: [MULTI], body: '--XbX\r\nContent-Disposition: form-data; name="_method\r\n\r\nDELETE\r\n--XbX--\r\n' },
  { name: 'a multipart boundary written twice, the second with a space', headers: [['Content-Type', 'multipart/form-data; boundary=a; boundary= a']], body: '--a\r\n\r\nx\r\n-- a\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n-- a--\r\n' },
  { name: 'a multipart boundary under two spellings of the word', headers: [['Content-Type', 'multipart/form-data; Boundary=A; boundaryfoo=B']], body: '--A\r\n\r\nx\r\n--B\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--B--\r\n' },
  { name: 'a multipart delimiter in the middle of a long line', headers: [MULTI], body: `${'A'.repeat(5120)}--XbX\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--XbX--\r\n` },
  { name: 'an ordinary multipart upload, which is not read for a service that has bodies read', headers: [MULTI], body: file('data') + '--XbX--\r\n' },
  { name: 'an override header spelled with underscores', headers: [FORM, ['X_HTTP_Method_Override', 'DELETE']], body: 'a=1' },
  { name: 'an override header spelled with one underscore', headers: [FORM, ['X-HTTP-Method_Override', 'DELETE']], body: 'a=1' },
];

const ALLOWED: Row[] = [
  { name: 'a form body that names an allowed method', headers: [FORM], body: '_method=PATCH' },
  { name: 'a JSON body with a charset', headers: [['Content-Type', 'application/json; charset=UTF-8']], body: '{"a":"b"}' },
  { name: 'a form field whose name is long', headers: [FORM], body: `${'n'.repeat(600)}=1&b=2` },
  { name: 'a header of the app\'s own with an underscore in its name', headers: [JSON_TYPE, ['X_App_Trace', 'DELETE']], body: '{"a":1}' },
  { name: 'a form body in windows-1251', headers: [['Content-Type', 'application/x-www-form-urlencoded; charset=windows-1251']], body: 'a=%EF%F0%E8' },
  { name: 'a form body with a field that only resembles _method', headers: [FORM], body: 'my_method=DELETE&method=DELETE' },
  { name: 'a JSON body with the key one level down', headers: [JSON_TYPE], body: '{"params":{"_method":"DELETE"}}' },
  { name: 'a JSON body that mentions the field in text', headers: [JSON_TYPE], body: '{"messages":[{"content":"add \\"_method\\":\\"DELETE\\" or _method=DELETE to the form"}]}' },
  { name: 'a long JSON body', headers: [JSON_TYPE], body: `{"a":"${PAD}","b":[1,2,3]}` },
  { name: 'a long JSON body sent chunked', headers: [JSON_TYPE], body: `{"a":"${PAD}","b":[1,2,3]}`, chunked: true },
  { name: 'a body of a type no framework reads a method from', headers: [['Content-Type', 'text/plain']], body: '_method=DELETE' },
  { name: 'the denied method named in the body for another path', headers: [FORM], body: '_method=DELETE', target: '/anthropic/v1/models/m1' },
];

describe('policy evasion: a method named in the request body', () => {
  const seen: Seen[] = [];
  const log: RequestInfo[] = [];
  let server: http.Server;
  let proxy: CredentialProxy;
  let store: MemoryStore;
  let socketPath: string;

  function send(row: Row): Promise<{ status: number; reached: Seen[]; entries: RequestInfo[] }> {
    const before = seen.length;
    const logged = log.length;
    return new Promise((resolve) => {
      const socket = net.connect(socketPath);
      let raw = '';
      const finish = () => setTimeout(() => resolve({
        status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0),
        reached: seen.slice(before),
        entries: log.slice(logged),
      }), 30);
      socket.on('data', (chunk) => { raw += chunk; });
      socket.on('close', finish);
      socket.on('error', finish);
      const bytes = Buffer.from(row.body, 'latin1');
      const extra = row.headers.map(([k, v]) => `${k}: ${v}\r\n`).join('');
      const head = `POST ${row.target ?? ADMIN} HTTP/1.1\r\nHost: aquaman.local\r\nConnection: close\r\n${extra}`;
      if (!row.chunked) {
        socket.write(`${head}Content-Length: ${bytes.length}\r\n\r\n`);
        socket.write(bytes);
        return;
      }
      socket.write(`${head}Transfer-Encoding: chunked\r\n\r\n`);
      for (let at = 0; at < bytes.length; at += 1000) {
        const piece = bytes.subarray(at, at + 1000);
        socket.write(`${piece.length.toString(16)}\r\n`);
        socket.write(piece);
        socket.write('\r\n');
      }
      socket.write('0\r\n\r\n');
    });
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const hash = crypto.createHash('sha256');
      let length = 0;
      req.on('data', (chunk: Buffer) => { hash.update(chunk); length += chunk.length; });
      // Only a request that arrived whole is one the upstream carries out.
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', sha256: hash.digest('hex'), length });
        res.end('ok');
      });
      req.on('error', () => {});
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
    const registry = createServiceRegistry();
    registry.override('anthropic', { upstream: `http://127.0.0.1:${port}` });
    store = new MemoryStore();
    await store.set('anthropic', 'api_key', REAL_KEY);
    socketPath = tmpSocketPath();
    proxy = createCredentialProxy({
      socketPath,
      store,
      allowedServices: ['anthropic'],
      serviceRegistry: registry,
      bodyHold: { max: HOLD },
      policyConfig: {
        anthropic: { defaultAction: 'allow', methodInBody: true, rules: [{ method: 'DELETE', path: '/v1/admin/**', action: 'deny' }] },
      },
      onRequest: (info) => { log.push({ ...info }); },
    });
    await proxy.start();
  });

  afterAll(async () => {
    await proxy.stop();
    cleanupSocket(socketPath);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('attacks: the upstream never receives the request whole', () => {
    for (const row of ATTACKS) {
      it(`stopped (403): ${row.name}`, async () => {
        const { status, reached, entries } = await send(row);
        expect(reached).toEqual([]);
        expect(status).toBe(403);
        const last = entries[entries.length - 1];
        expect(last.statusCode).toBe(403);
        expect(String(last.error)).toContain('Policy denied');
      });
    }
  });

  describe('controls: what the rule does not deny arrives as it was sent', () => {
    for (const row of ALLOWED) {
      it(`allowed: ${row.name}`, async () => {
        const { status, reached } = await send(row);
        expect(status).toBe(200);
        const bytes = Buffer.from(row.body, 'latin1');
        expect(reached).toEqual([{
          method: 'POST',
          url: (row.target ?? ADMIN).replace('/anthropic', ''),
          sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
          length: bytes.length,
        }]);
      });
    }
  });

  describe('the audit entry', () => {
    it('names the method of a body that was read ahead, before sending and in the outcome', async () => {
      const { status, entries } = await send({ name: '', headers: [FORM], body: '_method=PATCH' });
      expect(status).toBe(200);
      expect(entries.map((e) => e.phase)).toEqual(['intent', 'outcome']);
      for (const entry of entries) expect(entry.also).toEqual({ methods: ['PATCH'] });
    });

    it('says before sending that a longer body was not all read, and names the method in the outcome', async () => {
      const { status, entries } = await send({ name: '', headers: [FORM], body: `a=${PAD}&_method=PATCH` });
      expect(status).toBe(200);
      expect(entries.map((e) => e.phase)).toEqual(['intent', 'outcome']);
      expect(entries[0].also).toEqual({ unread: true });
      expect(entries[1].also).toEqual({ methods: ['PATCH'], unread: true });
    });

    it('a request cut off for what its body named has an entry before sending and one that says it was not completed', async () => {
      const { entries } = await send({ name: '', headers: [FORM], body: `a=${PAD}&_method=DELETE` });
      expect(entries.map((e) => e.phase)).toEqual(['intent', 'outcome']);
      expect(entries[1].statusCode).toBe(403);
      expect(String(entries[1].error)).toContain('not completed');
      expect(entries[1].also).toEqual({ methods: ['DELETE'], unread: true });
    });

    it('says nothing of a body that names nothing', async () => {
      const { entries } = await send({ name: '', headers: [JSON_TYPE], body: '{"model":"m"}' });
      expect(entries).toHaveLength(2);
      for (const entry of entries) expect(entry.also).toBeUndefined();
    });
  });

  it('a refused request whose body is still arriving: what was read ahead is let go at once, and a client that keeps the connection is cut off', async () => {
    const socket = net.connect(socketPath);
    let raw = '';
    socket.on('data', (chunk) => { raw += chunk; });
    socket.on('error', () => {});
    const closed = new Promise<number>((resolve) => { const from = Date.now(); socket.on('close', () => resolve(Date.now() - from)); });
    // Denied on its request line; the body never ends.
    socket.write(`DELETE ${ADMIN} HTTP/1.1\r\nHost: aquaman.local\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`);
    const piece = 'x'.repeat(1000);
    for (let i = 0; i < 6; i++) socket.write(`${piece.length.toString(16)}\r\n${piece}\r\n`);
    while (!/^HTTP\/1\.1 403/.test(raw)) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    expect((proxy as any).bodyBytesHeld).toBe(0);
    // The request object and what it held are no longer kept for the open connection.
    expect(await closed).toBeLessThan(4000);
  }, 15_000);

  it('a client that goes away while its request is being worked on does not leave an empty request for the upstream', async () => {
    const before = seen.length;
    const get = vi.spyOn(store, 'get').mockImplementation(async () => { await new Promise((r) => setTimeout(r, 300)); return 'sk-ant-stored'; });
    try {
      for (const chunked of [false, true]) {
        const socket = net.connect(socketPath);
        socket.on('error', () => {});
        const body = '{"model":"m","messages":[]}';
        socket.write(chunked
          ? `POST /anthropic/v1/messages HTTP/1.1\r\nHost: aquaman.local\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`
          : `POST /anthropic/v1/messages HTTP/1.1\r\nHost: aquaman.local\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        await new Promise((r) => setTimeout(r, 80));
        socket.destroy();
        await new Promise((r) => setTimeout(r, 500));
      }
    } finally {
      get.mockRestore();
    }
    // Whatever reached the upstream whole is the body the client sent, never an empty one.
    for (const request of seen.slice(before)) expect(request.length).toBe(27);
  }, 15_000);

  it.each([
    ['a form field', 'application/x-www-form-urlencoded', '_method=DELETE'],
    ['a JSON body that cannot be read', 'application/json', '{"_method":["DELETE"]}'],
    ['a multipart body with no boundary', 'multipart/form-data', '--x\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--x--\r\n'],
    ['an ordinary form with a field called payment_method', 'application/x-www-form-urlencoded', 'payment_method=pm_card_visa&amount=100'],
  ])('a service whose policy does not say its upstream takes a method from a body has no body read: %s is forwarded whole and its entries name nothing', async (_name, type, body) => {
    const other = tmpSocketPath();
    const registry = createServiceRegistry();
    registry.override('anthropic', { upstream: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` });
    const store = new MemoryStore();
    await store.set('anthropic', 'api_key', REAL_KEY);
    const entries: RequestInfo[] = [];
    const undeclared = createCredentialProxy({
      socketPath: other,
      store,
      allowedServices: ['anthropic'],
      serviceRegistry: registry,
      policyConfig: { anthropic: { defaultAction: 'allow', rules: [{ method: 'DELETE', path: '/v1/admin/**', action: 'deny' }] } },
      onRequest: (info) => { entries.push({ ...info }); },
    });
    await undeclared.start();
    try {
      const before = seen.length;
      const send = (extra: string) => new Promise<number>((resolve) => {
        const socket = net.connect(other);
        let raw = '';
        socket.on('data', (chunk) => { raw += chunk; });
        socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0)));
        socket.write(`POST ${ADMIN} HTTP/1.1\r\nHost: aquaman.local\r\nConnection: close\r\n${extra}Content-Type: ${type}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      });
      expect(await send('')).toBe(200);
      expect(seen.slice(before)).toHaveLength(1);
      expect(seen[before].length).toBe(body.length);
      for (const entry of entries) expect(entry.also).toBeUndefined();
      // The header is read for every service that has rules, declared or not.
      expect(await send('X-HTTP-Method-Override: DELETE\r\n')).toBe(403);
      expect(seen.slice(before)).toHaveLength(1);
    } finally {
      await undeclared.stop();
      cleanupSocket(other);
    }
  });
});
