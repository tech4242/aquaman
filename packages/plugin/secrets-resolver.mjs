#!/usr/bin/env node
/**
 * SecretRef exec resolver for the aquaman OpenClaw plugin (v0.14.0+).
 *
 * Speaks the OpenClaw secret-provider exec protocol (protocolVersion 1,
 * verified against openclaw 2026.6.10 `resolveExecRefs`/`runExecResolver`;
 * re-verified 2026-08-03 against gateway/secrets docs — protocol unchanged
 * through 2026.7.2-beta):
 *   stdin:  {"protocolVersion":1,"provider":"aquaman","ids":["anthropic/api_key",...]}
 *   stdout: {"protocolVersion":1,"values":{"<id>":"<value>",...},"errors":{...}}
 *
 * It NEVER returns a real credential. It returns the aquaman loopback token
 * for a reference whose endpoint in openclaw.json is the proxy's listener,
 * else the static placeholder: OpenClaw sends a resolved credential to
 * whatever endpoint the config names, and the token is for the proxy only.
 * A config this script cannot read whole (missing, not strict JSON, or with
 * `$include`) gets the placeholder for every reference.
 * Both are markers the proxy strips before injecting the real key from the
 * vault:
 *   - loopback token: OpenClaw's model transport calls the proxy's loopback
 *     listener (models.providers.<svc>.baseUrl), which is token-gated, so the
 *     token has to travel as the provider api key — exactly as on the Hermes
 *     path. It is a capability to reach 127.0.0.1, not a credential.
 *   - placeholder: no listener configured (legacy sentinel/UDS path).
 *
 * The token is read from aquaman's config.yaml with a tiny hand-rolled
 * parser: this script must stay dependency-free, must never contact the vault
 * or the network, and must still resolve when the daemon isn't running (the
 * gateway resolves its secrets snapshot eagerly at startup). Any read problem
 * falls back to the placeholder rather than failing the gateway's startup.
 *
 * The gateway spawns it as `${node} ./dist/secrets-resolver.mjs` inside the
 * plugin root with a near-empty child env, entrypoint permission-checked —
 * so the config path is resolved from AQUAMAN_CONFIG_DIR when passed through,
 * else from the OS home directory (os.homedir() works without $HOME).
 * OpenClaw's own config is found the same way, from OPENCLAW_CONFIG_PATH and
 * OPENCLAW_STATE_DIR, which the manifest also passes through.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const PLACEHOLDER = 'aquaman-proxy-managed';
const PROTOCOL_VERSION = 1;
const DEFAULT_LOOPBACK_PORT = 8585;

/**
 * The enabled loopback listener from aquaman's config.yaml: its token and
 * port, or null. Deliberately a line scanner, not a YAML dependency: only the
 * top-level `loopback:` block is considered, and only when the listener is
 * enabled.
 */
