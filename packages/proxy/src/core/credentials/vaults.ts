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
 * A vault can have places of its own (`VaultFolders`): a person chooses which
 * of them new keys go to, in general or for one project, and can move keys
 * between them. `Place` names both, and the record holds it for each key.
 * aquaman's own records stay in the place the settings name.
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
import { fresh, type CredentialStore, type ParsedLocator, type VaultFolder, type VaultFolders } from './store.js';
import { OneAtATime } from './one-at-a-time.js';
import { withLockFile } from './lock-file.js';
import { RESERVED_SERVICE, VAULTS_KEY, isReservedService } from './reserved.js';
import { isVaultLocked } from './vault-lock.js';
import { displayable } from './displayable.js';

export const VAULT_TITLE: Record<CredentialBackend, string> = {
  keychain: 'Mac Keychain', '1password': '1Password', bitwarden: 'Bitwarden', keepassxc: 'KeePassXC', keeper: 'Keeper',
  vault: 'HashiCorp Vault', 'encrypted-file': 'Encrypted file', 'systemd-creds': 'systemd-creds',
};
export const isVaultName = (v: unknown): v is CredentialBackend => typeof v === 'string' && Object.hasOwn(VAULT_TITLE, v);

/** `<vault>` for the place the settings name, `<vault>:<id>` for another one in it. */
export type Place = string;
/** What an id may look like: it goes on a command line or into an address. */
const FOLDER_ID = /^[A-Za-z0-9_-][A-Za-z0-9._/-]{0,199}$/;
export const placeIn = (vault: CredentialBackend, id: string): Place => (id === '' ? vault : `${vault}:${id}`);
export const vaultOf = (place: Place): CredentialBackend => place.split(':', 1)[0] as CredentialBackend;
const folderOf = (place: Place): string => place.slice(vaultOf(place).length + 1);
const isPlace = (v: unknown): v is Place => typeof v === 'string' && isVaultName(vaultOf(v)) && (!v.includes(':') || FOLDER_ID.test(folderOf(v)));
/** A name for a new one: a line a person can read, and never an option of the vault's tool. */
export const isFolderName = (v: unknown): v is string => typeof v === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._()&+'-]{0,59}$/u.test(v) && v === v.trim();

interface VaultsRecord {
  added: CredentialBackend[];
  newKeys: CredentialBackend;
  /** The place in a vault that its new keys go to, where that is not the one the settings name. */
  within: Map<CredentialBackend, Place>;
  /** The same for one project, whichever vault it is in. */
  projects: Map<string, Place>;
  /** What the vault calls a place, for the person. */
  names: Map<Place, string>;
  keys: Map<string, Place>;
  /** Keys known by the name a 1Password list gave: the title does not say where the service ends, so any name with that title is theirs. */
  loose: Set<string>;
  /** The names of keys in a vault that was taken off: a vault's own list does not always say where the service ends. */
  before: Map<string, Place>;
  /** Where each added vault was when a person agreed to it: its address, file or folder. For a place inside one, the server or account. */
  at: Map<Place, string>;
}

const entriesOf = (v: unknown): Array<[string, unknown]> => Object.entries(v && typeof v === 'object' ? v : {});
const placesOf = (v: unknown): Map<string, Place> => new Map(entriesOf(v).filter((e): e is [string, Place] => isPlace(e[1])));
const textsOf = (v: unknown): Map<Place, string> => new Map(entriesOf(v).filter((e): e is [Place, string] => isPlace(e[0]) && typeof e[1] === 'string'));
/** Where a new key goes. */
const placeForNew = (r: VaultsRecord): Place => r.within.get(r.newKeys) ?? r.newKeys;

/** The name a key has in the record, or undefined for one that is where the main vault's own keys are. */
function knownAs(r: VaultsRecord, name: string): string | undefined {
  if (r.keys.has(name)) return name;
  for (const known of r.loose) if (r.keys.has(known) && title(known) === title(name)) return known;
  return undefined;
}
const title = (name: string): string => name.replace('/', '-').toLowerCase();

/** What a refused change is answered with. */
export class VaultsError extends Error {
  constructor(readonly code: string, message: string, readonly fix?: string) { super(message); }
}

