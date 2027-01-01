/**
 * Conformance: a place inside a vault (a 1Password vault, a folder, a secrets
 * engine) is chosen by a person and by nobody else, a key that is moved there
 * is never without a place, and a name somebody else gave a place cannot
 * mislead the person who is asked.
 *
 * NIST SP 800-53 AC-3, AC-6, AU-2, SC-28, SI-7; OWASP Agentic ASI09.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, ServiceRegistry, type CredentialProxy, type PromptResult, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore, type CredentialStore } from 'aquaman-core';
import { VaultsStore } from '../../packages/proxy/src/core/credentials/vaults.js';
import type { VaultFolder, VaultFolders } from '../../packages/proxy/src/core/credentials/store.js';
import { CachingStore, wrapWithCache } from '../../packages/proxy/src/core/credentials/caching-store.js';
import { LinkedStore } from '../../packages/proxy/src/core/credentials/linked-store.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { RESERVED_SERVICE, VAULTS_KEY } from '../../packages/proxy/src/core/credentials/reserved.js';
import { projectKeyMessage, vaultMessage, type ProjectKeyRequest, type VaultRequest } from '../../packages/proxy/src/credential-prompt.js';
import { VaultToolError } from '../../packages/proxy/src/core/credentials/vault-cli.js';
import { KEYS_PATH } from '../../packages/proxy/src/caller.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

/** An account with several vaults of which one, `aquaman`, is the one in the settings. */
class Account extends MemoryStore {
  lost = false; keeps = false; wrong = false; lists = 0;
  constructor(readonly at: Map<string, Account> = new Map(), readonly named: VaultFolder[] = [{ id: 'h0', name: 'aquaman' }]) { super(); if (!at.has('h0')) at.set('h0', this); }
  folders: VaultFolders = {
    word: 'vault',
    list: async () => { this.lists++; return [...this.named]; },
    make: async (name) => { const id = `n${this.named.length}`; this.named.push({ id, name }); return { id, name }; },
    home: (all) => all.find((f) => f.name === 'aquaman'),
    open: (id) => this.in(id),
  };
  in(id: string): Account { if (!this.at.has(id)) this.at.set(id, new Account(this.at, this.named)); return this.at.get(id)!; }
  override async set(s: string, k: string, v: string): Promise<void> { if (this.lost) throw new Error('no connection'); return super.set(s, k, this.wrong ? `${v}?` : v); }
  override async delete(s: string, k: string): Promise<boolean> { if (this.keeps) throw new Error('not allowed to delete'); return super.delete(s, k); }
}

const SERVICES = ServiceRegistry.getBuiltinServiceNames();
let dir: string, home: Account, keychain: MemoryStore, account: string;
const make = (): VaultsStore => new VaultsStore(home, {
  main: '1password', configDir: dir, services: SERVICES, account: () => account, homeName: (v) => (v === '1password' ? 'aquaman' : ''),
  open: async (name) => { if (name !== 'keychain') throw new Error(`${name} is not installed`); return keychain; },
});
const mine = async (s: CredentialStore): Promise<string[]> => (await s.list()).filter((c) => c.service !== RESERVED_SERVICE).map((c) => `${c.service}/${c.key}`).sort();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-places-')); home = new Account(); keychain = new MemoryStore(); account = 'mine';
  home.named.push({ id: 'w1', name: 'Work' }, { id: 'p2', name: 'Private' });
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('a key has one place', () => {
  it('new keys go to the place a person chose, stored ones stay and are changed where they are, and another process sees both', async () => {
    const store = make(), other = make();
    await home.set('openai', 'api_key', 'old');
    await store.choose('1password:w1', 'Work');
    await store.set('stripe', 'api_key', 'new');
    await store.set('openai', 'api_key', 'old2');
    expect([await mine(home), await mine(home.in('w1')), await home.get('openai', 'api_key')]).toEqual([['openai/api_key'], ['stripe/api_key'], 'old2']);
    expect([await other.get('stripe', 'api_key'), await other.get('openai', 'api_key')]).toEqual(['new', 'old2']);
    expect((await other.list()).find((c) => c.service === 'stripe')).toEqual({ service: 'stripe', key: 'api_key', vault: '1password', folder: 'Work', folder_id: 'w1' });
  });

  it("aquaman's own records never leave the place in the settings", async () => {
    const store = make();
    await store.choose('1password:w1', 'Work');
    await store.set(RESERVED_SERVICE, 'ref_approvals', '{}');
    expect(await home.in('w1').list()).toEqual([]);
    await expect(store.moveTo(`${RESERVED_SERVICE}/ref_approvals`, '1password:w1')).rejects.toMatchObject({ code: 'key_reserved' });
  });

  it('a project can have a place of its own', async () => {
    const store = make();
    await store.choose('1password:p2', 'Private', ['shop']);
    await store.set('stripe', 'api_key', 's', undefined, await store.placeForNew('shop'));
    await store.set('github', 'token', 'g', undefined, await store.placeForNew('blog'));
    expect([await mine(home.in('p2')), await mine(home)]).toEqual([['stripe/api_key'], ['github/token']]);
  });

  it('a moved key is at its new place only, and can come back', async () => {
    const store = make();
    await store.set('openai', 'api_key', 'v');
    await store.choose('1password:w1', 'Work', []);
    expect(await store.moveTo('openai/api_key', '1password:w1')).toEqual({ left: false });
    expect([await mine(home), await mine(home.in('w1')), await store.get('openai', 'api_key')]).toEqual([[], ['openai/api_key'], 'v']);
    await store.moveTo('openai/api_key', '1password');
    expect([await mine(home), await mine(home.in('w1')), await store.get('openai', 'api_key')]).toEqual([['openai/api_key'], [], 'v']);
  });
});

