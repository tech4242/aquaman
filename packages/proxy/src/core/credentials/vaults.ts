/**
 * Several vaults at once.
 *
 * `credentials.backend` is the main vault. It holds aquaman's own records and
 * every key nothing else is said about. A person can add further vaults, and
 * choose which of them new keys go to; `VaultsStore` then reads each key from
 * the vault it was stored in.
 *
 * Which key is in which vault is a record in the main vault, not a line in a
 * file: a file can be edited by any program running as the user, and would
 * decide where a key is read from. `<configDir>/vaults.json` has the names for
 * display, and its absence saves a read of the vault; nothing in it is acted on.
 *
 * A key has one place. It is never looked for in a second vault when the first
 * does not have it, and in an added vault every item is known under one name
 * only: where a vault joins service and key into one title, a second name for
 * a title that is taken is refused when it would be stored.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CredentialBackend } from '../types.js';
import { fresh, type CredentialStore, type ParsedLocator } from './store.js';
import { OneAtATime } from './one-at-a-time.js';
import { withLockFile } from './lock-file.js';
import { RESERVED_SERVICE, VAULTS_KEY, isReservedService } from './reserved.js';
import { isVaultLocked } from './vault-lock.js';

export const VAULT_TITLE: Record<CredentialBackend, string> = {
  keychain: 'Mac Keychain', '1password': '1Password', bitwarden: 'Bitwarden', keepassxc: 'KeePassXC', keeper: 'Keeper',
  vault: 'HashiCorp Vault', 'encrypted-file': 'Encrypted file', 'systemd-creds': 'systemd-creds',
};
export const isVaultName = (v: unknown): v is CredentialBackend => typeof v === 'string' && Object.hasOwn(VAULT_TITLE, v);

interface VaultsRecord {
  added: CredentialBackend[];
  newKeys: CredentialBackend;
  keys: Map<string, CredentialBackend>;
  /** The names of keys in a vault that was taken off: a vault's own list does not always say where the service ends. */
  before: Map<string, CredentialBackend>;
  /** Where each added vault was when a person agreed to it: its address, file or folder. */
  at: Map<CredentialBackend, string>;
}

const placesOf = (keys: object): Map<string, CredentialBackend> => new Map(Object.entries(keys).filter((e): e is [string, CredentialBackend] => isVaultName(e[1])));

/** What a refused change is answered with. */
export class VaultsError extends Error {
  constructor(readonly code: string, message: string, readonly fix?: string) { super(message); }
}

/** The names in `<configDir>/vaults.json`, for display; null when no vault was added to this main vault. */
export function shownVaults(configDir: string, main: string): { added: CredentialBackend[]; newKeys: CredentialBackend } | null {
  try {
    const seen = JSON.parse(fs.readFileSync(path.join(configDir, 'vaults.json'), 'utf-8')) as Record<string, unknown> | null;
    if (seen?.['main'] !== main || !Array.isArray(seen['added'])) return null;
    const added = [...new Set(seen['added'].filter(isVaultName))].filter((n) => n !== main);
    const to = seen['new_keys'];
    return { added, newKeys: isVaultName(to) && added.includes(to) ? to : (main as CredentialBackend) };
  } catch { return null; }
}

/** How long a vault that did not open is left alone. */
const REOPEN_MS = 30_000;

export interface VaultsOptions {
  main: CredentialBackend;
  configDir: string;
  /** The services aquaman knows by name. */
  services: readonly string[];
  /** Which server, file or account the settings name for a vault; '' for one that has only one place. */
  where?(name: CredentialBackend): string;
  /** Makes the store of an added vault. */
  open(name: CredentialBackend): Promise<CredentialStore>;
}

export class VaultsStore implements CredentialStore {
  private readonly changes = new OneAtATime();
  private readonly opened = new Map<CredentialBackend, Promise<CredentialStore>>();
  private loaded: { stamp: string; record: VaultsRecord } | null = null;
  private loading: { stamp: string; record: Promise<VaultsRecord> } | null = null;

