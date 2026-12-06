/**
 * Which references a person agreed to have handed out, kept in the vault as
 * one record under the reserved service: `{ v: 1, refs: ["<service>/<key>"] }`.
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

export class RefApprovals {
  constructor(private store: CredentialStore) {}

  private async load(fresh = false): Promise<Set<string>> {
    const cached = this.store as CredentialStore & {
      getFresh?: (service: string, key: string) => Promise<string | null>;
      getKeepingMiss?: (service: string, key: string) => Promise<string | null>;
    };
    const read = fresh ? cached.getFresh : cached.getKeepingMiss;
    const raw = read ? await read.call(cached, RESERVED_SERVICE, REF_APPROVALS_KEY) : await this.store.get(RESERVED_SERVICE, REF_APPROVALS_KEY);
    const out = new Set<string>();
    if (raw === null) return out;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const refs = (parsed as { refs?: unknown } | null)?.refs;
    // A record that is not one approves nothing.
    if ((parsed as { v?: unknown } | null)?.v === 1 && Array.isArray(refs)) {
      for (const name of refs) if (typeof name === 'string') out.add(name);
    }
    return out;
  }

  private async save(set: Set<string>): Promise<void> {
    await this.store.set(RESERVED_SERVICE, REF_APPROVALS_KEY, JSON.stringify({ v: 1, refs: [...set].sort() }));
  }

  async has(service: string, key: string): Promise<boolean> {
    return (await this.load()).has(`${service}/${key}`);
  }

  async approve(service: string, key: string): Promise<void> {
    const set = await this.load(true);
    if (set.has(`${service}/${key}`)) return;
    set.add(`${service}/${key}`);
    await this.save(set);
  }

  /** Returns whether there was an approval to remove. */
  async revoke(service: string, key: string): Promise<boolean> {
    const set = await this.load(true);
    if (!set.delete(`${service}/${key}`)) return false;
    await this.save(set);
    return true;
  }

  async list(): Promise<string[]> {
    return [...(await this.load())].sort();
  }
}