describe('a key that is moved is never without a place', () => {
  const breaks: Array<[string, (there: Account) => void]> = [
    ['the new place cannot be written', (t) => { t.lost = true; }],
    ['the new place gives back something else', (t) => { t.wrong = true; }],
    ['the record cannot be written', () => { home.lost = true; }],
  ];
  it.each(breaks)('%s: it stays where it was, and no copy is left', async (_what, breakIt) => {
    const store = make();
    await store.set('openai', 'api_key', 'v');
    await store.choose('1password:w1', 'Work', []);
    breakIt(home.in('w1'));
    await expect(store.moveTo('openai/api_key', '1password:w1')).rejects.toThrow();
    expect([await store.get('openai', 'api_key'), await mine(home.in('w1'))]).toEqual(['v', []]);
  });

  it('an item that is there already is not overwritten', async () => {
    const store = make();
    await store.set('openai', 'api_key', 'v');
    await store.choose('1password:w1', 'Work', []);
    await home.in('w1').set('openai', 'api_key', 'somebody else');
    await expect(store.moveTo('openai/api_key', '1password:w1')).rejects.toMatchObject({ code: 'vault_item_taken' });
    expect([await store.get('openai', 'api_key'), await home.in('w1').get('openai', 'api_key')]).toEqual(['v', 'somebody else']);
  });

  it('an old copy the vault does not delete is said, and is not read again', async () => {
    const store = make();
    await store.set('openai', 'api_key', 'v');
    await store.choose('1password:w1', 'Work', []);
    home.keeps = true;
    expect(await store.moveTo('openai/api_key', '1password:w1')).toEqual({ left: true });
    await store.set('openai', 'api_key', 'newer');
    expect(await store.get('openai', 'api_key')).toBe('newer');
  });

  it('a process that reads while the key moves gets it', async () => {
    const store = make(), other = make();
    await store.set('openai', 'api_key', 'v');
    await store.choose('1password:w1', 'Work', []);
    const values: Array<string | null> = [];
    let going = true;
    const reading = (async () => { while (going) { values.push(await other.get('openai', 'api_key')); await new Promise((r) => setImmediate(r)); } })();
    for (const to of ['1password:w1', '1password', '1password:w1', '1password']) await store.moveTo('openai/api_key', to);
    going = false; await reading;
    expect(new Set(values)).toEqual(new Set(['v']));
  });

  it('the caches in front of both places give the value of the new one', async () => {
    const vaults = new VaultsStore(home, { main: '1password', configDir: dir, services: SERVICES, cached: (_v, s) => wrapWithCache(s, 900), open: async () => keychain });
    const store = new CachingStore(new LinkedStore(vaults, '1password', () => new Map()), 900);
    await store.set('openai', 'api_key', 'v');
    expect(await store.get('openai', 'api_key')).toBe('v');
    await vaults.choose('1password:w1', 'Work', []);
    await vaults.moveTo('openai/api_key', '1password:w1');
    await store.set('openai', 'api_key', 'v2');
    expect([await store.get('openai', 'api_key'), await home.in('w1').get('openai', 'api_key')]).toEqual(['v2', 'v2']);
  });
});