function readLoopback() {
  try {
    const dir = process.env.AQUAMAN_CONFIG_DIR || path.join(os.homedir(), '.aquaman');
    const text = fs.readFileSync(path.join(dir, 'config.yaml'), 'utf-8');
    let inBlock = false;
    let enabled = false;
    let token = null;
    let own = null;
    let port = DEFAULT_LOOPBACK_PORT;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (/^[A-Za-z_][\w-]*\s*:/.test(line)) {
        inBlock = /^loopback\s*:/.test(line);
        continue;
      }
      if (!inBlock) continue;
      const enabledMatch = line.match(/^\s+enabled\s*:\s*(true|false)\s*$/);
      if (enabledMatch) enabled = enabledMatch[1] === 'true';
      const tokenMatch = line.match(/^\s+token\s*:\s*["']?([A-Za-z0-9._-]+)["']?\s*$/);
      if (tokenMatch) token = tokenMatch[1];
      const ownMatch = line.match(/^\s+openclawToken\s*:\s*["']?([A-Za-z0-9._-]+)["']?\s*$/);
      if (ownMatch) own = ownMatch[1];
      const portMatch = line.match(/^\s+port\s*:\s*["']?(\d{1,5})["']?\s*$/);
      if (portMatch) port = Number(portMatch[1]);
    }
    // OpenClaw's own token, or the one agent hosts share when it was set up without.
    const answer = own ?? token;
    return enabled && answer ? { token: answer, port } : null;
  } catch {
    return null; // absent/unreadable/malformed — fall back to the placeholder
  }
}

/** True when the document, at any depth, pulls settings in from another file. */
function hasIncludes(value) {
  if (Array.isArray(value)) return value.some(hasIncludes);
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([k, v]) => k === '$include' || hasIncludes(v));
}

/**
 * OpenClaw's config as this process can see all of it, or null. Null when
 * the file is missing, is not strict JSON (OpenClaw also reads JSON5), or
 * uses `$include`: then where a credential is sent cannot be told from here,
 * and no reference is answered with the token.
 */
function readOpenClawConfig() {
  try {
    const stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), '.openclaw');
    const file = process.env.OPENCLAW_CONFIG_PATH || path.join(stateDir, 'openclaw.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return hasIncludes(parsed) ? null : parsed;
  } catch {
    return null;
  }
}

/** The URL OpenClaw sends the credential behind `id` to, as configured: a string, or undefined. */
function destinationOf(config, id) {
  const slash = id.indexOf('/');
  if (slash <= 0) return undefined;
  const service = id.slice(0, slash);
  const key = id.slice(slash + 1);
  if (key === 'api_key') return config.models?.providers?.[service]?.baseUrl;
  if (key === 'bot_token') return config.channels?.[service]?.apiRoot;
  return undefined;
}

/** Whether `url` is the proxy's loopback listener: plain http, a loopback host, the listener's port. */
function isProxyUrl(url, port) {
  if (typeof url !== 'string') return false;
  const m = url.match(/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})(\/|$)/);
  return m !== null && Number(m[2]) === port;
}

/**
 * What a reference resolves to. The loopback token is a capability for the
 * local proxy, and OpenClaw sends a resolved credential to whatever endpoint
 * the config names, so the token is handed out only for a reference whose
 * endpoint is seen to be the proxy. When the config shows another endpoint,
 * or none (the provider's own host), or cannot be read in full, the answer
 * is the inert placeholder: the proxy refuses it, and `aquaman openclaw
 * doctor` says why.
 */
function valueFor(id, loopback, config) {
  if (!loopback || config === null) return PLACEHOLDER;
  return isProxyUrl(destinationOf(config, id), loopback.port) ? loopback.token : PLACEHOLDER;
}

function fail(message) {
  process.stderr.write(`aquaman secrets-resolver: ${message}\n`);
  process.exit(1);
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 256 * 1024) fail('request exceeds 256 KiB');
  }

  let request;
  try {
    request = JSON.parse(raw);
  } catch (err) {
    fail(`stdin is not valid JSON: ${err.message}`);
  }

  if (request.protocolVersion !== PROTOCOL_VERSION) {
    fail(`unsupported protocolVersion: ${JSON.stringify(request.protocolVersion)} (expected ${PROTOCOL_VERSION})`);
  }

  const ids = Array.isArray(request.ids) ? request.ids : [];
  const loopback = readLoopback();
  const config = loopback ? readOpenClawConfig() : null;
  const values = {};
  const errors = {};
  for (const id of ids) {
    if (typeof id === 'string' && id.length > 0) {
      values[id] = valueFor(id, loopback, config);
    } else {
      errors[String(id)] = { message: 'invalid ref id (expected a non-empty string like "anthropic/api_key")' };
    }
  }

  const response = { protocolVersion: PROTOCOL_VERSION, values };
  if (Object.keys(errors).length > 0) response.errors = errors;
  process.stdout.write(JSON.stringify(response));
}

main().catch((err) => fail(err && err.message ? err.message : String(err)));
