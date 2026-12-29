/**
 * Which agent hosts a person has cut off from their keys.
 *
 * Each host has a local token of its own, so one can be cut off while the
 * other goes on. The record is one item in the vault under the reserved
 * service: a line in a config file could be taken out by whatever was cut
 * off. Cutting off works at once, from memory, also when the vault cannot be
 * written; giving access back is asked of a person before it gets here.
 */

import type { CredentialStore } from './store.js';
import { OneAtATime } from './one-at-a-time.js';
import { RESERVED_SERVICE, AGENT_ACCESS_KEY } from './reserved.js';

export const AGENT_HOSTS = ['openclaw', 'hermes'] as const;
export type AgentHost = (typeof AGENT_HOSTS)[number];
export const isAgentHost = (v: unknown): v is AgentHost => (AGENT_HOSTS as readonly unknown[]).includes(v);
export const AGENT_TITLE: Record<AgentHost, string> = { openclaw: 'OpenClaw', hermes: 'Hermes' };

export class AgentAccess {
  private readonly changes = new OneAtATime();
  private off: Set<AgentHost> | null = null;
  private reading: Promise<void> | null = null;
  /** Cut off in this process, whatever the vault says: a write that failed does not give access back. */
  private readonly here = new Set<AgentHost>();

  constructor(private store: CredentialStore) {}

  private async read(): Promise<Set<AgentHost>> {
    const cached = this.store as CredentialStore & { getFresh?: (service: string, key: string) => Promise<string | null> };
    const raw = cached.getFresh ? await cached.getFresh(RESERVED_SERVICE, AGENT_ACCESS_KEY) : await this.store.get(RESERVED_SERVICE, AGENT_ACCESS_KEY);
    if (raw === null) return new Set();
    let parsed: { v?: unknown; off?: unknown } | null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    // A record that is not one says nothing about who may go on.
    if (parsed?.v !== 1 || !Array.isArray(parsed.off)) throw new Error('The record of agent access in the vault cannot be read. Run: aquaman doctor');
    return new Set(parsed.off.filter(isAgentHost));
  }

  /** Reads the record once; after that it is answered from memory. Throws when the vault cannot be read. */
  async load(): Promise<void> {
    if (this.off !== null) return;
    this.reading ??= this.changes.run(async () => {
      try { this.off ??= await this.read(); } finally { this.reading = null; }
    });
    await this.reading;
  }

  /** The next request reads the record again. */
  forget(): void { this.off = null; }

  isOff(host: AgentHost): boolean { return this.here.has(host) || this.off?.has(host) === true; }

  /** Whether any host is cut off. A token that does not say which host holds it is good for nothing then. */
  anyOff(): boolean { return AGENT_HOSTS.some((h) => this.isOff(h)); }

  async list(): Promise<AgentHost[]> {
    await this.load();
    return AGENT_HOSTS.filter((h) => this.isOff(h));
  }

  async set(host: AgentHost, allowed: boolean): Promise<void> {
    if (!allowed) this.here.add(host);
    await this.changes.run(async () => {
      const next = await this.read();
      if (next.has(host) === allowed) {
        if (allowed) next.delete(host); else next.add(host);
        await this.store.set(RESERVED_SERVICE, AGENT_ACCESS_KEY, JSON.stringify({ v: 1, off: [...next].sort() }));
      }
      this.off = next;
      if (allowed) this.here.delete(host);
    });
  }
}
