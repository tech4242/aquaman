/**
 * What policy has to read of an AWS request beyond its method and path.
 *
 * Many AWS APIs answer every action on one path. The action is then named in
 * the `X-Amz-Target` header (the JSON protocols), in an `Action` parameter of
 * the query or of a form body (the query protocol), and an S3 multi-object
 * delete names the objects it deletes in its body. A rule on method and path
 * alone would allow all of them alike, so each is read here and evaluated.
 * Anything that cannot be read with certainty answers `null`, and the caller
 * refuses the request for a service that has rules.
 */

import type { IncomingHttpHeaders } from 'node:http';

const ACTION_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

function queryValues(search: string, name: string): string[] | null {
  try {
    return new URLSearchParams(search.replace(/^\?/, '')).getAll(name);
  } catch {
    return null;
  }
}

/** The actions the headers and the query name: the part of `X-Amz-Target` after its last dot, and every `Action` parameter. */
export function awsHeaderActions(headers: IncomingHttpHeaders, search: string): string[] | null {
  const actions: string[] = [];
  const target = headers['x-amz-target'];
  if (target !== undefined) {
    // A repeated header arrives joined with a comma; which of the two AWS reads is not ours to guess.
    if (typeof target !== 'string' || !ACTION_NAME.test(target)) return null;
    actions.push(target.slice(target.lastIndexOf('.') + 1));
  }
  const named = queryValues(search, 'Action');
  if (named === null || named.some((a) => !ACTION_NAME.test(a))) return null;
  return [...actions, ...named];
}

/** Which kind of body decides what the request does, if any. */
export function awsBodyKind(method: string, headers: IncomingHttpHeaders, search: string, signingName: string): 'form' | 's3-delete' | null {
  if (method.toUpperCase() !== 'POST') return null;
  const type = String(headers['content-type'] ?? '').toLowerCase();
  if (type.startsWith('application/x-www-form-urlencoded')) return 'form';
  if (signingName === 's3' && (queryValues(search, 'delete') ?? ['']).length > 0) return 's3-delete';
  return null;
}

/** Every `Action` a form body names. */
export function formBodyActions(body: Buffer): string[] | null {
  const named = queryValues(body.toString('latin1'), 'Action');
  if (named === null || named.some((a) => !ACTION_NAME.test(a))) return null;
  return named;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * The object keys an S3 `Delete` document names. Only the plain form is
 * read: elements without a prefix, text, and the five named and the numeric
 * character references. A document with a comment, a CDATA section, a
 * DOCTYPE, a processing instruction after the declaration or a prefixed
 * element could say something else to S3's parser than to this one, so it
 * answers `null`.
 */
export function s3DeleteKeys(body: Buffer): string[] | null {
  const text = body.toString('utf8').replace(/^﻿?\s*<\?xml[^?]*\?>/, '');
  if (/<!|<\?|<\/?[A-Za-z_][\w.-]*:/.test(text)) return null;
  const keys: string[] = [];
  for (const match of text.matchAll(/<Key(?:\s[^>]*)?>([^<]*)<\/Key\s*>/g)) {
    let bad = false;
    const key = match[1].replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (_whole: string, ref: string) => {
      if (ref[0] !== '#') {
        if (!(ref in ENTITIES)) bad = true;
        return ENTITIES[ref] ?? '';
      }
      const code = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!(code > 0 && code <= 0x10ffff)) { bad = true; return ''; }
      return String.fromCodePoint(code);
    });
    // An ampersand that is not part of a reference is not well-formed XML.
    if (bad || match[1].replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, '').includes('&')) return null;
    keys.push(key);
  }
  // Every `Key` element was read, or the document is not one this reader understands.
  const opened = (text.match(/<Key[\s>/]/g) ?? []).length;
  return opened === keys.length ? keys : null;
}
