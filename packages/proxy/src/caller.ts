/**
 * Who is calling the proxy, and what each kind of caller may reach.
 *
 * A request's caller is decided once, from the listener it arrived on and the
 * token it presented, and every endpoint is then checked against the table
 * below. The table is default-deny: a kind that is not listed for an endpoint
 * does not reach it, so a new way in (a new listener, a new token) starts with
 * forwarding and the health check and nothing else until a line here says
 * otherwise. Trust is never "everything that is not the loopback listener".
 */

import type { AgentHost } from './core/credentials/agent-access.js';

export type Caller =
  /** The owner-only Unix socket: the person, or software running as them. */
  | { kind: 'operator' }
  /** The loopback listener with an agent host's token, or the socket on behalf of one (`ON_BEHALF_HEADER`). `host` is absent for the shared token, which does not say who holds it. */
  | { kind: 'loopback'; host?: AgentHost }
  /** The loopback listener with the route token: a program routed with `--via-proxy`. */
  | { kind: 'route' }
  /** The loopback listener with a project's own token, which stands where one of its keys was. */
  | { kind: 'project'; name: string; id: string }
  /** A named agent with a socket of its own. No listener creates this kind yet. */
  | { kind: 'agent'; name: string }
  /** The loopback listener with no valid token. */
  | { kind: 'anonymous' };

export type CallerKind = Caller['kind'];

/** `POST` here makes the proxy forget the credential values it holds in memory. */
export const CACHE_DROP_PATH = '/_cache/drop';

/** `POST` here lists, moves, puts back, replaces or revokes the keys of projects (move/keys-endpoint.ts). */
export const KEYS_PATH = '/_keys';

/**
 * On the socket, the agent host that a program there works for: what
 * aquaman's plugin inside OpenClaw sends for the gateway is OpenClaw's
 * request. Saying so only takes rights away, so it is believed as it is.
 */
export const ON_BEHALF_HEADER = 'x-aquaman-agent';

export const CALLER_KINDS: readonly CallerKind[] = ['operator', 'loopback', 'route', 'project', 'agent', 'anonymous'];

export const ENDPOINTS = [
  'health',
  'hostmap',
  'broker.resolve',
  'broker.available',
  'broker.route',
  'broker.request',
  'service.consent',
  'services.approve',
  'vault.unlock',
  'vault.lock',
  'cache.drop',
  'keys',
  'forward',
] as const;

export type Endpoint = (typeof ENDPOINTS)[number];

const ALLOWED: Record<Endpoint, readonly CallerKind[]> = {
  // Liveness, with no token: local tooling and the Hermes plugin read it.
  health: ['operator', 'loopback', 'route', 'project', 'agent', 'anonymous'],
  hostmap: ['operator', 'loopback'],
  // Hands out a value. Over loopback the scope narrows it further.
  'broker.resolve': ['operator', 'loopback'],
  'broker.available': ['operator', 'loopback'],
  // Hands out the route token, raises a dialog, takes or drops a vault session.
  'broker.route': ['operator'],
  'broker.request': ['operator'],
  'service.consent': ['operator'],
  'services.approve': ['operator'],
  'vault.unlock': ['operator'],
  'vault.lock': ['operator'],
  // Makes every next use read the vault again, which on some vaults asks a person.
  'cache.drop': ['operator'],
  // Moves keys out of project files and back, after a person said yes.
  keys: ['operator'],
  // Which services a kind may forward to is decided where forwarding starts.
  forward: ['operator', 'loopback', 'route', 'project', 'agent'],
};

export function mayCall(caller: Caller, endpoint: Endpoint): boolean {
  return ALLOWED[endpoint].includes(caller.kind);
}

/** The one kind that may be handed values, shown dialogs and given the vault. */
export function isOperator(caller: Caller): boolean {
  return caller.kind === 'operator';
}

/** The caller as it is written into a record: `operator`, `loopback`, `route`, `project:<name>`, `agent:<name>` (an agent host with its own token too). */
export function callerLabel(caller: Caller): string {
  if (caller.kind === 'loopback' && caller.host) return `agent:${caller.host}`;
  return caller.kind === 'agent' || caller.kind === 'project' ? `${caller.kind}:${caller.name}` : caller.kind;
}

/** The endpoint a request addresses. Anything that is not a named endpoint is a request to forward. */
export function endpointFor(url: string, method: string | undefined, paths: { consent: string; approve: string; unlock: string; lock: string }): Endpoint {
  const bare = url.length > 1 && url.endsWith('/') ? url.slice(0, -1) : url;
  if (bare === '/_health') return 'health';
  if (bare === '/_hostmap') return 'hostmap';
  if (method === 'POST') {
    if (bare === '/broker/resolve') return 'broker.resolve';
    if (bare === '/broker/available') return 'broker.available';
    if (bare === '/broker/route') return 'broker.route';
    if (bare === '/broker/request') return 'broker.request';
    if (bare === paths.consent) return 'service.consent';
    if (bare === paths.approve) return 'services.approve';
    if (bare === paths.unlock) return 'vault.unlock';
    if (bare === paths.lock) return 'vault.lock';
    if (bare === CACHE_DROP_PATH) return 'cache.drop';
    if (bare === KEYS_PATH) return 'keys';
  }
  return 'forward';
}
