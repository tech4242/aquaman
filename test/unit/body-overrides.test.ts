/**
 * The readers that find a `_method` field in a request body.
 *
 * Each reader takes the body in pieces. Every sample is read whole and cut in
 * two at every position, and the answers have to agree.
 */

import { describe, it, expect } from 'vitest';
import { bodyScannerFor, isMethodField, type BodyOverrides } from '../../packages/proxy/src/body-overrides.js';

function read(headers: Record<string, string>, body: string | Buffer, cut?: number): BodyOverrides | null {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1');
  const scanner = bodyScannerFor({ 'content-length': String(bytes.length), ...headers });
  if (!scanner) return null;
  if (cut === undefined) scanner.push(bytes);
  else {
    scanner.push(bytes.subarray(0, cut));
    scanner.push(bytes.subarray(cut));
  }
  return scanner.end();
}

function everyCut(headers: Record<string, string>, body: string, want: BodyOverrides) {
  expect(read(headers, body)).toEqual(want);
  for (let cut = 0; cut <= body.length; cut++) {
    expect(read(headers, body, cut), `cut at ${cut}`).toEqual(want);
  }
}

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const JSON_TYPE = { 'content-type': 'application/json' };
const MULTI = { 'content-type': 'multipart/form-data; boundary=XbX' };
const part = (headers: string, content: string) => `--XbX\r\n${headers}\r\n\r\n${content}\r\n`;
const field = (name: string, content: string) => part(`Content-Disposition: form-data; name="${name}"`, content);

describe('isMethodField', () => {
  it.each(['_method', '_METHOD', '_method[]', '_method[0]', '.method', ' _method', '  .method', '[method', '_method\0x'])('%j is the field', (name) => {
    expect(isMethodField(name)).toBe(true);
  });
  // Rack 2 and qs drop the brackets a name begins with and the closing ones it ends with.
  it.each(['[_method]', '_method]', ']]_method', '[]_method]', '[[[_method', '_method]]]', '[.method]'])('%j is the field', (name) => {
    expect(isMethodField(name)).toBe(true);
  });
  it.each(['method', 'my_method', '_methods', 'x[_method]', '[x][_method]', 'x]_method', '_method_', '__method', '', '[', ']'])('%j is not', (name) => {
    expect(isMethodField(name)).toBe(false);
  });
});

describe('a form body, names in brackets', () => {
  it.each([
    ['in brackets', '[_method]=DELETE'],
    ['in escaped brackets', '%5B_method%5D=DELETE'],
    ['in escaped brackets, lower case', '%5b_method%5d=DELETE'],
    ['a closing bracket after', '_method]=DELETE'],
    ['closing brackets before', ']]_method=DELETE'],
    ['300 closing brackets after', `_method${']'.repeat(300)}=DELETE`],
    ['300 opening brackets before', `${'['.repeat(300)}_method=DELETE`],
    ['300 escaped brackets and spaces before', `${'%5B+%5D'.repeat(100)}_method=DELETE`],
    ['after another field', `a=1&[_method]=DELETE`],
  ])('%s: the method is found at every cut', (_name, body) => {
    everyCut(FORM, body, { methods: ['DELETE'], unread: false });
  });

  it.each(['x[_method]=DELETE', '[x][_method]=DELETE', '[x]=1&y]=2'])('%j names no method', (body) => {
    everyCut(FORM, body, { methods: [], unread: false });
  });
});

describe('more methods than any framework takes', () => {
  const sixteen = Array.from({ length: 16 }, (_, i) => `M${i}`);
  it('sixteen different methods are all kept', () => {
    expect(read(FORM, sixteen.map((m) => `_method=${m}`).join('&'))).toEqual({ methods: sixteen, unread: false });
  });
  it.each([
    ['a form', FORM, (names: string[]) => names.map((m) => `_method=${m}`).join('&')],
    ['JSON', JSON_TYPE, (names: string[]) => `{${names.map((m) => `"_method":"${m}"`).join(',')}}`],
  ])('%s with a seventeenth is not read, and no more are kept however many follow', (_name, headers, body) => {
    const many = Array.from({ length: 50_000 }, (_, i) => `M${i}`);
    const from = Date.now();
    const answer = read(headers, body(many));
    expect(Date.now() - from).toBeLessThan(2000);
    expect(answer).toEqual({ methods: sixteen, unread: true });
  });
});

describe('a JSON value outside ASCII', () => {
  it('is not a plain method name: the body is not read', () => {
    // The dotless i in UTF-8 (C4 B1), whose capital is I.
    everyCut(JSON_TYPE, '{"_method":"unl\xc4\xb1nk"}', { methods: [], unread: true });
  });
});