  constructor(private readonly inner: CredentialStore, private readonly options: VaultsOptions) {}

  get main(): CredentialBackend { return this.options.main; }

  /** Found through every wrapper around this store. */
  get vaults(): VaultsStore { return this; }

  // MARK: the record

  private get file(): string { return path.join(this.options.configDir, 'vaults.json'); }
  private none(): VaultsRecord { return { added: [], newKeys: this.options.main, keys: new Map(), before: new Map(), at: new Map() }; }

  /** Changes whenever a process that changed the record wrote the file beside it; '' while no vault was ever added. */
  private stamp(): string {
    try {
      const s = fs.statSync(this.file);
      return shownVaults(this.options.configDir, this.options.main) ? `${s.ino}:${s.size}:${s.mtimeMs}` : '';
    } catch { return ''; }
  }

  private async read(): Promise<VaultsRecord> {
    const raw = await fresh(this.inner, RESERVED_SERVICE, VAULTS_KEY);
    if (raw === null) return this.none();
    let parsed: Record<string, unknown> | null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    const { added, new_keys: newKeys, keys, before, at } = parsed ?? {};
    // One that cannot be read says nothing about where a key is, and guessing could read another one.
    if (parsed?.['v'] !== 1 || !Array.isArray(added) || !added.every(isVaultName) || !isVaultName(newKeys) || keys === null || typeof keys !== 'object') {
      throw new VaultsError('vaults_unreadable', 'The record of which vault holds which key cannot be read', 'Run: aquaman doctor');
    }
    return { added, newKeys, keys: placesOf(keys as object), before: placesOf(before && typeof before === 'object' ? before : {}),
      at: new Map(Object.entries(at && typeof at === 'object' ? at : {}).filter((e): e is [CredentialBackend, string] => isVaultName(e[0]) && typeof e[1] === 'string')) };
  }

  private async record(): Promise<VaultsRecord> {
    const stamp = this.stamp();
    if (stamp === '') return this.none();
    if (this.loaded?.stamp === stamp) return this.loaded.record;
    if (this.loading?.stamp !== stamp) {
      const mine = { stamp, record: this.read() };
      this.loading = mine;
      const done = (): void => { if (this.loading === mine) this.loading = null; };
      mine.record.then((record) => { if (this.loading === mine) this.loaded = { stamp, record }; done(); }, done);
    }
    return this.loading!.record;
  }

