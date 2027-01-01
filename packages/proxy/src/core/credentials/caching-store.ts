/**
 * TTL'd in-memory credential cache (v0.13.1+)
 *
 * Wraps any CredentialStore so the daemon hits the underlying backend at most
 * once per TTL window per credential. This exists for backends where every
 * read has a per-access cost: 1Password (a biometric prompt per `op` spawn in
 * desktop-app mode), Bitwarden (~1-2s `bw` spawn), HashiCorp Vault (an HTTP
 * round-trip). It applies the same pattern systemd-creds, keepassxc, and
 * encrypted-file already use — but TTL-bounded instead of daemon-lifetime.
 *
 * Security posture: the cache lives in the proxy's address space, where
 * credentials already transit on every proxied request. It adds no interface
 * (not reachable via UDS, loopback, or broker) and is never persisted —
 * agent-side isolation (ATLAS T0055/T0090) and at-rest posture (NIST SC-28)
 * are unchanged. See docs/compliance/ and test/compliance/cache-residency.
 *
 * Only wrap long-lived daemon processes: one-shot CLI commands gain nothing
 * and should not extend credential residency.
 */

import type { CredentialStore, ParsedLocator, SessionAdoption, VaultFolders, VaultState } from './store.js';

interface CacheEntry {
  value: string;
  fetchedAt: number;
  /** What the reference was linked to when the value was read (`''` for none). */
  link: string;
}

/** How long a reference found missing is answered from memory, and how many such answers are kept. */
export const MISS_TTL_MS = 5000;
const MISS_MAX = 1000;

/** How long a session confirmed by the vault's CLI is taken as still open while its stamp does not change. */
export const SESSION_CONFIRMED_MS = 60_000;

export class CachingStore implements CredentialStore {
  private inner: CredentialStore;
  private ttlMs: number;
  private cache = new Map<string, CacheEntry>();
  /** When a reference was last found missing. Kept for a few seconds only, */
  private misses = new Map<string, { at: number; link: string }>();
  /** except for these, whose absence is remembered as long as a value would be. */
  private longMisses = new Set<string>();

  constructor(inner: CredentialStore, ttlSeconds: number) {
    this.inner = inner;
    this.ttlMs = ttlSeconds * 1000;
  }

  /** Counts what makes a read that is under way out of date: a dropped cache, a write, a delete. */
  private generation = 0;

  private clearAll(): void {
    this.generation++;
    this.cache.clear();
    this.misses.clear();
  }

  private cacheKey(service: string, key: string): string {
    // NUL separator: unlike ':', it cannot appear in service/key names, so
    // ("a", "b:c") and ("a:b", "c") can never collide.
    return `${service}\u0000${key}`;
  }

  /** The stamp of the vault CLI's session state under which it last confirmed the session. */
  private confirmedStamp: string | undefined;
  private confirmedAt = 0;

  /**
   * Before anything is answered from memory on a vault a session opens: the
   * session has to be the one the vault's CLI last confirmed. Its state on
   * disk is looked at (a `stat`), and when that changed, or cannot be seen,
   * the CLI is asked. A session ended outside this process (`bw lock`) is
   * therefore found before a cached value is served, not at the next read
   * that happens to reach the CLI. If the CLI cannot be asked the call
   * fails: nothing is served on a session nobody confirmed.
   */
  private async confirmSession(): Promise<void> {
    if (!this.inner.sessionStamp || !this.inner.checkSession) return;
    if (this.inner.vaultState?.() === 'locked') return;
    // Taken before the CLI is asked: a change after this point is seen next time.
    const stamp = this.inner.sessionStamp();
    // An unchanged stamp is believed for a minute and no longer: the file
    // that was found may be one the CLI no longer keeps its session in.
    if (stamp !== null && stamp === this.confirmedStamp && Date.now() - this.confirmedAt < SESSION_CONFIRMED_MS) return;
    // One question to the CLI at a time. Calls that arrive while it is being
    // asked wait for that answer and then look again, together: with a stamp
    // they find it confirmed, without one they share the one question that
    // began after all of them arrived.
    if (this.confirming) {
      const settled = (): void => { /* the next look decides */ };
      this.confirmNext ??= this.confirming.then(settled, settled).then(() => {
        this.confirmNext = undefined;
        return this.confirmSession();
      });
      return this.confirmNext;
    }
    this.confirmedStamp = undefined;
    const asked = (async (): Promise<void> => {
      if ((await this.inner.checkSession!()) === 'locked') this.clearAll();
      else if (stamp !== null) {
        this.confirmedStamp = stamp;
        this.confirmedAt = Date.now();
      }
    })();
    this.confirming = asked;
    const done = (): void => { if (this.confirming === asked) this.confirming = undefined; };
    asked.then(done, done);
    return asked;
  }

