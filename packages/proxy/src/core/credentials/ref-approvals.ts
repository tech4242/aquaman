/**
 * Which references a person agreed to have handed out, kept in the vault as
 * one record under the reserved service: `{ v: 1, refs: ["<service>/<key>"], routes: [...] }`. `routes` holds
 * the narrower approval: a program may be routed to the reference, and the
 * value is not handed out.
 *
 * A reference is declared in config.yaml or projects.yaml, and any program
 * running as the user can write those files. The approval is written only
 * after a person agreed (the daemon's dialog, or a typed yes at a terminal
 * where no dialog can be shown), and a value is handed out only for a
 * reference that is both declared and approved. An approval is for the name
 * the person was shown: a second name for the same vault item is asked about
 * on its own. It lasts until it is revoked.
 *
 * Nothing is kept in memory here: the record is read through the store it is
 * given, and a store with a cache answers a check from that. A change to the
 * record starts from what the vault holds, past any cache: another process
 * may have written it since (`aquaman broker revoke` runs outside the
 * daemon), and a stale copy written back would restore what a person revoked.
 */

import type { CredentialStore } from './store.js';
import { RESERVED_SERVICE, REF_APPROVALS_KEY } from './reserved.js';
import { OneAtATime } from './one-at-a-time.js';

type Kind = 'refs' | 'routes';

export class RefApprovals {
  /** Changes to the record do not overlap: each reads what the one before it wrote. */
  private readonly changes = new OneAtATime();

  constructor(private store: CredentialStore) {}

  private async load(fresh = false): Promise<Record<Kind, Set<string>>> {
    const cached = this.store as CredentialStore & {
      getFresh?: (service: string, key: string) => Promise<string | null>;
      getKeepingMiss?: (service: string, key: string) => Promise<string | null>;
    };
    const read = fresh ? cached.getFresh : cached.getKeepingMiss;
    const raw = read ? await read.call(cached, RESERVED_SERVICE, REF_APPROVALS_KEY) : await this.store.get(RESERVED_SERVICE, REF_APPROVALS_KEY);
    const out: Record<Kind, Set<string>> = { refs: new Set(), routes: new Set() };
    if (raw === null) return out;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    // A record that is not one approves nothing.
    if ((parsed as { v?: unknown } | null)?.v !== 1 || !Array.isArray((parsed as { refs?: unknown }).refs)) return out;
    for (const kind of ['refs', 'routes'] as const) {
      const names = (parsed as Record<string, unknown>)[kind];
      if (Array.isArray(names)) for (const name of names) if (typeof name === 'string') out[kind].add(name);
    }
    return out;
  }

  private async save(sets: Record<Kind, Set<string>>): Promise<void> {
    await this.store.set(RESERVED_SERVICE, REF_APPROVALS_KEY, JSON.stringify({
      v: 1,
      refs: [...sets.refs].sort(),
      ...(sets.routes.size > 0 ? { routes: [...sets.routes].sort() } : {}),
    }));
  }

  private async add(kind: Kind, service: string, key: string): Promise<void> {
    const sets = await this.load(true);
    if (sets[kind].has(`${service}/${key}`)) return;
    sets[kind].add(`${service}/${key}`);
    await this.save(sets);
  }

  /** Whether a person agreed to this reference's value being handed out. */
  async has(service: string, key: string): Promise<boolean> {
    return (await this.load()).refs.has(`${service}/${key}`);
  }

  async approve(service: string, key: string): Promise<void> {
    await this.changes.run(() => this.add('refs', service, key));
  }

  /**
   * Whether a person agreed to a program being routed to this reference: the
   * proxy adds the credential to the program's requests, and the value is not
   * handed out. An approval to hand the value out covers it, being the wider one.
   */
  async hasRoute(service: string, key: string): Promise<boolean> {
    const sets = await this.load();
    return sets.routes.has(`${service}/${key}`) || sets.refs.has(`${service}/${key}`);
  }

  /** Records the narrower approval. It never makes the value available to `has`. */
  async approveRoute(service: string, key: string): Promise<void> {
    await this.changes.run(() => this.add('routes', service, key));
  }

  /** Removes both kinds. Returns whether there was an approval to remove. */
  async revoke(service: string, key: string): Promise<boolean> {
    return this.changes.run(() => this.revokeNow(service, key));
  }

  private async revokeNow(service: string, key: string): Promise<boolean> {
    const sets = await this.load(true);
    const removed = [sets.refs.delete(`${service}/${key}`), sets.routes.delete(`${service}/${key}`)].some(Boolean);
    if (!removed) return false;
    await this.save(sets);
    return true;
  }

  async list(): Promise<string[]> {
    return [...(await this.load()).refs].sort();
  }

  async listRoutes(): Promise<string[]> {
    return [...(await this.load()).routes].sort();
  }
}