describe('a form body', () => {
  const found: Array<[string, string, string[]]> = [
    ['the field alone', '_method=DELETE', ['DELETE']],
    ['after other fields', 'a=1&b=2&_method=delete', ['DELETE']],
    ['before other fields', '_method=DELETE&a=1', ['DELETE']],
    ['separated by a semicolon', 'a=1;_method=DELETE', ['DELETE']],
    ['with its name percent-encoded', '%5Fmethod=DELETE', ['DELETE']],
    ['with every character of its name encoded', '%5F%6D%65%74%68%6F%64=DELETE', ['DELETE']],
    ['with its value percent-encoded', '_method=%44ELETE', ['DELETE']],
    ['named twice', '_method=PUT&_method=DELETE', ['PUT', 'DELETE']],
    ['as a list', '_method[]=DELETE', ['DELETE']],
    ['as PHP reads a dot', '.method=DELETE', ['DELETE']],
    ['as PHP reads a leading space', '+_method=DELETE', ['DELETE']],
    ['with an upper-case name', '_METHOD=DELETE', ['DELETE']],
    ['with white space around the value', '_method=+DELETE+', ['DELETE']],
  ];
  it.each(found)('finds %s', (_name, body, methods) => {
    everyCut(FORM, body, { methods, unread: false });
  });

  it.each([
    ['a field that only resembles it', 'my_method=DELETE&method=DELETE'],
    ['the word in a value', 'text=_method%3DDELETE'],
    ['an empty body field', 'a=&b'],
  ])('finds nothing in %s', (_name, body) => {
    everyCut(FORM, body, { methods: [], unread: false });
  });

  it('says a value too long to be a method was not read', () => {
    everyCut(FORM, `_method=${'D'.repeat(400)}`, { methods: [], unread: true });
  });

  it('reads a body with no content type as a form, as Rack does', () => {
    expect(read({}, '_method=DELETE')).toEqual({ methods: ['DELETE'], unread: false });
  });

  it('holds a bounded amount however long a field is', () => {
    const scanner = bodyScannerFor({ 'content-length': '1', ...FORM })!;
    const piece = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 32; i++) scanner.push(piece);
    scanner.push(Buffer.from('&_method=DELETE'));
    expect(scanner.end()).toEqual({ methods: ['DELETE'], unread: false });
  });
});

describe('a JSON body', () => {
  const found: Array<[string, string, string[]]> = [
    ['the key alone', '{"_method":"DELETE"}', ['DELETE']],
    ['with white space', '{ "_method" :\n "delete" }', ['DELETE']],
    ['after other keys', '{"a":{"b":[1,2,{"c":"}"}]},"t":"x\\"y","_method":"DELETE"}', ['DELETE']],
    ['with an escaped key', '{"\\u005fmethod":"DELETE"}', ['DELETE']],
    ['with an escaped value', '{"_method":"\\u0044ELETE"}', ['DELETE']],
    ['named twice', '{"_method":"PUT","_method":"DELETE"}', ['PUT', 'DELETE']],
  ];
  it.each(found)('finds %s', (_name, body, methods) => {
    everyCut(JSON_TYPE, body, { methods, unread: false });
  });

  it.each([
    ['a nested key', '{"a":{"_method":"DELETE"}}'],
    ['the key inside a list', '[{"_method":"DELETE"}]'],
    ['the word in a value', '{"text":"set \\"_method\\":\\"DELETE\\" in the form","k":"_method"}'],
    ['a value that is the key name', '{"a":"_method","b":"DELETE"}'],
    ['a key that only resembles it', '{"my_method":"DELETE"}'],
  ])('finds nothing in %s', (_name, body) => {
    everyCut(JSON_TYPE, body, { methods: [], unread: false });
  });

  it.each([
    ['a list', '{"_method":["DELETE"]}'],
    ['a number', '{"_method":1}'],
    ['an object', '{"_method":{"a":"DELETE"}}'],
    ['a string too long to be a method', `{"_method":"${'D'.repeat(400)}"}`],
  ])('says the value was not read when it is %s', (_name, body) => {
    everyCut(JSON_TYPE, body, { methods: [], unread: true });
  });

  it('reads a +json type', () => {
    expect(read({ 'content-type': 'application/vnd.api+json' }, '{"_method":"DELETE"}')).toEqual({ methods: ['DELETE'], unread: false });
  });
});

describe('a multipart body', () => {
  it.each([
    ['with the field', field('_method', 'DELETE') + '--XbX--\r\n'],
    ['an ordinary upload', part('Content-Disposition: form-data; name="f"; filename="a.txt"\r\nContent-Type: text/plain', 'data') + '--XbX--\r\n'],
    ['one byte', 'x'],
  ])('is not read whatever it holds, and says so: %s', (_name, body) => {
    everyCut(MULTI, body, { methods: [], unread: true });
  });

  it.each([
    'multipart/form-data',
    'multipart/form-data; boundary="a;b"',
    'Multipart/Mixed; boundary=x',
    'application/x-www-form-urlencoded; x="multipart/"',
    'multipart/form-data; boundary=XbX; charset=utf-8',
  ])('under any content type that says multipart: %s', (type) => {
    expect(read({ 'content-type': type }, '_method=DELETE')).toEqual({ methods: [], unread: true });
  });

  it('none without a body', () => {
    expect(bodyScannerFor({ ...MULTI, 'content-length': '0' })).toBeNull();
  });
});