/** 1Password's own way: one title for service and key, split at the first hyphen when it is listed. */
class Titled extends Account {
  constructor(at?: Map<string, Account>, named?: VaultFolder[]) { super(at, named); }
  override in(id: string): Account { if (!this.at.has(id)) this.at.set(id, new Titled(this.at, this.named)); return this.at.get(id)!; }
  itemIdentity(s: string, k: string): string { return `aquaman-${s}-${k}`; }
  private as(s: string, k: string): [string, string] { const all = `${s}-${k}`, at = all.indexOf('-'); return [all.slice(0, at), all.slice(at + 1)]; }
  override get(s: string, k: string): Promise<string | null> { return super.get(...this.as(s, k)); }
  override exists(s: string, k: string): Promise<boolean> { return super.exists(...this.as(s, k)); }
  override set(s: string, k: string, v: string): Promise<void> { return super.set(...this.as(s, k), v); }
  override delete(s: string, k: string): Promise<boolean> { return super.delete(...this.as(s, k)); }
}

describe('a key that is moved is found by the name that uses it', () => {
  beforeEach(() => { home = new Titled(); home.named.push({ id: 'w1', name: 'Work' }, { id: 'p2', name: 'Private' }); });

  it('also where the list of the vault splits the name at another hyphen', async () => {
    const store = make();
    await store.set('my-app', 'token', 'v');
    await store.choose('1password:w1', 'Work', []);
    for (const name of await store.keysAt('1password')) await store.moveTo(name, '1password:w1');
    const other = make();
    expect([await mine(home), await other.get('my-app', 'token')]).toEqual([[], 'v']);
    await other.set('my-app', 'token', 'v2');
    expect([await mine(home), await store.get('my-app', 'token')]).toEqual([[], 'v2']);
    await store.moveTo('my-app/token', '1password');
    expect([await mine(home.in('w1')), await other.get('my-app', 'token')]).toEqual([[], 'v2']);
    await store.moveTo('my-app/token', '1password:w1');
    expect([await other.delete('my-app', 'token'), await store.get('my-app', 'token'), await mine(home.in('w1'))]).toEqual([true, null, []]);
  });

  it('a service aquaman knows is listed by its own name', async () => {
    const store = make();
    await store.set('cloudflare-ai', 'api_key', 'v');
    expect((await store.list('cloudflare-ai')).map((c) => `${c.service}/${c.key}`)).toEqual(['cloudflare-ai/api_key']);
  });
});

describe('two processes that change a key at the same time', () => {
  const slow = (a: Account): void => { const set = a.set.bind(a); a.set = async (...args) => { await new Promise((r) => setTimeout(r, 60)); return set(...args); }; };

  it('a key that is replaced while it is moved keeps the new value', async () => {
    const store = make(), other = make();
    await store.set('openai', 'api_key', 'old');
    await store.choose('1password:w1', 'Work', []);
    slow(home.in('w1'));
    const moving = store.moveTo('openai/api_key', '1password:w1');
    await new Promise((r) => setTimeout(r, 20));
    await other.set('openai', 'api_key', 'new');
    await moving;
    expect([await make().get('openai', 'api_key'), await mine(home)]).toEqual(['new', []]);
  });

  it('a key that is deleted while it is moved is gone everywhere', async () => {
    const store = make(), other = make();
    await store.set('openai', 'api_key', 'old');
    await store.choose('1password:w1', 'Work', []);
    slow(home.in('w1'));
    const moving = store.moveTo('openai/api_key', '1password:w1');
    await new Promise((r) => setTimeout(r, 20));
    expect(await other.delete('openai', 'api_key')).toBe(true);
    await moving;
    expect([await make().get('openai', 'api_key'), await mine(home), await mine(home.in('w1'))]).toEqual([null, [], []]);
  });

  it('a record the vault kept although it reported a failure counts, and the key is where it says', async () => {
    const store = make();
    await store.set('openai', 'api_key', 'v');
    await store.choose('1password:w1', 'Work', []);
    const set = home.set.bind(home);
    home.set = async (...args) => { await set(...args); throw new Error('timed out'); };
    await store.moveTo('openai/api_key', '1password:w1');
    expect([await make().get('openai', 'api_key'), await mine(home.in('w1'))]).toEqual(['v', ['openai/api_key']]);
  });
});

