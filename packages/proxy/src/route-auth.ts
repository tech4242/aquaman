/**
 * Which credentials a program can be routed to, and how the proxy reads its
 * own token out of an HTTP basic `Authorization` value.
 *
 * A routed program holds a route token where its secret would be. For a
 * header service that is the whole header value. For a basic service the
 * client library builds `Basic base64(user:password)` itself, so the token
 * arrives as one half of that pair and has to be decoded to be recognised.
 * For a sigv4 service it is the access key id in the credential scope
 * (sigv4.ts reads that header).
 */

import type { ServiceDefinition } from './service-registry.js';

/** Base64 characters allowed in an inbound Basic value. A user name plus a token fits many times over. */
const MAX_BASIC_BASE64_LENGTH = 1024;

/**
 * The vault keys a route may name for a service: the ones a program presents
 * the route token in place of. A header service has one. A basic service has
 * the user name and, when it declares one, the password. A sigv4 service has
 * the access key id only: the secret access key never leaves the client, so
 * a token put there would never reach the proxy. Other auth modes are not
 * routable.
 */
export function routableKeys(def: Pick<ServiceDefinition, 'authMode' | 'credentialKey' | 'additionalCredentialKeys'>): string[] {
  const mode = def.authMode ?? 'header';
  if (mode === 'header' || mode === 'sigv4') return [def.credentialKey];
  if (mode === 'basic') {
    const password = def.additionalCredentialKeys?.[0];
    return password ? [def.credentialKey, password] : [def.credentialKey];
  }
  return [];
}

/**
 * The vault keys that must be stored before a route is handed out: every key
 * the proxy adds to a request. For sigv4 that is the secret access key too,
 * which is not routable itself; a session token is optional. A header the
 * definition names (Twitch's `Client-Id`) counts, because the API refuses a
 * request without it.
 */
export function routeRequiredKeys(def: Pick<ServiceDefinition, 'authMode' | 'credentialKey' | 'additionalCredentialKeys' | 'additionalHeaders'>): string[] {
  if (def.authMode === 'sigv4') {
    const secret = def.additionalCredentialKeys?.[0];
    return secret ? [def.credentialKey, secret] : [def.credentialKey];
  }
  return [...new Set([...routableKeys(def), ...Object.values(def.additionalHeaders ?? {}).map((h) => h.credentialKey)])];
}

/** What to tell someone who routed a key the proxy does not inject for the service. */
export function routeKeyMismatch(service: string, keys: readonly string[], key: string, mode?: ServiceDefinition['authMode']): { error: string; fix: string } {
  const refs = keys.map((k) => `aquaman://${service}/${k}`);
  if (mode === 'sigv4') {
    return {
      error: `A program is routed to ${service} by ${service}/${keys[0]}, the one field of an AWS signature it sends; ${service}/${key} stays in the vault and the proxy signs with it`,
      fix: `Use ${refs[0]}`,
    };
  }
  return {
    error: `The proxy injects ${keys.map((k) => `${service}/${k}`).join(' and ')} for this service, not ${service}/${key}`,
    fix: `Use ${refs.join(' or ')}`,
  };
}

/**
 * Read `Basic <base64(user:password)>` strictly. Returns null for anything
 * that is not exactly that: another scheme, more than one space after it,
 * anything after the value, characters outside the base64
 * alphabet, wrong padding, an encoding that does not round-trip, input past
 * the length cap, or a decoded value without a colon. A value two decoders
 * could read differently is never accepted as carrying the token.
 */
