/**
 * Which agent hosts a person has cut off from their keys.
 *
 * Each host has a local token of its own, so one can be cut off while the
 * other goes on. The record is one item in the vault under the reserved
 * service: a line in a config file could be taken out by whatever was cut
 * off. Cutting off works at once, from memory, also when the vault cannot be
 * written; giving access back is asked of a person before it gets here.
 */

import { fresh, type CredentialStore } from './store.js';
import { isVaultLocked } from './vault-lock.js';
import { OneAtATime } from './one-at-a-time.js';
import { RESERVED_SERVICE, AGENT_ACCESS_KEY } from './reserved.js';

export const AGENT_HOSTS = ['openclaw', 'hermes'] as const;
export type AgentHost = (typeof AGENT_HOSTS)[number];
export const isAgentHost = (v: unknown): v is AgentHost => (AGENT_HOSTS as readonly unknown[]).includes(v);
export const AGENT_TITLE: Record<AgentHost, string> = { openclaw: 'OpenClaw', hermes: 'Hermes' };

/** How long a vault that could not be read is left alone. */
const FAILED_MS = 30_000;

export class AgentAccess {
  private readonly changes = new OneAtATime();
  private off: Set<AgentHost> | null = null;
  private reading: Promise<void> | null = null;
  private forgotten = 0;
  private failed: { err: unknown; at: number } | null = null;
  /** Cut off in this process, whatever the vault says: a write that failed does not give access back. */
  private readonly here = new Set<AgentHost>();
  /** How often each was cut off, so that a yes given before the last cut does not undo it. */
  private readonly cuts = new Map<AgentHost, number>();

  constructor(private store: CredentialStore) {}

  private async read(): Promise<Set<AgentHost>> {
    const raw = await fresh(this.store, RESERVED_SERVICE, AGENT_ACCESS_KEY);
    if (raw === null) return new Set();
    let parsed: { v?: unknown; off?: unknown } | null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    // A record that is not one says nothing about who may go on.
    if (parsed?.v !== 1 || !Array.isArray(parsed.off)) throw new Error('The record of agent access in the vault cannot be read. Run: aquaman doctor');
    return new Set(parsed.off.filter(isAgentHost));
  }

  /**
   * Reads the record once; after that it is answered from memory. Throws when
   * the vault cannot be read, and then does not ask it again at once: an agent
   * sends one request after the other, and each reading may ask the person.
   */
  async load(): Promise<void> {
    if (this.off !== null) return;
    if (this.failed !== null && Date.now() - this.failed.at < FAILED_MS) throw this.failed.err;
    this.reading ??= this.changes.run(async () => {
      try {
        // What was read before a forget() is what was to be forgotten.
        let read: Set<AgentHost>, before: number;
        do { before = this.forgotten; read = await this.read(); } while (before !== this.forgotten);
        this.off ??= read;
        this.failed = null;
      } catch (err) {
        // A locked vault answers without starting anything, and may be open the next moment.
        if (!isVaultLocked(err)) this.failed = { err, at: Date.now() };
        throw err;
      } finally { this.reading = null; }
    });
    await this.reading;
  }

  /** The next request reads the record again. */
  forget(): void { this.off = null; this.failed = null; this.forgotten++; }

  isOff(host: AgentHost): boolean { return this.here.has(host) || this.off?.has(host) === true; }

  /** Whether any host is cut off. A token that does not say which host holds it is good for nothing then. */
  anyOff(): boolean { return AGENT_HOSTS.some((h) => this.isOff(h)); }

  async list(): Promise<AgentHost[]> {
    await this.load();
    return AGENT_HOSTS.filter((h) => this.isOff(h));
  }

  async set(host: AgentHost, allowed: boolean): Promise<void> {
    if (!allowed) { this.here.add(host); this.cuts.set(host, (this.cuts.get(host) ?? 0) + 1); }
    const cuts = this.cuts.get(host);
    await this.changes.run(async () => {
      const next = await this.read();
      if (next.has(host) === allowed) {
        if (allowed) next.delete(host); else next.add(host);
        await this.store.set(RESERVED_SERVICE, AGENT_ACCESS_KEY, JSON.stringify({ v: 1, off: [...next].sort() }));
      }
      this.off = next;
      this.failed = null;
      if (allowed && this.cuts.get(host) === cuts) this.here.delete(host);
    });
  }
}