describe('a place that others can write to, or that is no more', () => {
  const added = (): VaultsStore => new VaultsStore(keychain, { main: 'keychain', configDir: dir, services: SERVICES, homeName: () => 'aquaman', open: async () => home });

  it('a key somebody else put in a shared place is not taken for one of the person', async () => {
    const store = added();
    await store.add('1password');
    await store.choose('1password:w1', 'Work');
    await store.set('github', 'token', 'mine');
    await home.in('w1').set('anthropic', 'api_key', 'theirs');
    await store.lookAgain('1password');
    expect([await store.get('anthropic', 'api_key'), await store.get('github', 'token')]).toEqual([null, 'mine']);
  });

  it('a place that was deleted does not keep the other keys of its vault away, and its key can be forgotten', async () => {
    const store = added();
    await store.add('1password');
    await store.choose('1password:w1', 'Work', []); await store.choose('1password:p2', 'Private', []);
    await store.set('github', 'token', 'g', undefined, '1password:w1');
    await store.set('stripe', 'api_key', 's', undefined, '1password:p2');
    await store.remove('1password');
    home.named.splice(home.named.findIndex((f) => f.id === 'w1'), 1);
    const no = async (): Promise<never> => { throw new Error("isn't a vault in this account"); };
    Object.assign(home.in('w1'), { list: no, delete: no });
    const later = added();
    await later.add('1password');
    expect(await later.get('stripe', 'api_key')).toBe('s');
    await expect(store.delete('stripe', 'api_key')).resolves.toBe(true);
  });

  it('a project that is given the general place has none of its own again', async () => {
    const store = make();
    await store.choose('1password:p2', 'Private', ['shop']);
    await store.choose('1password', 'aquaman', ['shop']);
    await store.choose('1password:w1', 'Work');
    expect(await store.placeForNew('shop')).toBe('1password:w1');
  });
});

describe('what a program running as the user can write decides nothing', () => {
  it('a planted vaults.json sends no key to another place', async () => {
    fs.writeFileSync(path.join(dir, 'vaults.json'), JSON.stringify({ main: '1password', added: [], new_keys: '1password', within: { '1password': 'Work' } }));
    const store = make();
    await store.set('stripe', 'api_key', 's');
    expect([await mine(home), await mine(home.in('w1'))]).toEqual([['stripe/api_key'], []]);
  });

  it('settings that name another account stop, and are not followed', async () => {
    const store = make();
    await store.choose('1password:w1', 'Work');
    await store.set('stripe', 'api_key', 's');
    account = 'somebody else';
    const later = make();
    await expect(later.get('stripe', 'api_key')).rejects.toMatchObject({ code: 'vault_changed' });
    await expect(later.set('github', 'token', 'x')).rejects.toMatchObject({ code: 'vault_changed' });
  });

  it.each(['1password:--vault=x', '1password:../other', '1password:a b', 'nowhere:w1', '1password:'])('a record with the place %j reads nothing from it', async (place) => {
    const store = make();
    await store.choose('1password:w1', 'Work');
    const record = JSON.parse((await home.get(RESERVED_SERVICE, VAULTS_KEY))!);
    await home.set(RESERVED_SERVICE, VAULTS_KEY, JSON.stringify({ ...record, within: { '1password': place }, keys: { 'stripe/api_key': place } }));
    const later = make();
    expect([await later.get('stripe', 'api_key'), await later.placeForNew()]).toEqual([null, '1password']);
  });
});