export function parseBasicAuthorization(value: string | undefined): { user: string; password: string } | null {
  if (typeof value !== 'string') return null;
  // The scheme name is case-insensitive (RFC 9110); everything after it is exact.
  const match = /^basic ([A-Za-z0-9+/]{2,}={0,2})$/i.exec(value);
  if (!match) return null;
  const encoded = match[1];
  if (encoded.length > MAX_BASIC_BASE64_LENGTH || encoded.length % 4 !== 0) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return null;
  // One byte per character, so a non-ASCII user name cannot shift where the colon is.
  const decoded = bytes.toString('latin1');
  const colon = decoded.indexOf(':');
  if (colon === -1) return null;
  return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/** The two places a basic client may have put a token: the user name and the password. */
export function basicTokenCandidates(value: string | undefined): string[] {
  const parsed = parseBasicAuthorization(value);
  return parsed ? [parsed.user, parsed.password] : [];
}

/**
 * True when a header value holds one of the given tokens inside a Basic
 * value. Used to decide what must not go upstream, so it decodes leniently
 * (any case of the scheme, any spacing, either base64 alphabet, anywhere in
 * the value): refusing to forward too much costs nothing, forwarding a token
 * the strict reader would have rejected does.
 */
export function basicValueCarries(value: string, tokens: readonly string[]): boolean {
  const pattern = /basic\s+([A-Za-z0-9+/_=-]+)/gi;
  for (const match of value.matchAll(pattern)) {
    const decoded = Buffer.from(match[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1');
    if (tokens.some((t) => decoded.includes(t))) return true;
  }
  return false;
}

/** Every well-formed `%XX` decoded, byte for byte, and anything else left as it is: one bad escape elsewhere must not hide a token. */
export function percentDecodedOnce(text: string): string {
  return text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** How many times a text is percent-decoded when it is searched; a token escaped more often than that is escaped on purpose, by its holder. */
const DECODE_ROUNDS = 6;

/**
 * True when `text` holds one of `tokens`: as it is, percent-encoded any
 * number of times up to `DECODE_ROUNDS`, or inside base64 (either alphabet,
 * at any byte offset, with or without a scheme word before it). These are
 * the forms a client or a library produces on its way to a header or a URL;
 * the search is for a token that got somewhere it should not, and what it
 * finds is not forwarded.
 */
export function textCarries(text: string, tokens: readonly string[], shape?: RegExp): boolean {
  const holds = (t: string): boolean => tokens.some((token) => t.includes(token)) || (shape?.test(t) ?? false);
  let form = text;
  for (let round = 0; round <= DECODE_ROUNDS; round++) {
    if (holds(form)) return true;
    // A run of base64 characters long enough to hold a token. Where the token starts inside the encoded bytes is not known, so each of the four offsets is decoded.
    for (const match of form.matchAll(/[A-Za-z0-9+/_-]{16,}/g)) {
      const run = match[0].replace(/-/g, '+').replace(/_/g, '/');
      for (let skip = 0; skip < 4; skip++) {
        const decoded = Buffer.from(run.slice(skip), 'base64').toString('latin1');
        if (holds(decoded)) return true;
      }
    }
    const next = percentDecodedOnce(form);
    if (next === form) return false;
    form = next;
  }
  return false;
}

/**
 * The byte strings that mean `token` is in a body: the token itself and its
 * base64 form at each of the three byte offsets a surrounding text can put
 * it at, in both alphabets. A body can be large and binary, so it is searched
 * for these fixed strings and not decoded.
 */
export function tokenNeedles(token: string): Buffer[] {
  const needles = new Set<string>([token]);
  for (let offset = 0; offset < 3; offset++) {
    const encoded = Buffer.concat([Buffer.alloc(offset), Buffer.from(token, 'latin1')]).toString('base64').replace(/=+$/, '');
    // The characters at either end that also depend on the neighbouring bytes are left out.
    const core = encoded.slice([0, 2, 3][offset], (offset + token.length) % 3 === 0 ? undefined : -1);
    needles.add(core);
    needles.add(core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return [...needles].map((n) => Buffer.from(n, 'latin1'));
}

/**
 * Watches a body that is passed on in pieces for any of `needles`. `push`
 * answers what may be sent on, keeping back the last bytes that could be the
 * start of a needle, or `null` once a needle was seen: nothing of the needle
 * has been sent then, and nothing more must be.
 */
export function bodyGuard(needles: readonly Buffer[]): { push(chunk: Buffer): Buffer | null; end(): Buffer | null } {
  const keep = Math.max(0, ...needles.map((n) => n.length - 1));
  let held: Buffer = Buffer.alloc(0);
  let found = false;
  const carries = (data: Buffer) => needles.some((n) => data.includes(n));
  return {
    push(chunk) {
      if (found) return null;
      const view = held.length ? Buffer.concat([held, chunk]) : chunk;
      if (carries(view)) { found = true; return null; }
      const cut = Math.max(0, view.length - keep);
      held = Buffer.from(view.subarray(cut));
      return view.subarray(0, cut);
    },
    end() {
      if (found) return null;
      const rest = held;
      held = Buffer.alloc(0);
      return rest;
    },
  };
}
