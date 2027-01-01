/**
 * A request the proxy handled, as an entry in the audit log.
 */

import { createHash } from 'node:crypto';
import type { AuditLogger } from './core/audit/logger.js';
import type { RequestInfo } from './daemon.js';
import type { CredentialAccess, PrunedSummary } from './core/types.js';

export function auditOperation(method: string): 'read' | 'rotate' | 'use' {
  if (method === 'BROKER') return 'read';
  // A broker request stores or declares a credential; the rest are a person's decisions too.
  if (method === 'BROKER_REQUEST' || method === 'SERVICE_CONSENT' || method === 'SERVICE_APPROVAL' || method === 'VAULT_UNLOCK' || method === 'VAULT_LOCK' || method === 'CACHE_DROP' || method === 'PROJECT_KEY') return 'rotate';
  return 'use';
}

const INTERNAL_METHODS = new Set(['BROKER', 'BROKER_ROUTE', 'BROKER_REQUEST', 'SERVICE_CONSENT', 'SERVICE_APPROVAL', 'VAULT_UNLOCK', 'VAULT_LOCK', 'CACHE_DROP', 'PROJECT_KEY', 'REFUSED', 'CALLER_BUSY']);
const AUDIT_PATH_MAX = 512;
/** An error text can repeat the path and what an upstream answered; neither may set the size of an entry. */
const AUDIT_ERROR_MAX = 1024;

/** What a command said of itself (`CredentialAccess.by`), as far as it is fit for the log: anything else in it is left out. */
export function saidOfItself(by: unknown): { by?: NonNullable<CredentialAccess['by']> } {
  if (by === null || typeof by !== 'object') return {};
  const { agent, project, run } = by as Record<string, unknown>;
  const said = {
    ...(typeof agent === 'string' && /^[a-z][a-z-]{0,31}$/.test(agent) ? { agent } : {}),
    ...(typeof project === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._@-]{0,79}$/u.test(project) ? { project } : {}),
    ...(typeof run === 'string' && /^[0-9a-f-]{36}$/.test(run) ? { run } : {}),
  };
  return Object.keys(said).length ? { by: said } : {};
}

/**
 * One request as an audit entry: who asked, what for, and how it ended. The
 * path is recorded without its query, which is where values travel and which
 * policy does not read either. An entry that something is about to be done on
 * the strength of (a request about to be sent, a value about to be handed
 * out) is flushed to the disk before the returned promise resolves.
 */
export function recordInAuditLog(
  auditLogger: Pick<AuditLogger, 'logCredentialAccess'>,
  info: RequestInfo,
): ReturnType<AuditLogger['logCredentialAccess']> {
  const query = info.path.indexOf('?');
  const whole = query === -1 ? info.path : info.path.slice(0, query);
  const path = whole.slice(0, AUDIT_PATH_MAX);
  return auditLogger.logCredentialAccess('system', 'system', {
    service: info.service,
    operation: auditOperation(info.method),
    success: !info.error,
    error: info.error === undefined ? undefined : info.error.slice(0, AUDIT_ERROR_MAX),
    caller: info.caller,
    ...(info.key ? { key: info.key } : {}),
    ...(info.by ? { by: info.by } : {}),
    ...(INTERNAL_METHODS.has(info.method) ? {} : { method: info.method }),
    path,
    // A path longer than the entry holds is recorded as cut, with its length and digest, so a cut one cannot pass for a whole one.
    ...(whole.length > AUDIT_PATH_MAX ? { pathCut: { length: whole.length, sha256: createHash('sha256').update(whole).digest('hex') } } : {}),
    ...(info.also ? { also: info.also } : {}),
    ...(info.statusCode === undefined ? {} : { status: info.statusCode }),
    ...(info.phase ? { phase: info.phase, request: info.id } : {}),
    // Flushed first: an entry something is about to be done on the strength of.
    // A refusal hands nothing out, so nothing waits on its entry.
  }, { durable: info.phase === 'intent' || ((info.method === 'BROKER' || info.method === 'PROJECT_KEY') && !info.error) });
}

/**
 * One credential entry as `aquaman audit tail` prints it: who asked, the
 * service, the operation, the request if it was one, and how it ended.
 * `unanswered` marks an entry written before a request was sent for which no
 * outcome followed.
 */
export function formatAccess(data: CredentialAccess, unanswered = false): string {
  const also = data.also
    ? ` [override: ${[...(data.also.methods ?? []), ...(data.also.paths ?? []), ...(data.also.unread ? ['not all recorded'] : [])].join(' ')}]`
    : '';
  const request = data.method && data.path ? ` ${data.method} ${data.path}${also}` : '';
  const status = data.status === undefined ? '' : ` ${data.status}`;
  const result = data.phase === 'intent'
    ? (unanswered ? 'SENT, outcome not recorded' : 'SENT')
    : data.success ? `OK${status}` : `FAIL${status}: ${data.error || 'unknown'}`;
  const key = data.key ? `/${data.key}` : '';
  const by = data.by?.agent || data.by?.project ? ` for ${[data.by.agent, data.by.project && `project ${data.by.project}`].filter(Boolean).join(', ')}` : '';
  const line = `${data.caller ? `${data.caller} ` : ''}${data.service}${key} ${data.operation}${request}${by} ${result}${data.note ? ` (${data.note})` : ''}`;
  return data.pruned ? [line, ...prunedLines(data.pruned)].join('\n') : line;
}

/** What an entry says was deleted with old chains, one line per caller and service. */
export function prunedLines(pruned: PrunedSummary): string[] {
  const day = (time: string): string => time.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  return (Array.isArray(pruned.uses) ? pruned.uses : []).map((use) =>
    `    pruned: ${use.caller} ${use.service}, ${use.requests} request${use.requests === 1 ? '' : 's'}, ${use.ok} ok, ${day(use.first)} to ${day(use.last)}`);
}

/** A request is given this long to end before its missing outcome is reported. */
export const OUTCOME_GRACE_MS = 15 * 60 * 1000;

/**
 * The entries, among those given, that say a request was about to be sent and
 * are followed by no outcome for it, old enough that the request is not still
 * under way. That is a request whose outcome is unknown: the process stopped,
 * or the log could not be written, between sending and recording.
 */
export function unansweredIntents(
  entries: ReadonlyArray<{ id: string; timestamp: Date | string; type: string; data: unknown }>,
  now: number = Date.now(),
): Set<string> {
  const answered = new Set<string>();
  for (const entry of entries) {
    const data = entry.data as CredentialAccess;
    if (entry.type === 'credential_access' && data.phase === 'outcome' && data.request) answered.add(data.request);
  }
  const unanswered = new Set<string>();
  for (const entry of entries) {
    const data = entry.data as CredentialAccess;
    if (entry.type !== 'credential_access' || data.phase !== 'intent' || !data.request) continue;
    if (answered.has(data.request)) continue;
    if (now - new Date(entry.timestamp).getTime() < OUTCOME_GRACE_MS) continue;
    unanswered.add(entry.id);
  }
  return unanswered;
}
