/** The audit log as a person reads it: one line for a request, a value handed out or a change. */

import { unansweredIntents } from '../audit-record.js';
import { AGENT_TITLE, isAgentHost } from '../core/credentials/agent-access.js';
import { isVaultName, VAULT_TITLE } from '../core/credentials/vaults.js';
import type { CredentialAccess } from '../core/types.js';
import { createServiceRegistry, ServiceRegistry } from '../service-registry.js';

export interface LogEntry { id: string; timestamp: Date | string; type: string; data: unknown }

export interface Activity {
  id: string; at: string; caller: string; service: string;
  kind: 'request' | 'read' | 'change'; what: string; status?: number;
  /** `blocked`: aquaman refused it. `failed`: it was sent, or tried, and did not work. */
  result: 'ok' | 'blocked' | 'failed' | 'unknown'; error?: string;
  /** For a request: whether it left this machine, and for a builtin service the host it went to. */
  sent?: boolean; to?: string;
  /** The coding agent and the project, as the command said them, and the names of the keys it was given. */
  agent?: string; project?: string; keys?: string[];
}

/** The log as a list a person can read, newest first: one line for a request, whatever number of entries it has, and one for the keys of a service that a command was given together. */
export function activityIn(entries: LogEntry[]): Activity[] {
  const unanswered = unansweredIntents(entries);
  const out: Activity[] = [];
  const given = new Map<string, Activity>();
  for (const e of entries) {
    const d = e.data as CredentialAccess;
    if (e.type !== 'credential_access' || d.pruned || (d.phase === 'intent' && !unanswered.has(e.id))) continue;
    const kind = d.path?.startsWith('/broker/route') ? 'change' : d.method ? 'request' : d.operation === 'read' ? 'read' : d.operation === 'rotate' ? 'change' : 'request';
    const result = d.phase === 'intent' ? 'unknown'
      : d.success ? ((d.status ?? 200) < 400 ? 'ok' : 'failed')
      : d.phase === 'outcome' || (d.status ?? 0) >= 500 ? 'failed' : 'blocked';
    // An entry of a version that wrote one line per request has no phase; one that succeeded was sent.
    const sent = kind === 'request' && (d.phase ? !d.error?.startsWith('not_sent') : d.success);
    const { agent, project, run } = d.by ?? {};
    // The run is the command's own word, so it joins only what one command can have asked for: the same caller, within a minute.
    const together = kind === 'read' && run ? JSON.stringify([run, d.service, result, d.caller, agent, project]) : undefined;
    const first = together && given.get(together);
    const before = first && Math.abs(new Date(e.timestamp).getTime() - new Date(first.at).getTime()) < 60_000 ? first : undefined;
    if (before) {
      if (d.key && !before.keys?.includes(d.key)) before.keys = [...(before.keys ?? []), d.key];
      before.what = before.keys?.join(', ') ?? before.what;
      continue;
    }
    const line: Activity = {
      id: e.id, at: new Date(e.timestamp).toISOString(), caller: d.caller ?? '', service: d.service, kind,
      what: d.method ? `${d.method} ${withoutService(d.path ?? '', d.service)}` : kind === 'read' ? d.key ?? 'a key' : changeSaid(d.path ?? ''),
      ...(d.status === undefined ? {} : { status: d.status }), result, ...(d.error ? { error: d.error } : {}),
      ...(kind === 'request' ? { sent, ...(sent ? sentTo(d.service) : {}) } : {}),
      ...(agent ? { agent } : {}), ...(project ? { project } : {}), ...(d.key ? { keys: [d.key] } : {}),
    };
    if (together) given.set(together, line);
    out.push(line);
  }
  return out.reverse();
}

/** The path as the vendor sees it; the service has a column of its own. */
const withoutService = (at: string, service: string): string => at.startsWith(`/${service}/`) ? at.slice(service.length + 1) : at || '/';

function changeSaid(where: string): string {
  const [, root, action, on, name] = where.split('/');
  if (root === '_keys') {
    if (action === 'agent') return `${isAgentHost(name) ? AGENT_TITLE[name] : name}'s access ${on === 'on' ? 'turned on' : 'ended'}`;
    if (action === 'vault' && on === 'make') return `a new place made in ${isVaultName(name) ? VAULT_TITLE[name] : name}`;
    if (action === 'vault' && on === 'place') return `new keys go to another place in ${isVaultName(name) ? VAULT_TITLE[name] : name}`;
    if (action === 'place') return `${on} moved to another place in ${isVaultName(name) ? VAULT_TITLE[name] : name}`;
    if (action === 'vault') return `${isVaultName(name) ? VAULT_TITLE[name] : name} ${{ add: 'added', use: 'takes new keys', remove: 'no longer used' }[on ?? ''] ?? on}`;
    const said = { move: 'key moved into the vault', restore: 'key put back into its file', replace: 'key replaced', revoke: 'access ended' }[action ?? ''];
    if (said) return action === 'replace' ? said : `${said}: ${on}`;
  }
  return { '/broker/route': 'app routed', '/broker/request': 'key asked for', '/_vault/unlock': 'vault unlocked', '/_vault/lock': 'vault locked', '/_cache/drop': 'stored copies dropped', '/_service/consent': 'start at login', '/_services/approve': 'service approved' }[where] ?? where;
}

/** What a caller used a service's key for: when last, and how often since midnight. One that was not sent used none. */
export function usage(activity: Activity[], used: (a: Activity) => boolean): { last_used?: string; uses_today: number } {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const mine = activity.filter((a) => a.sent && used(a));
  return { ...(mine[0] ? { last_used: mine[0].at } : {}), uses_today: mine.filter((a) => new Date(a.at) >= midnight).length };
}

/** The host of a builtin service, whose address cannot have been another one then. */
function sentTo(service: string): { to?: string } {
  if (!ServiceRegistry.isBuiltinService(service)) return {};
  registry ??= createServiceRegistry({ configPath: '/nonexistent/services.yaml' });
  return { to: new URL(registry.get(service)!.upstream).hostname };
}
let registry: ServiceRegistry | undefined;