  /** The question to the CLI that is under way, and the look that follows it for calls that arrived meanwhile. */
  private confirming: Promise<void> | undefined;
  private confirmNext: Promise<void> | undefined;

  /** Reads of the backend that have not finished, by reference, link and cache generation. */
  private readonly flights = new Map<string, Promise<string | null>>();

  get vaults(): CredentialStore['vaults'] { return this.inner.vaults; }

  /** A place in the same vault has a cache of its own, under the same rules. */
  get folders(): VaultFolders | undefined {
    const { folders } = this.inner;
    return folders && { word: folders.word, list: () => folders.list(), home: (all) => folders.home(all), ...(folders.make ? { make: (name: string) => folders.make!(name) } : {}),
      open: (id) => new CachingStore(folders.open(id), this.ttlMs / 1000) };
  }

  async get(service: string, key: string): Promise<string | null> {
    // An added vault keeps its own values, for as long as its own rules say.
    if (this.inner.vaults && this.linkStamp(service, key) === '' && await this.inner.vaults.keptBelow(service, key)) return this.inner.get(service, key);
    const k = this.cacheKey(service, key);
    if (this.cache.has(k) || this.misses.has(k)) await this.confirmSession();
    const entry = this.cache.get(k);
    // A value read through one link, or from aquaman's own item, is not the
    // value of the reference once its link is made, changed or removed.
    const link = this.inner.linkStamp?.(service, key) ?? '';
    // A vault known to be locked, by whichever call found out, serves
    // nothing that was read while it was open.
    if (this.inner.vaultState?.() === 'locked') this.clearAll();
    else if (entry && entry.link === link && Date.now() - entry.fetchedAt < this.ttlMs) {
      return entry.value;
    }
    // A reference that was not there a moment ago is not asked for again at
    // once: each ask starts the vault's tool, which on some vaults prompts a
    // person, and a caller could otherwise make it do so without end.
    const missed = this.misses.get(k);
    if (missed && missed.link === link && Date.now() - missed.at < (this.longMisses.has(k) ? this.ttlMs : Math.min(MISS_TTL_MS, this.ttlMs))) return null;
    let value: string | null;
    const generation = this.generation;
    // Requests for one reference that arrive while it is being read wait for
    // that read: the vault's tool is started once, not once per request. A
    // read that began before a write or a dropped cache is not joined.
    const flightKey = `${k}\u0000${link}\u0000${generation}`;
    let flight = this.flights.get(flightKey);
    if (!flight) {
      flight = this.inner.get(service, key).finally(() => { this.flights.delete(flightKey); });
      this.flights.set(flightKey, flight);
    }
    try {
      value = await flight;
    } catch (err) {
      // The vault locked under this process. What was read while it was open
      // is not served past that point.
      if ((err as { code?: unknown } | null)?.code === 'vault_locked') this.clearAll();
      throw err;
    }
    // A read that began before the cache was dropped, or before a write, may
    // hold what was there before. It is answered and not kept.
    if (generation !== this.generation) return value;
    if (value !== null) {
      this.cache.set(k, { value, fetchedAt: Date.now(), link });
      this.misses.delete(k);
    } else {
      // A stale hit must not outlive a removal in the backend. The miss is
      // remembered briefly; a credential added by another process is seen
      // when that has passed, one added through this store at once.
      this.cache.delete(k);
      this.misses.set(k, { at: Date.now(), link });
      if (this.misses.size > MISS_MAX) this.misses.delete(this.misses.keys().next().value as string);
    }
    return value;
  }

  /**
   * Read from the backend whatever the cache holds, and cache what comes
   * back. For a value another process may have written since this one last
   * read it: the audit anchor.
   */
  async getFresh(service: string, key: string): Promise<string | null> {
    if (this.inner.vaults && this.linkStamp(service, key) === '' && await this.inner.vaults.keptBelow(service, key)) return this.inner.getFresh ? this.inner.getFresh(service, key) : this.inner.get(service, key);
    this.generation++;
    this.cache.delete(this.cacheKey(service, key));
    this.misses.delete(this.cacheKey(service, key));
    return this.get(service, key);
  }