describe('which bodies are read', () => {
  it('none without a body', () => {
    expect(bodyScannerFor({ 'content-type': 'application/json' })).toBeNull();
    expect(bodyScannerFor({ 'content-type': 'application/json', 'content-length': '0' })).toBeNull();
  });
  it('none of a type no framework reads a method from', () => {
    expect(bodyScannerFor({ 'content-type': 'application/octet-stream', 'content-length': '5' })).toBeNull();
    expect(bodyScannerFor({ 'content-type': 'text/plain', 'transfer-encoding': 'chunked' })).toBeNull();
  });
  it('a compressed body of such a type is not read, and says so', () => {
    const scanner = bodyScannerFor({ 'content-type': 'application/json', 'content-length': '5', 'content-encoding': 'gzip' })!;
    scanner.push(Buffer.from('xxxxx'));
    expect(scanner.end()).toEqual({ methods: [], unread: true });
  });
  it('a type is matched loosely', () => {
    expect(read({ 'content-type': 'Application/X-WWW-Form-Urlencoded ; charset=utf-8' }, '_method=DELETE')?.methods).toEqual(['DELETE']);
    expect(read({ 'content-type': 'multipart/related; boundary=XbX' }, field('_method', 'DELETE') + '--XbX--')).toEqual({ methods: [], unread: true });
  });
  it('a transfer coding besides chunked, or a character set the field looks different in, is not read, and says so', () => {
    const not = { methods: [], unread: true };
    expect(read({ 'content-type': 'application/x-www-form-urlencoded', 'transfer-encoding': 'gzip, chunked' }, 'x')).toEqual(not);
    expect(read({ 'content-type': 'application/x-www-form-urlencoded; charset=utf-16' }, 'x')).toEqual(not);
    expect(read({ 'content-type': 'application/json; charset="UTF-16LE"' }, '{}')).toEqual(not);
    expect(read({ 'content-type': 'application/json; charset=utf-8; charset=ibm037' }, '{}')).toEqual(not);
    for (const charset of ['utf-8', 'UTF8', 'us-ascii', 'ISO-8859-1', 'windows-1252']) {
      expect(read({ 'content-type': `application/x-www-form-urlencoded; charset=${charset}` }, '_method=DELETE')).toEqual({ methods: ['DELETE'], unread: false });
    }
    expect(read({ 'content-type': 'application/x-www-form-urlencoded', 'transfer-encoding': 'chunked' }, '_method=DELETE')?.methods).toEqual(['DELETE']);
  });
  it('a body with no content type as it was sent is a form, whatever a header spelled with an underscore says', () => {
    const sent = { 'content-length': '14', content_type: 'text/plain' };
    const view = { ...sent, 'content-type': ['text/plain'] as unknown as string };
    const scanner = bodyScannerFor(view, sent)!;
    scanner.push(Buffer.from('_method=DELETE'));
    expect(scanner.end()).toEqual({ methods: ['DELETE'], unread: false });
  });

  it('every type the header mentions gets its reader', () => {
    expect(read({ 'content-type': 'application/x-www-form-urlencoded; x=json' }, '_method=DELETE')?.methods).toEqual(['DELETE']);
    expect(read({ 'content-type': 'application/json; x=urlencoded' }, '{"_method":"DELETE"}')?.methods).toEqual(['DELETE']);
    expect(read({ 'content-type': 'text/json, application/x-www-form-urlencoded' }, '_method=PUT')?.methods).toEqual(['PUT']);
    // Headers that arrive as a list (one spelled with an underscore beside the real one) are read together.
    expect(read({ 'content-type': ['text/plain', 'application/json'] as unknown as string }, '{"_method":"DELETE"}')?.methods).toEqual(['DELETE']);
    expect(read({ 'content-type': ['application/json', 'multipart/form-data; boundary=XbX'] as unknown as string }, '{"_method":"DELETE"}')).toEqual({ methods: [], unread: true });
  });

  it('spaces before a form field name are not counted, however many and however written, at every cut', () => {
    const body = `a=1&${'+'.repeat(200)}${'%20'.repeat(200)}${' '.repeat(200)}_method=DELETE`;
    for (let cut = 0; cut <= body.length; cut += 7) {
      const scanner = bodyScannerFor({ 'content-length': '1', 'content-type': 'application/x-www-form-urlencoded' })!;
      scanner.push(Buffer.from(body.slice(0, cut)));
      scanner.push(Buffer.from(body.slice(cut)));
      expect(scanner.end(), `cut at ${cut}`).toEqual({ methods: ['DELETE'], unread: false });
    }
  });
});