  /**
   * One change at a time, also between processes: what `alter` looks at, does
   * in a vault and records is one step, or two of them would each record what
   * the other had not seen. It may return how to undo what it did in a vault,
   * for a record that could not be written.
   */
  private change(alter: (r: VaultsRecord) => void | (() => Promise<unknown>) | Promise<void | (() => Promise<unknown>)>): Promise<void> {
    const busy = (): Error => new VaultsError('vaults_busy', 'Another aquaman process is changing the vaults', 'Try again');
    return this.changes.run(() => withLockFile(path.join(this.options.configDir, 'vaults.lock'), busy, async () => {
      const next = await this.read();
      const undo = await alter(next);
      try {
        await this.inner.set(RESERVED_SERVICE, VAULTS_KEY, JSON.stringify({
          v: 1, added: next.added, new_keys: next.newKeys, keys: Object.fromEntries(next.keys), before: Object.fromEntries(next.before), at: Object.fromEntries(next.at),
        }));
      } catch (err) {
        await undo?.().catch(() => { /* an item nothing reads */ });
        throw err;
      }
      const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ main: this.options.main, added: next.added, new_keys: next.newKeys })}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.loading = null;
      this.loaded = { stamp: this.stamp(), record: next };
    }));
  }

  /** The next question is answered from the vaults themselves. */
  forget(): void {
    this.loaded = this.loading = null;
    for (const store of this.opened.values()) void store.then((s) => (s as { flush?: () => void }).flush?.(), () => { /* it did not open */ });
  }

  // MARK: which vault

  private open(name: CredentialBackend): Promise<CredentialStore> {
    let store = this.opened.get(name);
    if (!store) {
      store = this.options.open(name);
      this.opened.set(name, store);
      // A vault that does not open is not tried again by every request: opening one can start its tool.
      store.catch(() => { setTimeout(() => { if (this.opened.get(name) === store) this.opened.delete(name); }, REOPEN_MS).unref(); });
    }
    return store;
  }

  private where(name: CredentialBackend): string { return this.options.where?.(name) ?? ''; }

  /** A vault as a question names it, with the place the settings give it. */
  called(name: CredentialBackend): string {
    const where = this.where(name);
    return where ? `${VAULT_TITLE[name]} (${where})` : VAULT_TITLE[name];
  }

  /** Whether an added vault is somewhere else now than where a person agreed to it. The settings are a file any program can edit. */
  async moved(name: CredentialBackend): Promise<boolean> {
    const { added, at } = await this.record();
    return added.includes(name) && (at.get(name) ?? '') !== this.where(name);
  }

  /** The store of an added vault, where the person agreed to it and nowhere else. */
  private async openAdded(name: CredentialBackend, record: VaultsRecord): Promise<CredentialStore> {
    if ((record.at.get(name) ?? '') !== this.where(name)) {
      throw new VaultsError('vault_changed', `The settings name another place for ${VAULT_TITLE[name]} than the one you agreed to`, `If you changed it: aquaman vault add ${name}`);
    }
    return this.open(name);
  }

  /** The added vault a key is in; null for the main one. */
  private async placeOf(service: string, key: string): Promise<CredentialBackend | null> {
    if (isReservedService(service)) return null;
    return (await this.record()).keys.get(`${service}/${key}`) ?? null;
  }

  private async storeOf(service: string, key: string): Promise<CredentialStore> {
    const place = await this.placeOf(service, key);
    return place === null ? this.inner : this.openAdded(place, await this.record());
  }

  /** Whether a value is kept in memory by the added vault's own store, under that vault's rules, and not by a cache in front of this one. */
  async keptBelow(service: string, key: string): Promise<boolean> {
    return (await this.placeOf(service, key)) !== null;
  }

  // MARK: the store

  async get(service: string, key: string): Promise<string | null> {
    return (await this.storeOf(service, key)).get(service, key);
  }
  async getFresh(service: string, key: string): Promise<string | null> {
    return fresh(await this.storeOf(service, key), service, key);
  }
  async exists(service: string, key: string): Promise<boolean> {
    return (await this.storeOf(service, key)).exists(service, key);
  }

  async set(service: string, key: string, value: string, metadata?: Record<string, string>): Promise<void> {
    const name = `${service}/${key}`;
    const { newKeys, keys } = isReservedService(service) ? this.none() : await this.record();
    const place = keys.get(name);
    if (place !== undefined) return (await this.openAdded(place, await this.record())).set(service, key, value, metadata);
    if (newKeys === this.options.main || await this.inner.exists(service, key)) return this.inner.set(service, key, value, metadata);
    await this.change(async (r) => {
      if (r.keys.has(name) || r.newKeys !== newKeys) throw new VaultsError('vaults_changed', 'The vaults were changed meanwhile', 'Try again');
      const target = await this.free(r, name);
      const undo = (): Promise<unknown> => target.delete(service, key);
      try { await target.set(service, key, value, metadata); } catch (err) {
        // Nobody knows of what may have been stored, so it does not stay.
        await undo().catch(() => { /* an item nothing reads */ });
        throw err;
      }
      r.keys.set(name, newKeys);
      return undo;
    });
  }

  /** The vault new keys go to, once it is sure that it has no item under the name this one would get. */
  private async free(record: VaultsRecord, name: string): Promise<CredentialStore> {
    const { newKeys, keys } = record;
    const target = await this.openAdded(newKeys, record);
    const twin = [...keys].find(([other, at]) => at === newKeys && item(target, other) === item(target, name));
    if (twin || await target.exists(...split(name))) {
      throw new VaultsError('vault_item_taken', `${VAULT_TITLE[newKeys]} already has an item under the name ${name} would get${twin ? `: ${twin[0]}` : ''}`, `Rename or delete that item in ${VAULT_TITLE[newKeys]}, or store the key under another name`);
    }
    return target;
  }

  /** Throws what would keep a key that is stored nowhere yet from being stored, before a person is asked to type it. */
  async checkRoom(service: string, key: string): Promise<void> {
    const record = await this.record();
    if (record.newKeys !== this.options.main) await this.free(record, `${service}/${key}`);
  }

  async delete(service: string, key: string): Promise<boolean> {
    const place = await this.placeOf(service, key);
    if (place === null) return this.inner.delete(service, key);
    const store = await this.openAdded(place, await this.record());
    let had = false;
    await this.change(async (r) => {
      had = await store.delete(service, key);
      r.keys.delete(`${service}/${key}`);
    });
    return had;
  }

  /** What is in an added vault is answered from the record, so that listing asks nobody and a locked vault hides nothing. */
  async list(service?: string): Promise<Array<{ service: string; key: string; linked?: string; vault?: string }>> {
    const { keys } = await this.record();
    const out: Array<{ service: string; key: string; linked?: string; vault?: string }> = (await this.inner.list(service)).filter((c) => !keys.has(`${c.service}/${c.key}`));
    for (const [name, vault] of keys) {
      const [s, k] = split(name);
      if (!service || s === service) out.push({ service: s, key: k, vault });
    }
    return out;
  }

  // MARK: for the person

  async names(): Promise<{ added: CredentialBackend[]; newKeys: CredentialBackend }> {
    const { added, newKeys } = await this.record();
    return { added: [...added], newKeys };
  }

  /** Whether a vault could be added, before anybody is asked. */
  async check(name: CredentialBackend): Promise<void> {
    this.opened.delete(name);
    try { await this.open(name); } catch (err) {
      throw new VaultsError('vault_not_ready', `${VAULT_TITLE[name]} cannot be opened yet: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * After a person agreed. Keys aquaman stored there before are used again;
   * one whose name is taken in another vault is left alone and counted. A
   * vault that is locked is added, and looked through once it opens.
   */
  async add(name: CredentialBackend): Promise<{ found: number; left: number }> {
    if (name === this.options.main) return { found: 0, left: 0 };
    const store = await this.open(name);
    let found = 0, left = 0;
    await this.change(async (r) => {
      let there: Array<{ service: string; key: string }> = [];
      try { there = await store.list(); } catch (err) { if (!isVaultLocked(err)) throw err; }
      const inMain = new Set((await this.inner.list()).map((c) => rightName(c, this.options.main, this.options.services)));
      // A key that is in the main vault as well was stored there last, while `vaults.json` was gone or another vault was the main one.
      for (const known of r.keys.keys()) if (inMain.has(known)) r.keys.delete(known);
      if (!r.added.includes(name)) r.added.push(name);
      r.at.set(name, this.where(name));
      const named = new Map([...r.before].filter(([, at]) => at === name).map(([known]) => [item(store, known), known]));
      const items = new Set([...r.keys].filter(([, at]) => at === name).map(([known]) => item(store, known)));
      for (const c of there) {
        const called = named.get(item(store, `${c.service}/${c.key}`)) ?? rightName(c, name, this.options.services);
        if (isReservedService(split(called)[0]) || r.keys.get(called) === name) continue;
        // Also one that is the item of a name already known: it would be read under two.
        if (inMain.has(called) || r.keys.has(called) || items.has(item(store, called))) left++;
        else { r.keys.set(called, name); items.add(item(store, called)); found++; }
      }
      // Kept while the vault is locked: it is looked through later.
      if (there.length > 0) for (const known of named.values()) r.before.delete(known);
    });
    return { found, left };
  }

  /** A vault that was locked when a person added it is looked through once it opens. The file is not asked whether they did. */
  async lookAgain(name: CredentialBackend): Promise<void> {
    if ((await this.record()).added.includes(name) && !(await this.moved(name))) await this.add(name);
  }

  /** After a person agreed: where keys that are not stored yet go from now on. */
  async use(name: CredentialBackend): Promise<void> {
    await this.change((r) => {
      if (name !== this.options.main && !r.added.includes(name)) throw new VaultsError('vault_not_added', `${VAULT_TITLE[name]} was not added`, `aquaman vault add ${name}`);
      r.newKeys = name;
    });
  }

  /** Nothing in the vault is changed; its keys are used again when it is added again. Returns how many there are. */
  async remove(name: CredentialBackend): Promise<number> {
    if (name === this.options.main) throw new VaultsError('vault_is_main', `${VAULT_TITLE[name]} is the main vault, which holds aquaman's own records`, 'aquaman setup');
    let keys = 0;
    await this.change((r) => {
      if (!r.added.includes(name)) throw new VaultsError('vault_not_added', `${VAULT_TITLE[name]} was not added`);
      r.added = r.added.filter((n) => n !== name);
      r.at.delete(name);
      if (r.newKeys === name) r.newKeys = this.options.main;
      for (const [key, at] of r.keys) if (at === name) { r.keys.delete(key); r.before.set(key, name); keys++; }
    });
    const store = this.opened.get(name);
    this.opened.delete(name);
    void store?.then((s) => { s.forgetSession?.(); (s as { flush?: () => void }).flush?.(); }, () => { /* it did not open */ });
    return keys;
  }

  /** The added vault that a person's session opens, when there is one (`aquaman unlock`). */
  async sessionVault(): Promise<CredentialStore | null> {
    if (!shownVaults(this.options.configDir, this.options.main)?.added.includes('bitwarden')) return null;
    return this.record().then((r) => this.openAdded('bitwarden', r)).catch(() => null);
  }

  /** The same from memory, for a health check that must not wait: opening it is begun, and the next check knows. */
  sessionState(): ReturnType<NonNullable<CredentialStore['vaultState']>> | undefined {
    void this.sessionVault().then((s) => { this.session = s; });
    return this.session?.vaultState?.();
  }
  private session: CredentialStore | null = null;

  // MARK: passed through from the main vault

  get itemIdentity(): CredentialStore['itemIdentity'] { return this.inner.itemIdentity ? (s, k) => this.inner.itemIdentity!(s, k) : undefined; }
  get readLinked(): CredentialStore['readLinked'] { return this.inner.readLinked ? (locator: ParsedLocator) => this.inner.readLinked!(locator) : undefined; }
  get vaultState(): CredentialStore['vaultState'] { return this.inner.vaultState ? () => this.inner.vaultState!() : undefined; }
  get adoptSession(): CredentialStore['adoptSession'] { return this.inner.adoptSession ? (session) => this.inner.adoptSession!(session) : undefined; }
  get checkSession(): CredentialStore['checkSession'] { return this.inner.checkSession ? () => this.inner.checkSession!() : undefined; }
  get forgetSession(): CredentialStore['forgetSession'] { return this.inner.forgetSession ? () => this.inner.forgetSession!() : undefined; }
  get sessionStamp(): CredentialStore['sessionStamp'] { return this.inner.sessionStamp ? () => this.inner.sessionStamp!() : undefined; }
}

/** What the vault itself calls the item of a name; compared without regard to case, which some vaults ignore. */
function item(store: CredentialStore, name: string): string {
  return (store.itemIdentity?.(...split(name)) ?? name).toLowerCase();
}

function split(name: string): [string, string] {
  const at = name.indexOf('/');
  return [name.slice(0, at), name.slice(at + 1)];
}

/** 1Password joins service and key with a hyphen and splits at the first one; a service aquaman knows has its own name back. */
function rightName(c: { service: string; key: string }, vault: CredentialBackend, services: readonly string[]): string {
  const joined = `${c.service}-${c.key}`;
  const known = vault === '1password' ? services.filter((s) => joined.startsWith(`${s}-`)).sort((a, b) => b.length - a.length)[0] : undefined;
  return known ? `${known}/${joined.slice(known.length + 1)}` : `${c.service}/${c.key}`;
}