  /**
   * `get` for a record of aquaman's own that is asked for on every request
   * and may not exist yet: its absence is remembered for as long as a value
   * would be, not for seconds, so that asking does not start the vault's tool
   * (and on some vaults prompt a person) every few seconds until the record
   * is first written. A write through this store, `getFresh` and a dropped
   * cache all forget it.
   */
  async getKeepingMiss(service: string, key: string): Promise<string | null> {
    this.longMisses.add(this.cacheKey(service, key));
    return this.get(service, key);
  }

  async set(service: string, key: string, value: string, metadata?: Record<string, string>, place?: string): Promise<void> {
    await this.inner.set(service, key, value, metadata, place);
    this.generation++;
    this.cache.delete(this.cacheKey(service, key));
    this.misses.delete(this.cacheKey(service, key));
  }

  async delete(service: string, key: string): Promise<boolean> {
    const deleted = await this.inner.delete(service, key);
    this.generation++;
    this.cache.delete(this.cacheKey(service, key));
    return deleted;
  }

  async list(service?: string): ReturnType<CredentialStore['list']> {
    return this.inner.list(service);
  }

  async exists(service: string, key: string): Promise<boolean> {
    return this.inner.exists(service, key);
  }

  /** Passed through and never cached: this is the read that checks a link before it is made. */
  async readLinked(locator: ParsedLocator): Promise<string | null> {
    return this.inner.readLinked ? this.inner.readLinked(locator) : null;
  }

  linkStamp(service: string, key: string): string {
    return this.inner.linkStamp?.(service, key) ?? '';
  }

  /** Passed through; present only when the store underneath can have two names for one item. */
  get itemIdentity(): ((service: string, key: string) => string) | undefined {
    return this.inner.itemIdentity ? (service, key) => this.inner.itemIdentity!(service, key) : undefined;
  }

  async approveLink(service: string, key: string, locator: string): Promise<void> {
    if (!this.inner.approveLink) throw new Error('This credential store does not record link approvals');
    await this.inner.approveLink(service, key, locator);
  }

  async revokeLink(service: string, key: string): Promise<boolean> {
    return (await this.inner.revokeLink?.(service, key)) === true;
  }

  async linkApproved(name: string, locator: string): Promise<boolean> {
    return (await this.inner.linkApproved?.(name, locator)) === true;
  }

  /**
   * The session of a backend that a person unlocks, passed through. Only
   * present when the backend has it, so the proxy can tell which stores take
   * a session. Letting go of the session also drops every cached value, and
   * so does finding out that the vault's CLI no longer accepts it.
   */
  get vaultState(): (() => VaultState) | undefined {
    return this.inner.vaultState ? () => this.inner.vaultState!() : undefined;
  }

  get adoptSession(): ((session: string) => Promise<SessionAdoption>) | undefined {
    return this.inner.adoptSession ? (session) => this.inner.adoptSession!(session) : undefined;
  }

  get checkSession(): (() => Promise<VaultState>) | undefined {
    if (!this.inner.checkSession) return undefined;
    return async () => {
      const state = await this.inner.checkSession!();
      if (state === 'locked') this.clearAll();
      return state;
    };
  }

  get sessionStamp(): (() => string | null) | undefined {
    return this.inner.sessionStamp ? () => this.inner.sessionStamp!() : undefined;
  }

  get forgetSession(): (() => void) | undefined {
    if (!this.inner.forgetSession) return undefined;
    return () => {
      this.inner.forgetSession!();
      this.clearAll();
    };
  }

  /** Drop every cached value (next reads go to the backend). */
  flush(): void {
    this.clearAll();
    // What the store beneath remembers of a person's approvals goes too, so they are read from the vault again.
    (this.inner as { forgetApprovals?: () => void }).forgetApprovals?.();
  }
}

/**
 * Wrap `store` in a CachingStore when `ttlSeconds > 0`; otherwise return it
 * untouched. Callers pass the resolved TTL from `resolveCacheTtl()`.
 */
export function wrapWithCache(store: CredentialStore, ttlSeconds: number): CredentialStore {
  return ttlSeconds > 0 ? new CachingStore(store, ttlSeconds) : store;
}