/** The names in `<configDir>/vaults.json`, for display; null when nobody chose another vault or place beside this main vault. */
export function shownVaults(configDir: string, main: string): { added: CredentialBackend[]; newKeys: CredentialBackend; within: Record<string, string> } | null {
  try {
    const seen = JSON.parse(fs.readFileSync(path.join(configDir, 'vaults.json'), 'utf-8')) as Record<string, unknown> | null;
    if (seen?.['main'] !== main || !Array.isArray(seen['added'])) return null;
    const added = [...new Set(seen['added'].filter(isVaultName))].filter((n) => n !== main);
    const to = seen['new_keys'];
    return { added, newKeys: isVaultName(to) && added.includes(to) ? to : (main as CredentialBackend),
      within: Object.fromEntries(entriesOf(seen['within']).filter((e): e is [string, string] => isVaultName(e[0]) && typeof e[1] === 'string')) };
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
  /** The server or account alone, which a place inside a vault was chosen for. */
  account?(name: CredentialBackend): string;
  /** What the settings call the place inside a vault that they name; '' when that is not known. */
  homeName?(name: CredentialBackend): string;
  /** A cache in front of a place inside the main vault, where its keys are kept in memory. */
  cached?(name: CredentialBackend, store: CredentialStore): CredentialStore;
  /** Makes the store of an added vault. */
  open(name: CredentialBackend): Promise<CredentialStore>;
}

/** What a change did in a vault: how to take it back while it is not recorded, and what is left to do once it is. `after` must not throw. */
interface Done { undo(): Promise<unknown>; after?(): Promise<void> }

export class VaultsStore implements CredentialStore {
  private readonly changes = new OneAtATime();
  private readonly opened = new Map<Place, Promise<CredentialStore>>();
  private loaded: { stamp: string; record: VaultsRecord } | null = null;
  private loading: { stamp: string; record: Promise<VaultsRecord> } | null = null;

  constructor(private readonly inner: CredentialStore, private readonly options: VaultsOptions) {}

  get main(): CredentialBackend { return this.options.main; }

  /** Found through every wrapper around this store. */
  get vaults(): VaultsStore { return this; }

  // MARK: the record

  private get file(): string { return path.join(this.options.configDir, 'vaults.json'); }
  private none(): VaultsRecord { return { added: [], newKeys: this.options.main, within: new Map(), projects: new Map(), names: new Map(), keys: new Map(), loose: new Set(), before: new Map(), at: new Map() }; }

  /** Changes whenever a process that changed the record wrote the file beside it; '' while nobody ever chose another vault or place. */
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
    const { added, new_keys: newKeys, keys, loose, before, at, within, projects, names } = parsed ?? {};
    // One that cannot be read says nothing about where a key is, and guessing could read another one.
    if (parsed?.['v'] !== 1 || !Array.isArray(added) || !added.every(isVaultName) || !isVaultName(newKeys) || keys === null || typeof keys !== 'object') {
      throw new VaultsError('vaults_unreadable', 'The record of which vault holds which key cannot be read', 'Run: aquaman doctor');
    }
    return { added, newKeys, keys: placesOf(keys), loose: new Set(Array.isArray(loose) ? loose.filter((n) => typeof n === 'string') : []), before: placesOf(before), at: textsOf(at), names: textsOf(names), projects: placesOf(projects),
      within: new Map([...placesOf(within)].filter((e): e is [CredentialBackend, Place] => e[0] === vaultOf(e[1]))) };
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
   * the other had not seen. It returns false when the record stays as it is.
   */
  private change(alter: (r: VaultsRecord) => void | false | Done | Promise<void | false | Done>): Promise<void> {
    const busy = (): Error => new VaultsError('vaults_busy', 'Another aquaman process is changing the vaults', 'Try again');
    return this.changes.run(() => withLockFile(path.join(this.options.configDir, 'vaults.lock'), busy, async () => {
      const next = await this.read();
      const done = await alter(next);
      if (done === false) return;
      const text = JSON.stringify({
        v: 1, added: next.added, new_keys: next.newKeys, keys: Object.fromEntries(next.keys), loose: [...next.loose].filter((n) => next.keys.has(n)), before: Object.fromEntries(next.before), at: Object.fromEntries(next.at),
        within: Object.fromEntries(next.within), projects: Object.fromEntries(next.projects), names: Object.fromEntries(next.names),
      });
      try {
        await this.inner.set(RESERVED_SERVICE, VAULTS_KEY, text);
      } catch (err) {
        // A vault can keep what it reported as failed. Where that is not known both copies stay, because the record may name either.
        const kept = await fresh(this.inner, RESERVED_SERVICE, VAULTS_KEY).catch(() => undefined);
        if (kept !== text) {
          if (kept !== undefined) await done?.undo().catch(() => { /* an item nothing reads */ });
          throw err;
        }
      }
      const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ main: this.options.main, added: next.added, new_keys: next.newKeys, within: Object.fromEntries([...next.within].map(([v, p]) => [v, next.names.get(p) ?? folderOf(p)])) })}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.loading = null;
      this.loaded = { stamp: this.stamp(), record: next };
      await done?.after?.();
    }));
  }

  /** The next question is answered from the vaults themselves. */
  forget(): void {
    this.loaded = this.loading = null;
    for (const store of this.opened.values()) void store.then((s) => (s as { flush?: () => void }).flush?.(), () => { /* it did not open */ });
  }

  // MARK: which vault

  private open(name: Place): Promise<CredentialStore> {
    let store = this.opened.get(name);
    if (!store) {
      store = name === vaultOf(name) ? this.options.open(name) : this.openFolder(name);
      this.opened.set(name, store);
      // A vault that does not open is not tried again by every request: opening one can start its tool.
      store.catch(() => { setTimeout(() => { if (this.opened.get(name) === store) this.opened.delete(name); }, REOPEN_MS).unref(); });
    }
    return store;
  }

  private async openFolder(place: Place): Promise<CredentialStore> {
    const vault = vaultOf(place);
    const { folders } = vault === this.options.main ? this.inner : await this.open(vault);
    if (!folders) throw new VaultsError('vault_no_folders', `${VAULT_TITLE[vault]} has one place only`);
    const store = folders.open(folderOf(place));
    // An added vault's own cache is in front of its places already.
    return vault === this.options.main ? this.options.cached?.(vault, store) ?? store : store;
  }
  private closeAll(name: CredentialBackend): void {
    for (const place of [...this.opened.keys()]) if (vaultOf(place) === name) this.opened.delete(place);
  }

  /** What the settings say about where a place is, as far as the person's yes depended on it. */
  private where(place: Place): string {
    const vault = vaultOf(place);
    return (place === vault ? this.options.where?.(vault) : this.options.account?.(vault)) ?? '';
  }

  /** A place inside a vault as the person knows it; '' when the settings name it by an id. */
  private folderName(r: VaultsRecord, place: Place): string {
    return r.names.get(place) ?? (place === vaultOf(place) ? this.options.homeName?.(vaultOf(place)) ?? '' : folderOf(place));
  }

  /** A vault as a question names it, with the place the settings give it; `account` leaves out the folder, for a question that names one. */
  called(name: CredentialBackend, account = false): string {
    const where = account ? this.options.account?.(name) : this.where(name);
    return where ? `${VAULT_TITLE[name]} (${where})` : VAULT_TITLE[name];
  }

  /** Whether an added vault is somewhere else now than where a person agreed to it. The settings are a file any program can edit. */
  async moved(name: CredentialBackend): Promise<boolean> {
    const { added, at } = await this.record();
    return added.includes(name) && (at.get(name) ?? '') !== this.where(name);
  }

  private sureOfVault(vault: CredentialBackend, r: VaultsRecord): void {
    if (vault !== this.options.main && !r.added.includes(vault)) throw new VaultsError('vault_not_added', `${VAULT_TITLE[vault]} was not added`, `aquaman vault add ${vault}`);
  }

  /** The store of an added vault or of a place inside one, where the person agreed to it and nowhere else. */
  private async openAdded(place: Place, r: VaultsRecord): Promise<CredentialStore> {
    const vault = vaultOf(place);
    if ((r.at.get(place) ?? '') !== this.where(place)) {
      const again = vault === this.options.main ? `vault place ${r.names.get(place) ?? folderOf(place)}` : `vault add ${vault}`;
      throw new VaultsError('vault_changed', `The settings name another ${vault === place ? 'place' : 'server or account'} for ${VAULT_TITLE[vault]} than the one you agreed to`, `If you changed it: aquaman ${displayable(again)}. If you did not, look at ~/.aquaman/config.yaml`);
    }
    this.sureOfVault(vault, r);
    return this.open(place);
  }

  /** Whether the settings name another server or account for a place than when a person agreed to it. */
  async changed(place: Place): Promise<boolean> {
    const at = (await this.record()).at.get(place);
    return at !== undefined && at !== this.where(place);
  }

  /** Throws for a place that cannot be used as it was agreed to, before a question about it. */
  async sure(place: Place): Promise<void> {
    const r = await this.record();
    await this.storeAt(vaultOf(place), r);
    if (r.at.has(place)) await this.storeAt(place, r);
  }

  private async storeAt(place: Place, record: VaultsRecord): Promise<CredentialStore> {
    return place === this.options.main ? this.inner : this.openAdded(place, record);
  }

  /** The place of a key that is not where the main vault's own keys are; null for those. */
  private async placeOf(service: string, key: string): Promise<Place | null> {
    if (isReservedService(service)) return null;
    const r = await this.record();
    return r.keys.get(knownAs(r, `${service}/${key}`) ?? '') ?? null;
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
    return this.reading(service, key, (store) => store.get(service, key));
  }
  async getFresh(service: string, key: string): Promise<string | null> {
    return this.reading(service, key, (store) => fresh(store, service, key));
  }
  /** A key that was moved while it was being read is read again at its new place. */
  private async reading(service: string, key: string, read: (store: CredentialStore) => Promise<string | null>): Promise<string | null> {
    const place = await this.placeOf(service, key);
    const value = await read(await this.storeOf(service, key));
    return value === null && await this.placeOf(service, key) !== place ? read(await this.storeOf(service, key)) : value;
  }
  async exists(service: string, key: string): Promise<boolean> {
    return (await this.storeOf(service, key)).exists(service, key);
  }

  /** Once there is more than one place, a write is a change like a move: one beside the other would leave the key with the older value, or bring back a deleted one. */
  async set(service: string, key: string, value: string, metadata?: Record<string, string>, wanted?: Place): Promise<void> {
    if (isReservedService(service) || (this.stamp() === '' && (wanted ?? this.options.main) === this.options.main)) return this.inner.set(service, key, value, metadata);
    const name = `${service}/${key}`;
    await this.change(async (r) => {
      const known = knownAs(r, name);
      const goes = (known && r.keys.get(known)) ?? wanted ?? placeForNew(r);
      if (known !== undefined || goes === this.options.main || await this.inner.exists(service, key)) {
        await (known === undefined ? this.inner : await this.storeAt(goes, r)).set(service, key, value, metadata);
        return false;
      }
      const target = await this.free(r, name, goes);
      const undo = (): Promise<unknown> => target.delete(service, key);
      try { await target.set(service, key, value, metadata); } catch (err) {
        // Nobody knows of what may have been stored, so it does not stay.
        await undo().catch(() => { /* an item nothing reads */ });
        throw err;
      }
      r.keys.set(name, goes);
      return { undo };
    });
  }

  /** The store of the place a key is to go to, once it is sure that it has no item under the name this one would get. */
  private async free(record: VaultsRecord, name: string, goes: Place): Promise<CredentialStore> {
    const target = await this.storeAt(goes, record);
    const twin = [...record.keys].find(([other, at]) => at === goes && item(target, other) === item(target, name));
    if (twin || await target.exists(...split(name))) {
      const called = this.calledIn(record, goes);
      throw new VaultsError('vault_item_taken', `${called} already has an item under the name ${name} would get${twin ? `: ${twin[0]}` : ''}`, `Rename or delete that item in ${called}, or store the key under another name`);
    }
    return target;
  }

  /** Throws what would keep a key that is stored nowhere yet from being stored, before a person is asked to type it. */
  async checkRoom(service: string, key: string, project?: string): Promise<void> {
    const record = await this.record();
    const goes = await this.placeForNew(project);
    if (goes !== this.options.main) await this.free(record, `${service}/${key}`, goes);
  }

  async delete(service: string, key: string): Promise<boolean> {
    if (isReservedService(service) || this.stamp() === '') return this.inner.delete(service, key);
    let had = false;
    await this.change(async (r) => {
      const known = knownAs(r, `${service}/${key}`);
      if (known === undefined) { had = await this.inner.delete(service, key); return false; }
      const place = r.keys.get(known)!;
      const store = await this.storeAt(place, r);
      try { had = await store.delete(service, key); } catch (err) {
        // A place that is no more has nothing to delete.
        if (isVaultLocked(err) || !(await this.gone(place, r).catch(() => false))) throw err;
      }
      r.keys.delete(known);
      return undefined;
    });
    return had;
  }

  private async gone(place: Place, r: VaultsRecord): Promise<boolean> {
    if (place === vaultOf(place)) return false;
    const all = await (await this.storeAt(vaultOf(place), r)).folders?.list();
    return all !== undefined && !all.some((f) => f.id === folderOf(place));
  }

  /** The keys in the place the settings of the main vault name, under their right names. */
  private async listMain(): Promise<Array<{ service: string; key: string }>> {
    return (await this.inner.list()).map((c) => {
      const [service, key] = split(rightName(c, this.options.main, this.options.services));
      return { ...c, service, key };
    });
  }

  /** What is in an added vault is answered from the record, so that listing asks nobody and a locked vault hides nothing. `folder_id` is the place inside it, where that is not the one the settings name. */
  async list(service?: string): Promise<Array<{ service: string; key: string; linked?: string; vault?: string; folder?: string; folder_id?: string }>> {
    const record = await this.record();
    const { keys } = record;
    const own = this.options.main === '1password' ? await this.listMain() : await this.inner.list(service);
    const out: Awaited<ReturnType<VaultsStore['list']>> = own.filter((c) => (!service || c.service === service) && !keys.has(`${c.service}/${c.key}`));
    for (const [name, place] of keys) {
      const [s, k] = split(name);
      if (!service || s === service) out.push({ service: s, key: k, vault: vaultOf(place), ...(place === vaultOf(place) ? {} : { folder: this.folderName(record, place), folder_id: folderOf(place) }) });
    }
    return out;
  }

  // MARK: places inside a vault

  /** A place as an error names it. Somebody else may have given the name. */
  private calledIn(r: VaultsRecord, place: Place): string {
    const name = this.folderName(r, place);
    return name ? `${VAULT_TITLE[vaultOf(place)]}, \u201c${displayable(name)}\u201d` : this.called(vaultOf(place));
  }
  async nameOf(place: Place): Promise<string> { return this.folderName(await this.record(), place); }

  /** Where a key that is not stored yet goes: what was chosen for the project, or in general. */
  async placeForNew(project?: string): Promise<Place> {
    const r = await this.record();
    return (project === undefined ? undefined : r.projects.get(project)) ?? placeForNew(r);
  }

  private async foldersOf(vault: CredentialBackend): Promise<VaultFolders> {
    const r = await this.record();
    this.sureOfVault(vault, r);
    const { folders } = await this.storeAt(vault, r);
    if (!folders) throw new VaultsError('vault_no_folders', `${VAULT_TITLE[vault]} has one place only`);
    return folders;
  }

  /** The places inside a vault, the one the settings name first, and how many keys are where its new keys go. Reading them can make the vault ask the person. */
  async foldersIn(vault: CredentialBackend): Promise<{ word: VaultFolders['word']; can_make: boolean; folders: Array<VaultFolder & { now: boolean; place: Place }>; projects: Array<{ project: string; place: Place }> }> {
    const folders = await this.foldersOf(vault);
    const all = (await folders.list()).filter((f) => FOLDER_ID.test(f.id));
    const home = folders.home(all);
    const { within, projects } = await this.record();
    const now = within.get(vault) ?? vault;
    // It may not be there yet: then it is made with the first key, and has no id.
    const first = { id: home?.id ?? '', name: home?.name ?? (this.options.homeName?.(vault) || `the ${folders.word} in your settings`), place: vault as Place };
    const others = all.filter((f) => f !== home).sort((a, b) => a.name.localeCompare(b.name)).map(({ id, name }) => ({ id, name, place: placeIn(vault, id) }));
    return {
      word: folders.word, can_make: folders.make !== undefined, folders: [first, ...others].map((f) => ({ ...f, now: f.place === now })),
      projects: [...projects].filter(([, at]) => vaultOf(at) === vault).map(([project, place]) => ({ project, place })),
    };
  }

  /** After a person agreed to it by this name. */
  async makeFolder(vault: CredentialBackend, name: string): Promise<VaultFolder> {
    const { make, word } = await this.foldersOf(vault);
    if (!make) throw new VaultsError('folder_not_made', `aquaman cannot make a ${word} in ${VAULT_TITLE[vault]}`, `Make it in ${VAULT_TITLE[vault]}, then choose it here`);
    const made = await make(name);
    if (!FOLDER_ID.test(made.id)) throw new VaultsError('folder_not_made', `${VAULT_TITLE[vault]} did not say where the new ${word} is`);
    return made;
  }

  /** The names of the keys at a place, aquaman's own records left out. */
  async keysAt(place: Place): Promise<string[]> {
    const { keys } = await this.record();
    if (place !== this.options.main) return [...keys].filter(([, at]) => at === place).map(([name]) => name);
    return (await this.listMain()).filter((c) => !isReservedService(c.service)).map((c) => `${c.service}/${c.key}`).filter((name) => !keys.has(name));
  }
  /** Whether aquaman stored a key under this name at a place, or under another one that is the same item there. */
  async holds(place: Place, name: string): Promise<boolean> {
    const all = await this.keysAt(place);
    return all.includes(name) || (vaultOf(place) === '1password' && all.some((known) => title(known) === title(name)));
  }
  async whereIs(service: string, key: string): Promise<Place> { return (await this.placeOf(service, key)) ?? this.options.main; }
  /** Where new keys of one vault go. */
  async within(vault: CredentialBackend): Promise<Place> { return (await this.record()).within.get(vault) ?? vault; }

  /**
   * After a person agreed to a place: it may be read and written from now on.
   * Without `projects` new keys go there, with them those of these projects
   * only, and with none of them it is agreed to and nothing else. A project
   * that is given the general place has none of its own again. `renew` is for
   * a question that said the settings name another server or account now.
   */
  async choose(place: Place, name: string, projects?: string[], renew = false): Promise<void> {
    await this.change((r) => {
      const vault = vaultOf(place);
      this.sureOfVault(vault, r);
      const known = place === vault || (r.at.get(place) === this.where(place) && r.names.get(place) === name);
      if (!known) {
        if (!renew && r.at.has(place) && r.at.get(place) !== this.where(place)) throw new VaultsError('vault_changed', `The settings of ${VAULT_TITLE[vault]} were changed meanwhile`, 'Try again');
        r.at.set(place, this.where(place));
        r.names.set(place, name);
      }
      if (projects === undefined) {
        if (place === vault) r.within.delete(vault); else r.within.set(vault, place);
        r.newKeys = vault;
        return undefined;
      }
      for (const project of projects) if (place === placeForNew(r)) r.projects.delete(project); else r.projects.set(project, place);
      return known && projects.length === 0 ? false : undefined;
    });
  }

  /**
   * After a person agreed: one key from its place to another. It is stored
   * there and read back, then recorded, and taken from the old place last, so
   * that whatever fails leaves it where it can be found. Returns whether a
   * copy stayed behind, because the old place did not let it go.
   */
  async moveTo(name: string, place: Place): Promise<{ left: boolean }> {
    const [service, key] = split(name);
    if (isReservedService(service)) throw new VaultsError('key_reserved', 'That name is kept for aquaman itself');
    let left = false;
    await this.change(async (r) => {
      const known = knownAs(r, name);
      const from = (known && r.keys.get(known)) ?? this.options.main;
      if (from === place) return false;
      const source = await this.storeAt(from, r);
      const value = await fresh(source, service, key);
      if (value === null) throw new VaultsError('key_missing', `${this.calledIn(r, from)} has no ${name}`, `If you moved its item yourself, put it back there`);
      const target = await this.free(r, name, place);
      const undo = (): Promise<unknown> => target.delete(service, key);
      try {
        await target.set(service, key, value);
        if (await fresh(target, service, key) !== value) throw new VaultsError('vault_did_not_keep', `${this.calledIn(r, place)} did not give back what was stored, so the key stays where it was`);
      } catch (err) {
        await undo().catch(() => { /* an item nothing reads */ });
        throw err;
      }
      const wasLoose = known === undefined ? from === '1password' : r.loose.has(known);
      if (known !== undefined) { r.keys.delete(known); r.loose.delete(known); }
      if (place !== this.options.main) { r.keys.set(name, place); if (wasLoose) r.loose.add(name); }
      return { undo, after: async () => { left = !(await source.delete(service, key).catch(() => false)); } };
    });
    return { left };
  }

  // MARK: for the person

  async names(): Promise<{ added: CredentialBackend[]; newKeys: CredentialBackend }> {
    const { added, newKeys } = await this.record();
    return { added: [...added], newKeys };
  }

  /** Whether a vault could be added, before anybody is asked. */
  async check(name: CredentialBackend): Promise<void> {
    this.closeAll(name);
    try { await this.open(name); } catch (err) {
      throw new VaultsError('vault_not_ready', `${VAULT_TITLE[name]} cannot be opened yet: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * After a person agreed. Keys aquaman stored there before are used again;
   * one whose name is taken in another vault is left alone and counted. In
   * another place than the one the settings name only keys that were known to
   * be there are: others can write to a place that is shared. A
   * vault that is locked is added, and looked through once it opens.
   */
  async add(name: CredentialBackend): Promise<{ found: number; left: number }> {
    if (name === this.options.main) return { found: 0, left: 0 };
    const store = await this.open(name);
    let found = 0, left = 0;
    await this.change(async (r) => {
      const inMain = new Set((await this.inner.list()).map((c) => rightName(c, this.options.main, this.options.services)));
      // A key that is in the main vault as well was stored there last, while `vaults.json` was gone or another vault was the main one.
      for (const [known, at] of r.keys) if (inMain.has(known) && vaultOf(at) !== this.options.main) r.keys.delete(known);
      if (!r.added.includes(name)) r.added.push(name);
      r.at.set(name, this.where(name));
      for (const place of new Set([name, ...[...r.keys.values(), ...r.before.values()].filter((at) => vaultOf(at) === name)])) {
        if (place !== name) r.at.set(place, this.where(place));
        let here = store;
        let there: Array<{ service: string; key: string }> = [];
        // One that is no more keeps the others from nothing.
        try { here = place === name ? store : await this.open(place); there = await here.list(); } catch (err) { if (place === name && !isVaultLocked(err)) throw err; }
        const named = new Map([...r.before].filter(([, at]) => at === place).map(([known]) => [item(here, known), known]));
        const items = new Set([...r.keys].filter(([, at]) => at === place).map(([known]) => item(here, known)));
        for (const c of there) {
          const before = named.get(item(here, `${c.service}/${c.key}`));
          if (place !== name && before === undefined) continue;
          const called = before ?? rightName(c, name, this.options.services);
          if (isReservedService(split(called)[0]) || r.keys.get(called) === place) continue;
          // Also one that is the item of a name already known: it would be read under two.
          if (inMain.has(called) || r.keys.has(called) || items.has(item(here, called))) left++;
          else { r.keys.set(called, place); items.add(item(here, called)); found++; }
        }
        // Kept while the vault is locked: it is looked through later.
        if (there.length > 0) for (const known of named.values()) r.before.delete(known);
      }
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
      this.sureOfVault(name, r);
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
      r.within.delete(name);
      for (const [project, at] of r.projects) if (vaultOf(at) === name) r.projects.delete(project);
      for (const [key, at] of r.keys) if (vaultOf(at) === name) { r.keys.delete(key); r.before.set(key, at); keys++; }
      for (const place of r.at.keys()) if (vaultOf(place) === name) r.at.delete(place);
    });
    const store = this.opened.get(name);
    this.closeAll(name);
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
