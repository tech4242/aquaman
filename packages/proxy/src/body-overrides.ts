/**
 * The methods a request body names for the upstream.
 *
 * Some frameworks take the real method of a request from a `_method` field
 * of its body: Rack and Rails from a form or multipart body, Symfony and
 * Laravel from those and, in Laravel, from a JSON body, Phoenix from any
 * parsed body. For a service whose policy says its upstream does that
 * (`methodInBody`), a rule that denies `DELETE` has to see such a request as
 * a DELETE, and its audit entry has to say so.
 *
 * A form body and a JSON body are read. A multipart body is not: where a
 * part begins and what it is called is read differently by every parser, so
 * such a body is `unread` whatever it holds, and is refused.
 *
 * A body is read in pieces, as it passes, and a reader holds a bounded
 * amount whatever the size of the body. Each reader answers the methods it
 * found and `unread` when the body named a method in a way it could not
 * read with certainty; the caller refuses such a request for a service that
 * has rules.
 */

import type { IncomingHttpHeaders } from 'node:http';

export interface BodyOverrides {
  methods: string[];
  unread: boolean;
}

export interface BodyScanner {
  /** Take the next piece of the body. */
  push(chunk: Buffer): void;
  /** The body has ended: what it named. May be called more than once. */
  end(): BodyOverrides;
  /** What has been found so far. */
  soFar(): BodyOverrides;
}

/** The longest value read as a method list. */
const VALUE_MAX = 64;
/** The longest field name looked at; `_method` with every character escaped is far shorter. */
const NAME_MAX = 256;

/**
 * Whether a field name is the override parameter to some framework. PHP
 * drops leading spaces from a name and turns a space, a dot or an unmatched
 * `[` into `_`, so `.method` arrives as `_method` there; `_method[]` is the
 * same field as a list. Rack 2 and the `qs` parser drop the brackets a name
 * begins with and the closing ones it ends with, so `[_method]` and
 * `_method]` are the field there.
 */
export function isMethodField(name: string): boolean {
  const n = name.replace(/\0[\s\S]*$/, '').replace(/^ +/, '').toLowerCase();
  const asPhp = (text: string): boolean => {
    const bracket = text.indexOf('[');
    const head = (bracket === -1 ? text : text.slice(0, bracket)).replace(/[ .]/g, '_');
    let tail = bracket === -1 ? '' : text.slice(bracket);
    if (tail && !tail.includes(']')) tail = '_' + tail.slice(1);
    const read = head + tail;
    return read === '_method' || read.startsWith('_method[');
  };
  return asPhp(n) || asPhp(n.replace(/^[[\]]+/, '').replace(/^([^[\]]+)\]+$/, '$1'));
}

/** More methods than this in one body is no list a framework takes: the body counts as not read, and no more are kept. */
const METHODS_MAX = 16;

class Found {
  private readonly seen = new Set<string>();
  unread = false;
  add(value: string): void {
    for (const token of value.split(/[\s,;]+/)) {
      const m = token.toUpperCase();
      if (!m || this.seen.has(m)) continue;
      if (this.seen.size >= METHODS_MAX) {
        this.unread = true;
        return;
      }
      this.seen.add(m);
    }
  }
  answer(): BodyOverrides {
    return { methods: [...this.seen], unread: this.unread };
  }
}