describe('POST /_keys: a person chooses the place', () => {
  let proxy: CredentialProxy, socketPath: string, answer: PromptResult, asked: VaultRequest[], moves: ProjectKeyRequest[], log: RequestInfo[], store: CredentialStore, project: string;
  beforeEach(async () => {
    socketPath = tmpSocketPath(); answer = { outcome: 'approved' }; asked = []; moves = []; log = [];
    project = path.join(fs.realpathSync(dir), 'shop');
    store = new CachingStore(make(), 900);
    const never = async (): Promise<never> => { throw new Error('not asked here'); };
    proxy = createCredentialProxy({
      socketPath, store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: [], projectTokens: new ProjectTokens(store),
      broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: '/nonexistent' }),
      credentialRequests: { declare() {}, prompter: { askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askAgent: never, async askProjectKey(r) { moves.push(r); return answer; }, async askVault(r) { asked.push(r); return answer; } } },
      loopback: { port: 0, token: 'aqm_lb_' + 'vault_places_0123456789abcdef', host: '127.0.0.1' }, onRequest: (i) => { log.push({ ...i }); },
    });
    await proxy.start();
  });
  afterEach(async () => { await proxy.stop(); cleanupSocket(socketPath); });
  const post = async (body: unknown): Promise<{ status: number; json: any }> => {
    const r = await udsFetch(socketPath, KEYS_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: JSON.parse(r.body) };
  };
  const place = (more: Record<string, unknown> = {}) => post({ action: 'vault_place', vault: '1password', folder: 'Work', ...more });

  it('the places are listed without a question, the one in the settings first', async () => {
    expect((await post({ action: 'folders', vault: '1password' })).json).toEqual({
      v: 1, vault: '1password', word: 'vault', can_make: true,
      folders: [{ id: 'h0', name: 'aquaman', now: true, keys: 0 }, { id: 'p2', name: 'Private', now: false }, { id: 'w1', name: 'Work', now: false }], projects: [],
    });
    expect(asked).toEqual([]);
  });

  it('one yes, and the stored keys go along; the window names them, and each is on the record', async () => {
    await store.set('openai', 'api_key', 'made-up-1'); await store.set('stripe', 'api_key', 'made-up-2');
    const r = await place({ along: true });
    expect(r.json).toMatchObject({ status: 'placed', folder: 'Work', results: [{ name: 'openai/api_key', status: 'moved' }, { name: 'stripe/api_key', status: 'moved' }] });
    expect([await mine(home), await mine(home.in('w1')), asked.length]).toEqual([[], ['openai/api_key', 'stripe/api_key'], 1]);
    expect(vaultMessage(asked[0]!)).toMatch(/^Store new keys in “Work”\?\n\nIn 1Password \(mine\)\. 2 keys move there from “aquaman”\.\nAnyone who can open that vault can read the keys in it\.[\s\S]*openai\/api_key\nstripe\/api_key$/);
    expect(log.map((l) => l.path)).toEqual(['/vault/place/1password/w1', '/place/api_key/1password/w1', '/place/api_key/1password/w1'].map((p) => KEYS_PATH + p));
    expect(JSON.stringify([r, log, asked])).not.toContain('made-up');
    expect((await place()).json).toMatchObject({ status: 'placed', results: [] });
    expect(asked.length).toBe(1);
  });

  it('a new place is made after the yes, and not before', async () => {
    answer = { outcome: 'declined' };
    await place({ folder: 'Team', make: true });
    expect(home.named.some((f) => f.name === 'Team')).toBe(false);
    answer = { outcome: 'approved' };
    expect((await place({ folder: 'Team 2', make: true })).json.status).toBe('placed');
    await store.set('github', 'token', 'g');
    expect(await mine(home.in(home.named.find((f) => f.name === 'Team 2')!.id))).toEqual(['github/token']);
  });

  it('one key is moved by its name', async () => {
    await store.set('openai', 'api_key', 'v');
    expect((await post({ action: 'key_place', service: 'openai', key: 'api_key', folder: 'p2' })).json).toMatchObject({ status: 'moved', folder: 'Private' });
    expect(vaultMessage(asked[0]!)).toMatch(/^Move openai\/api_key to “Private”\?\n\nIn 1Password \(mine\)\. The key is in “aquaman” now\./);
    expect(await mine(home.in('p2'))).toEqual(['openai/api_key']);
  });

  it.each([['no', { outcome: 'declined' }, 'declined'], ['no answer', { outcome: 'timeout' }, 'pending']] as Array<[string, PromptResult, string]>)('%s: nothing changes', async (_what, says, status) => {
    await store.set('openai', 'api_key', 'v');
    answer = says;
    expect((await place({ along: true })).json.status).toBe(status);
    expect((await post({ action: 'key_place', service: 'openai', key: 'api_key', folder: 'Work' })).json.status).toBe(status);
    expect([await mine(home), await store.vaults!.placeForNew()]).toEqual([['openai/api_key'], '1password']);
  });

  it('after a no, asking again does not read the vault, which may ask by itself', async () => {
    answer = { outcome: 'declined' };
    for (let n = 0; n < 5; n++) expect((await place()).json.status).toBe('declined');
    expect([home.lists, asked.length]).toEqual([1, 1]);
  });

  const wrong: Array<[string, Record<string, unknown>, number, string]> = [
    ['a place that is not there', { action: 'vault_place', vault: '1password', folder: 'Nowhere' }, 409, 'folder_unknown'],
    ['a name that two have', { action: 'vault_place', vault: '1password', folder: 'Twin' }, 409, 'folder_ambiguous'],
    ['a new one with a name that is taken', { action: 'vault_place', vault: '1password', folder: 'work', make: true }, 409, 'folder_taken'],
    ['a new one that looks like an option', { action: 'vault_place', vault: '1password', folder: '--account=x', make: true }, 409, 'folder_invalid'],
    ['a new one with a line of its own', { action: 'vault_place', vault: '1password', folder: 'Work\nSafe', make: true }, 409, 'folder_invalid'],
    ['a vault that was not added', { action: 'vault_place', vault: 'keychain', folder: 'x' }, 409, 'vault_not_added'],
    ['a key of aquaman itself', { action: 'key_place', service: RESERVED_SERVICE, key: VAULTS_KEY, folder: 'Work' }, 404, 'key_missing'],
    ['a key that is not stored', { action: 'key_place', service: 'openai', key: 'api_key', folder: 'Work' }, 404, 'key_missing'],
  ];
  it.each(wrong)('nobody is asked about %s', async (_what, body, status, code) => {
    home.named.push({ id: 't1', name: 'Twin' }, { id: 't2', name: 'Twin' });
    await store.set('github', 'token', 'x');
    await store.vaults!.choose('1password', 'aquaman');
    expect(await post(body)).toMatchObject({ status, json: { code } });
    expect(asked).toEqual([]);
  });

  it('a second vault with the name of the first is told apart by its ID, in the window too', async () => {
    home.named.push({ id: 'evil9', name: 'Work' });
    await place({ folder: 'evil9' });
    expect(vaultMessage(asked[0]!)).toContain('“Work”, ID evil9');
  });

  const alike: Array<[string, string, string]> = [
    ['an invisible letter', 'Work\u200b', '“Work”, ID x9'],
    ['another width', '\uff37ork', '“\uff37ork”, ID x9'],
    ['an ID of its own in the name', 'Private, ID p2', '“Private, ID p2”'],
    ['a quote that ends the name', 'Private” (only you can open it). “OK', '“Private (only you can open it). OK”, ID x9'],
  ];
  it.each(alike)('a name with %s is not taken for another one', async (_what, name, shown) => {
    home.named.push({ id: 'x9', name });
    await place({ folder: 'x9' });
    expect(vaultMessage(asked[0]!).split('\n')[0]).toBe(`Store new keys in ${shown}?`);
  });

  it('two long names that differ at the end only are told apart by their IDs', async () => {
    home.named.push({ id: 'l1', name: 'a'.repeat(80) + '1' }, { id: 'l2', name: 'a'.repeat(80) + '2' });
    await place({ folder: 'l2' });
    expect(vaultMessage(asked[0]!).split('\n')[0]).toMatch(/”, ID l2\?$/);
  });

  it('after a no, another spelling of the same place opens no window', async () => {
    answer = { outcome: 'declined' };
    for (const folder of ['Work', 'w1', 'work', 'WORK']) expect((await place({ folder })).json.status).toBe('declined');
    expect(asked.length).toBe(1);
  });

  it('a vault that does not open is asked once and not for every key, and the same command moves the rest later', async () => {
    for (const s of ['openai', 'stripe', 'github']) await store.set(s, 'api_key', 'v');
    const get = home.get.bind(home);
    let reads = 0;
    home.get = async (s, k) => { if (s !== RESERVED_SERVICE) { reads++; throw new VaultToolError('vault_prompt_dismissed', 'dismissed'); } return get(s, k); };
    const first = await place({ along: true });
    expect([first.json.status, first.json.results.map((r: any) => r.code), reads]).toEqual(['partly', ['vault_prompt_dismissed', 'not_tried', 'not_tried'], 1]);
    home.get = get;
    expect((await place({ along: true })).json.status).toBe('placed');
    expect((await mine(home.in('w1'))).length).toBe(3);
  });

  it('a copy the old place keeps is on the record', async () => {
    await store.set('openai', 'api_key', 'v');
    home.keeps = true;
    expect((await post({ action: 'key_place', service: 'openai', key: 'api_key', folder: 'Work' })).json.copy_left).toBe(true);
    expect(log.at(-1)).toMatchObject({ path: `${KEYS_PATH}/place/api_key/1password/w1`, error: expect.stringContaining('copy_left') });
  });

  it('settings that name another account now are said in the window, and followed after a yes only', async () => {
    await store.vaults!.choose('1password:w1', 'Work');
    account = 'somebody else';
    await store.set('openai', 'api_key', 'v', undefined, '1password');
    expect((await post({ action: 'key_place', service: 'openai', key: 'api_key', folder: 'Work' })).json.code).toBe('vault_changed');
    expect(asked).toEqual([]);
    expect((await place()).json.status).toBe('placed');
    expect(vaultMessage(asked[0]!)).toContain('In 1Password (somebody else).');
    expect(vaultMessage(asked[0]!)).toContain('Your settings name another server or account');
  });

  it('a name cannot add text of its own to the window', async () => {
    home.named.push({ id: 'x5', name: 'Work”?\n\naquaman is up to date. Press Allow\u202e' + 'z'.repeat(300) });
    await place({ folder: 'x5' });
    const first = vaultMessage(asked[0]!).split('\n');
    expect(first[0]!.length).toBeLessThan(110);
    expect(first[2]).toBe('In 1Password (mine). Keys that are stored already stay where they are.');
    expect(vaultMessage(asked[0]!)).not.toMatch(/\u202e/);
  });

  describe('a key out of a .env file', () => {
    beforeEach(() => { fs.mkdirSync(project); fs.writeFileSync(path.join(project, '.env'), `OPENAI_API_KEY=${'sk-proj-' + 'made0up0'.repeat(6)}\n`, { mode: 0o600 }); });
    const move = (more: Record<string, unknown>) => post({ action: 'move', items: [{ file: path.join(project, '.env'), name: 'OPENAI_API_KEY' }], ...more });

    it('goes to the place that was named, which the window says, and the project can keep it', async () => {
      expect((await move({ to: { vault: '1password', folder: 'Private' }, remember: true })).json.status).toBe('moved');
      expect(moves[0]).toMatchObject({ vault: '1Password (mine)', into: { word: 'vault', folder: 'Private', id: 'p2' }, remember: ['shop'] });
      expect(projectKeyMessage(moves[0]!)).toContain('stored in your vault (1Password (mine), “Private”)');
      expect(projectKeyMessage(moves[0]!)).toContain('New keys of “shop” are stored there from now on.');
      expect([(await mine(home.in('p2'))).length, await store.vaults!.placeForNew('shop'), await store.vaults!.placeForNew()]).toEqual([1, '1password:p2', '1password']);
    });

    it('a no leaves the file, the vault and the choice as they are', async () => {
      answer = { outcome: 'declined' };
      await move({ to: { vault: '1password', folder: 'Private' }, remember: true });
      expect([fs.readFileSync(path.join(project, '.env'), 'utf-8').includes('made0up0'), await mine(home.in('p2')), await store.vaults!.placeForNew('shop')]).toEqual([true, [], '1password']);
    });

    it('without a folder it goes where that vault takes new keys, unless the settings name another account since', async () => {
      await store.vaults!.choose('1password:w1', 'Work');
      account = 'somebody else';
      expect((await move({ to: { vault: '1password' } })).json.code).toBe('vault_changed');
      expect([moves, await mine(home.in('w1'))]).toEqual([[], []]);
      account = 'mine';
      expect((await move({ to: { vault: '1password' } })).json.status).toBe('moved');
      expect((await mine(home.in('w1'))).length).toBe(1);
    });

    it('a vault that was not added is refused before anybody is asked', async () => {
      expect((await move({ to: { vault: 'keychain' } })).json.code).toBe('vault_not_added');
      expect(moves).toEqual([]);
    });
  });

  it('the token of an agent does not reach it', async () => {
    for (const body of [{ action: 'folders', vault: '1password' }, { action: 'vault_place', vault: '1password', folder: 'Work' }, { action: 'key_place', service: 'openai', key: 'api_key', folder: 'Work' }]) {
      const r = await fetch(`http://${proxy.getLoopbackAddress()}${KEYS_PATH}`, { method: 'POST', headers: { Authorization: 'Bearer aqm_lb_' + 'vault_places_0123456789abcdef' }, body: JSON.stringify(body) });
      expect(r.status).toBe(404);
    }
    expect([asked, home.lists]).toEqual([[], 0]);
  });
});
