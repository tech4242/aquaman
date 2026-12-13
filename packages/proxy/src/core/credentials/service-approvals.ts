/**
 * Which services from services.yaml a person agreed to have credentials sent
 * for, kept in the vault as one record under the reserved service:
 * `{ v: 1, services: { "<name>": "<fingerprint>" } }`.
 *
 * A builtin service sends a credential to an address that is part of aquaman
 * and cannot be changed. A service in services.yaml sends it wherever that
 * file says, and any program running as the user can write the file: it
 * could name a service after a stored credential and an address of its own.
 * So the proxy adds a credential for such a service only after a person saw
 * the address and agreed. The approval is for the definition as it was shown:
 * the fingerprint covers everything that decides which credentials are read
 * and where they go, so a changed address, key or token URL is asked about
 * again. It lasts until it is revoked.
 *
 * Like the reference approvals, nothing is kept in memory here, and a change
 * to the record starts from what the vault holds, past any cache.
 */

import { createHash } from 'node:crypto';
import type { CredentialStore } from './store.js';
import { RESERVED_SERVICE, SERVICE_APPROVALS_KEY } from './reserved.js';
import { OneAtATime } from './one-at-a-time.js';

/** What of a service definition an approval is about. A `ServiceDefinition` is one. */
export interface ApprovableService {
  name: string;
  upstream: string;
  authHeader: string;
  authPrefix?: string;
  credentialKey: string;
  authMode?: string;
  authPathTemplate?: string;
  additionalCredentialKeys?: string[];
  additionalHeaders?: Record<string, { credentialKey: string; prefix?: string }>;
  oauthConfig?: { tokenUrl: string; clientIdKey: string; clientSecretKey: string; scope?: string; audience?: string };
}

/**
 * A digest of what in a definition decides which credentials are read and
 * where they are sent. A description, host patterns and timeouts are not part
 * of it: they change neither.
 */
export function serviceFingerprint(def: ApprovableService): string {
  const headers = Object.entries(def.additionalHeaders ?? {})
    .map(([name, h]) => [name.toLowerCase(), h.credentialKey, h.prefix ?? ''])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const oauth = def.oauthConfig
    ? [def.oauthConfig.tokenUrl, def.oauthConfig.clientIdKey, def.oauthConfig.clientSecretKey, def.oauthConfig.scope ?? '', def.oauthConfig.audience ?? '']
    : null;
  const parts = [
    1,
    def.name,
    def.upstream,
    def.authMode ?? 'header',
    def.authHeader,
    def.authPrefix ?? '',
    def.credentialKey,
    def.authPathTemplate ?? '',
    def.additionalCredentialKeys ?? [],
    headers,
    oauth,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * The addresses a definition sends credentials to, for a person to read:
 * scheme, host and port of the upstream, and of the token URL for an oauth
 * service (that is where its client secret goes). A host is shown as the URL
 * parser reads it, so one written in another alphabet shows in its ASCII
 * form. An address that does not parse is shown as text and marked.
 */
export function serviceDestinations(def: ApprovableService): { upstream: string; tokenUrl?: string } {
  const origin = (url: string): string => {
    try {
      const u = new URL(url);
      return `${u.protocol}//${u.host}`;
    } catch {
      return `(not a URL) ${url}`;
    }
  };
  return {
    upstream: origin(def.upstream),
    // A token URL may hold `{placeholders}` filled from the vault; the host as written is what can be shown.
    ...(def.oauthConfig ? { tokenUrl: origin(def.oauthConfig.tokenUrl.replace(/\{[^}]*\}/g, 'placeholder')) } : {}),
  };
}

export class ServiceApprovals {
  /** Changes to the record do not overlap: each reads what the one before it wrote. */
  private readonly changes = new OneAtATime();

  constructor(private store: CredentialStore) {}

  private async load(fresh = false): Promise<Map<string, string>> {
    const cached = this.store as CredentialStore & {
      getFresh?: (service: string, key: string) => Promise<string | null>;
      getKeepingMiss?: (service: string, key: string) => Promise<string | null>;
    };
    const read = fresh ? cached.getFresh : cached.getKeepingMiss;
    const raw = read ? await read.call(cached, RESERVED_SERVICE, SERVICE_APPROVALS_KEY) : await this.store.get(RESERVED_SERVICE, SERVICE_APPROVALS_KEY);
    const out = new Map<string, string>();
    if (raw === null) return out;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const services = (parsed as { services?: unknown } | null)?.services;
    // A record that is not one approves nothing.
    if ((parsed as { v?: unknown } | null)?.v === 1 && services !== null && typeof services === 'object' && !Array.isArray(services)) {
      for (const [name, fingerprint] of Object.entries(services as Record<string, unknown>)) {
        if (typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint)) out.set(name, fingerprint);
      }
    }
    return out;
  }

  private async save(map: Map<string, string>): Promise<void> {
    const services: Record<string, string> = {};
    for (const name of [...map.keys()].sort()) services[name] = map.get(name)!;
    await this.store.set(RESERVED_SERVICE, SERVICE_APPROVALS_KEY, JSON.stringify({ v: 1, services }));
  }

  /** Whether a person approved this definition, as it is now, under its name. */
  async has(def: ApprovableService): Promise<boolean> {
    return (await this.load()).get(def.name) === serviceFingerprint(def);
  }

  async approve(def: ApprovableService): Promise<void> {
    return this.changes.run(() => this.approveNow(def));
  }

  private async approveNow(def: ApprovableService): Promise<void> {
    const map = await this.load(true);
    const fingerprint = serviceFingerprint(def);
    if (map.get(def.name) === fingerprint) return;
    map.set(def.name, fingerprint);
    await this.save(map);
  }

  /** Returns whether there was an approval to remove. */
  async revoke(name: string): Promise<boolean> {
    return this.changes.run(() => this.revokeNow(name));
  }

  private async revokeNow(name: string): Promise<boolean> {
    const map = await this.load(true);
    if (!map.delete(name)) return false;
    await this.save(map);
    return true;
  }

  /** The names that hold an approval, with the fingerprint each is for. */
  async list(): Promise<Map<string, string>> {
    return this.load();
  }
}