function formDecode(text: string): string {
  const spaced = text.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    // Escapes that are not UTF-8 are decoded one byte at a time, as a lenient reader does.
    return spaced.replace(/%([0-9a-fA-F]{2})/g, (_w: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/** Nothing but spaces and brackets, in the ways a form body writes them: what a name may begin with, however much of it. */
const LEADING_SPACES = /^(?:\+| |%20|\[|\]|%5b|%5d)+$/i;
const A_BRACKET = /\[|\]|%5b|%5d/i;

/** `a=1&_method=DELETE`: pairs separated by `&` or `;`. */
function formScanner(): BodyScanner {
  const found = new Found();
  let name = '';
  let value = '';
  let inValue = false;
  let valueCut = false;
  const pairEnds = () => {
    // A name that was cut is `_method[` followed by a long index, or not the field.
    if (isMethodField(formDecode(name))) {
      if (valueCut) found.unread = true;
      else found.add(formDecode(value));
    }
    name = '';
    value = '';
    inValue = false;
    valueCut = false;
  };
  return {
    push(chunk) {
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk[i];
        if (c === 0x26 || c === 0x3b) { pairEnds(); continue; }
        if (!inValue && c === 0x3d) { inValue = true; continue; }
        if (inValue) {
          if (value.length < VALUE_MAX * 3) value += String.fromCharCode(c);
          else valueCut = true;
        } else if (name.length < NAME_MAX) {
          name += String.fromCharCode(c);
          // PHP drops the spaces a name begins with and Rack 2 the brackets,
          // however many: they are not counted, and one bracket stands for
          // all of them, so a name is never cut before its own first character.
          if (LEADING_SPACES.test(name)) name = A_BRACKET.test(name) ? '[' : '';
        }
      }
    },
    end() {
      pairEnds();
      return found.answer();
    },
    soFar: () => found.answer(),
  };
}

/** A JSON body: a `_method` key of the outermost object. */
function jsonScanner(): BodyScanner {
  const found = new Found();
  let depth = 0;
  let inString = false;
  let escaped = false;
  /** Raw text of the string being read, when it is a key or the value of `_method` at depth 1. */
  let text: string | null = null;
  let textCut = false;
  /** At depth 1: is the next string a key, and was the last key `_method`? */
  let expectKey = false;
  let wanted = false;
  let afterColon = false;
  const decoded = (raw: string): string | null => {
    try {
      return JSON.parse(`"${raw}"`) as string;
    } catch {
      return null;
    }
  };
  const stringEnds = () => {
    if (text === null) return;
    const raw = text;
    const cut = textCut;
    text = null;
    textCut = false;
    if (expectKey) {
      const key = cut ? null : decoded(raw);
      wanted = key !== null && isMethodField(key);
      expectKey = false;
      return;
    }
    if (wanted && afterColon) {
      // The bytes were kept one to a character; a value with any outside ASCII is not a plain method name.
      const value = cut || /[^\x00-\x7f]/.test(raw) ? null : decoded(raw);
      if (value === null) found.unread = true;
      else found.add(value);
      wanted = false;
      afterColon = false;
    }
  };
  return {
    push(chunk) {
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (c === 0x5c) escaped = true;
          else if (c === 0x22) { inString = false; stringEnds(); continue; }
          if (text !== null) {
            if (text.length < NAME_MAX) text += String.fromCharCode(c);
            else textCut = true;
          }
          continue;
        }
        if (c === 0x22) {
          inString = true;
          text = depth === 1 && (expectKey || (wanted && afterColon)) ? '' : null;
          continue;
        }
        if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
        if (depth === 1 && wanted && afterColon) {
          // The value of `_method` is not a string: a list, a number, an object.
          found.unread = true;
          wanted = false;
          afterColon = false;
        }
        if (c === 0x7b || c === 0x5b) {
          depth++;
          if (depth === 1) expectKey = c === 0x7b;
        } else if (c === 0x7d || c === 0x5d) {
          depth--;
        } else if (depth === 1 && c === 0x3a) {
          afterColon = true;
        } else if (depth === 1 && c === 0x2c) {
          expectKey = true;
          wanted = false;
          afterColon = false;
        }
      }
    },
    end: () => found.answer(),
    soFar: () => found.answer(),
  };
}

/** Several readers over one body: what any of them finds. */
function together(scanners: BodyScanner[]): BodyScanner {
  if (scanners.length === 1) return scanners[0];
  const merge = (answers: BodyOverrides[]): BodyOverrides => ({
    methods: [...new Set(answers.flatMap((a) => a.methods))],
    unread: answers.some((a) => a.unread),
  });
  return {
    push(chunk) {
      for (const scanner of scanners) scanner.push(chunk);
    },
    end: () => merge(scanners.map((scanner) => scanner.end())),
    soFar: () => merge(scanners.map((scanner) => scanner.soFar())),
  };
}

const NOT_READ: BodyOverrides = { methods: [], unread: true };
const notRead = (): BodyScanner => ({ push() {}, end: () => NOT_READ, soFar: () => NOT_READ });

/** The character sets in which the bytes of `_method=DELETE` are the ones the readers look for. */
const READABLE_CHARSET = /^(?:utf-?8|us-ascii|ascii|latin1|iso-8859-\d{1,2}|windows-125\d|koi8-[ru])$/;

/**
 * The reader for a request's body, or null when no framework reads a method
 * out of a body of this type. The upstream's own reading of the header is
 * not known, so every type the header mentions anywhere gets its reader (a
 * form type with a parameter that says `json` is still a form to whoever
 * takes the type before the `;`), and a body with no content type is a form
 * to Rack. A body that is not the bytes the upstream will parse is not
 * read: one with a content or transfer coding, or in a character set where
 * the field looks different.
 */
export function bodyScannerFor(headers: IncomingHttpHeaders, sent: IncomingHttpHeaders = headers): BodyScanner | null {
  const length = headers['content-length'];
  if (length !== undefined && Number(length) === 0 && headers['transfer-encoding'] === undefined) return null;
  if (length === undefined && headers['transfer-encoding'] === undefined) return null;
  const type = String(headers['content-type'] ?? '').toLowerCase();
  const scanners: BodyScanner[] = [];
  if (type.includes('multipart')) return notRead();
  if (type.includes('json')) scanners.push(jsonScanner());
  // No content type as the request was sent counts too: a server that drops
  // a header spelled with `_` sees none, whatever the view with `-` says.
  if (type.includes('urlencoded') || type.trim() === '' || String(sent['content-type'] ?? '').trim() === '') scanners.push(formScanner());
  if (scanners.length === 0) return null;
  // A compressed body is read by the upstream after decoding, and not here.
  const coded = (value: unknown, plain: string) =>
    String(value ?? '').toLowerCase().split(',').map((part) => part.trim()).some((part) => part !== '' && part !== plain);
  if (coded(headers['content-encoding'], 'identity') || coded(headers['transfer-encoding'], 'chunked')) return notRead();
  for (const m of type.matchAll(/charset\s*=\s*"?([^";,\s]*)/g)) {
    if (!READABLE_CHARSET.test(m[1])) return notRead();
  }
  return together(scanners);
}
