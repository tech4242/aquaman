/**
 * Conformance: with several vaults a key is read from the one it was stored
 * in and from no other, no file decides which that is, and no program adds a
 * vault or sends new keys to one without a person.
 *
 * NIST SP 800-53 AC-3, AC-6, AU-2, SC-28; OWASP Agentic ASI09.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, ServiceRegistry, type CredentialProxy, type PromptResult, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore, type CredentialStore } from 'aquaman-core';
import { VaultsStore, shownVaults } from '../../packages/proxy/src/core/credentials/vaults.js';
import { CachingStore } from '../../packages/proxy/src/core/credentials/caching-store.js';
import { LinkedStore } from '../../packages/proxy/src/core/credentials/linked-store.js';
import { VaultLockedError } from '../../packages/proxy/src/core/credentials/vault-lock.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { RESERVED_SERVICE, VAULTS_KEY } from '../../packages/proxy/src/core/credentials/reserved.js';
import { vaultMessage, type VaultRequest } from '../../packages/proxy/src/credential-prompt.js';
import { KEYS_PATH } from '../../packages/proxy/src/caller.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

/** Counts reads and can be told to fail, as a vault that asks a person or is locked. */
class Vault extends MemoryStore {
  reads: string[] = [];
  broken: Error | null = null;
  refuseWrites = false;
  vaultState?: () => 'locked' | 'unlocked';
  override async get(s: string, k: string): Promise<string | null> { this.reads.push(`${s}/${k}`); if (this.broken) throw this.broken; return super.get(s, k); }
  override async list(s?: string) { if (this.broken) throw this.broken; return super.list(s); }
  override async set(s: string, k: string, v: string): Promise<void> { if (this.refuseWrites) throw new Error('read only'); return super.set(s, k, v); }
}
/** Joins service and key into one title and splits it at the first hyphen, as 1Password's store does. */
class Joined extends Vault {
  itemIdentity(s: string, k: string): string { return `aquaman-${s}-${k}`; }
  private at(s: string, k: string): [string, string] { return ['', `${s}-${k}`]; }
  override async get(s: string, k: string) { return super.get(...this.at(s, k)); }
  override async set(s: string, k: string, v: string) { return super.set(...this.at(s, k), v); }
  override async exists(s: string, k: string) { return super.exists(...this.at(s, k)); }
  override async list() { return (await super.list()).map(({ key }) => ({ service: key.split('-')[0]!, key: key.split('-').slice(1).join('-') })); }
}

const SERVICES = ServiceRegistry.getBuiltinServiceNames();
let dir: string, main: Vault, keychain: Vault, bitwarden: Joined;
const make = (): VaultsStore => new VaultsStore(main, {
  main: '1password', configDir: dir, services: SERVICES,
  open: async (name) => { const s = { keychain, bitwarden }[name as string]; if (!s) throw new Error(`${name} is not installed`); return s; },
});
const file = (): string => path.join(dir, 'vaults.json');

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-vaults-')); main = new Vault(); keychain = new Vault(); bitwarden = new Joined(); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('a key has one place', () => {
  it('one vault: nothing is read that was not read before', async () => {
    await main.set('openai', 'api_key', 'v');
    expect(await make().get('openai', 'api_key')).toBe('v');
    expect(main.reads).toEqual(['openai/api_key']);
  });

  it('new keys go where the person said, old ones stay and are changed where they are, and another process sees both', async () => {
    const store = make(), other = make();
    await main.set('openai', 'api_key', 'old');
    await store.add('keychain');
    await store.use('keychain');
    await store.set('stripe', 'api_key', 'new');
    await store.set('openai', 'api_key', 'old2');
    expect([await keychain.get('stripe', 'api_key'), await main.get('stripe', 'api_key'), await main.get('openai', 'api_key'), await keychain.get('openai', 'api_key')]).toEqual(['new', null, 'old2', null]);
    expect([await other.get('stripe', 'api_key'), await other.get('openai', 'api_key')]).toEqual(['new', 'old2']);
    expect((await other.list()).filter((c) => c.service !== RESERVED_SERVICE)).toEqual([{ service: 'openai', key: 'api_key' }, { service: 'stripe', key: 'api_key', vault: 'keychain' }]);
    expect(await store.delete('stripe', 'api_key')).toBe(true);
    expect([await keychain.exists('stripe', 'api_key'), await other.get('stripe', 'api_key')]).toEqual([false, null]);
  });

  it("aquaman's own records stay in the main vault", async () => {
    const store = make();
    await store.add('keychain'); await store.use('keychain');
    await store.set(RESERVED_SERVICE, 'ref_approvals', '{}');
    expect([await main.exists(RESERVED_SERVICE, 'ref_approvals'), await keychain.list()]).toEqual([true, []]);
  });

  it('a vault added again brings back what aquaman stored there, under the right names, and no records and no second copies', async () => {
    await main.set('github', 'token', 'mine');
    await bitwarden.set('github', 'token', 'other');
    await bitwarden.set('openai', 'api_key', 'was here');
    await bitwarden.set(RESERVED_SERVICE, 'ref_approvals', 'planted');
    const store = make();
    expect(await store.add('bitwarden')).toEqual({ found: 1, left: 1 });
    expect([await store.get('github', 'token'), await store.get('openai', 'api_key'), await store.get(RESERVED_SERVICE, 'ref_approvals')]).toEqual(['mine', 'was here', null]);
    await store.use('bitwarden');
    expect(await store.remove('bitwarden')).toBe(1);
    expect([await store.get('openai', 'api_key'), await bitwarden.get('openai', 'api_key'), (await store.names()).newKeys]).toEqual([null, 'was here', '1password']);
    expect(await store.add('bitwarden')).toEqual({ found: 1, left: 1 });
  });

  it('a hyphenated service of 1Password is known under its own name', async () => {
    const items = new Joined();
    await items.set('cloudflare-ai', 'api_token', 'cf');
    const store = new VaultsStore(main, { main: 'keychain', configDir: dir, services: SERVICES, open: async () => items });
    await store.add('1password');
    expect([await store.get('cloudflare-ai', 'api_token'), await store.get('cloudflare', 'ai-api_token')]).toEqual(['cf', null]);
  });
});

describe('what a program running as the user can write decides nothing', () => {
  const planted: Array<[string, unknown]> = [
    ['a vault nobody added', { main: '1password', added: ['keychain'], new_keys: 'keychain' }],
    ['a map of keys', { main: '1password', added: ['keychain'], new_keys: 'keychain', keys: { 'openai/api_key': 'keychain' } }],
    ['another main vault', { main: 'keychain', added: ['1password'], new_keys: '1password' }],
    ['names that are none', { main: '1password', added: ['../../x', 7, '__proto__'], new_keys: 'constructor' }],
    ['not an object', null],
  ];
  it.each(planted)('a planted vaults.json, %s: keys are read from and stored in the main vault', async (_what, text) => {
    await main.set('openai', 'api_key', 'mine');
    await keychain.set('openai', 'api_key', 'planted');
    fs.writeFileSync(file(), JSON.stringify(text));
    const store = make();
    expect(await store.get('openai', 'api_key')).toBe('mine');
    await store.set('stripe', 'api_key', 's');
    expect([await main.get('stripe', 'api_key'), await keychain.exists('stripe', 'api_key')]).toEqual(['s', false]);
  });

  it('with the file gone, a key of an added vault is not found, and never another one in its place', async () => {
    const store = make();
    await store.add('keychain'); await store.use('keychain'); await store.set('stripe', 'api_key', 's');
    fs.rmSync(file());
    expect(await store.get('stripe', 'api_key')).toBe(null);
    await store.add('keychain');
    expect(await store.get('stripe', 'api_key')).toBe('s');
  });

  it.each(['{', '[]', '{"v":2}', '{"v":1,"added":["nowhere"],"new_keys":"keychain","keys":{}}', '{"v":1,"added":[],"new_keys":"keychain","keys":null}'])('a record that cannot be read stops, and is not guessed at: %s', async (raw) => {
    const store = make();
    await store.add('keychain');
    await main.set(RESERVED_SERVICE, VAULTS_KEY, raw);
    store.forget();
    await expect(store.get('openai', 'api_key')).rejects.toMatchObject({ code: 'vaults_unreadable' });
    await expect(store.set('openai', 'api_key', 'x')).rejects.toMatchObject({ code: 'vaults_unreadable' });
  });

  it('an item already under the name is not overwritten, and a second name for one item is not made', async () => {
    const store = make();
    await store.add('bitwarden'); await store.use('bitwarden');
    await bitwarden.set('github', 'token', 'not ours');
    await expect(store.set('github', 'token', 'x')).rejects.toMatchObject({ code: 'vault_item_taken' });
    expect(await bitwarden.get('github', 'token')).toBe('not ours');
    await store.set('openai', 'org-id', 'secret');
    for (const s of ['openai-org', 'OPENAI-org']) {
      await expect(store.set(s, 'id', 'x')).rejects.toMatchObject({ code: 'vault_item_taken' });
      expect(await store.get(s, 'id')).toBe(null);
    }
    expect(await store.get('openai', 'org-id')).toBe('secret');
  });
});

describe('a vault somebody else put into the file', () => {
  it('is not looked through when a session opens it, and an added one is', async () => {
    await bitwarden.set('stripe', 'secret_key', 'planted');
    const store = make();
    fs.writeFileSync(file(), JSON.stringify({ main: '1password', added: ['bitwarden'], new_keys: 'bitwarden' }));
    await store.lookAgain('bitwarden');
    expect([(await store.names()).added, await store.get('stripe', 'secret_key')]).toEqual([[], null]);
    bitwarden.broken = new VaultLockedError();
    await store.add('bitwarden');
    bitwarden.broken = null;
    await store.lookAgain('bitwarden');
    expect(await store.get('stripe', 'secret_key')).toBe('planted');
  });

  it('one that does not open is tried again only after a while, or when a person adds it', async () => {
    let tries = 0;
    await new VaultsStore(main, { main: '1password', configDir: dir, services: SERVICES, open: async () => keychain }).add('bitwarden');
    const store = new VaultsStore(main, { main: '1password', configDir: dir, services: SERVICES, open: async () => { tries++; throw new Error('not installed'); } });
    for (let i = 0; i < 5; i++) { store.sessionState(); await new Promise((r) => setImmediate(r)); }
    expect(tries).toBe(1);
    await expect(store.check('bitwarden')).rejects.toMatchObject({ code: 'vault_not_ready' });
    expect(tries).toBe(2);
  });
});

describe('when something fails half way', () => {
  it('a value whose place could not be recorded does not stay behind', async () => {
    const store = make();
    await store.add('keychain'); await store.use('keychain');
    main.refuseWrites = true;
    await expect(store.set('stripe', 'api_key', 's')).rejects.toThrow('read only');
    expect([await keychain.exists('stripe', 'api_key'), await store.get('stripe', 'api_key')]).toEqual([false, null]);
  });

  it('a locked vault says so for its own keys and holds up no others; it is looked through once it opens', async () => {
    const store = make();
    await main.set('openai', 'api_key', 'v');
    await bitwarden.set('stripe', 'api_key', 's');
    bitwarden.broken = new VaultLockedError();
    expect(await store.add('bitwarden')).toEqual({ found: 0, left: 0 });
    expect(await store.get('openai', 'api_key')).toBe('v');
    bitwarden.broken = null;
    expect(await store.add('bitwarden')).toEqual({ found: 1, left: 0 });
    await store.use('bitwarden');
    bitwarden.vaultState = () => 'locked';
    bitwarden.exists = async () => { throw new VaultLockedError(); };
    await expect(store.checkRoom('github', 'token')).rejects.toMatchObject({ code: 'vault_locked' });
    bitwarden.broken = new VaultLockedError();
    await expect(store.get('stripe', 'api_key')).rejects.toMatchObject({ code: 'vault_locked' });
    expect((await store.list()).some((c) => c.vault === 'bitwarden')).toBe(true);
  });

  it('many keys stored at once are all recorded', async () => {
    const store = make();
    await store.add('keychain'); await store.use('keychain');
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.set('stripe', `k${i}`, String(i))));
    expect((await make().list('stripe')).length).toBe(12);
  });

  it('the cache in front keeps the main vault\'s keys and leaves the others to their own', async () => {
    const store = new CachingStore(new LinkedStore(make(), '1password', () => new Map()), 900);
    await main.set('openai', 'api_key', 'v');
    await keychain.set('stripe', 'api_key', 's');
    await store.vaults!.add('keychain');
    main.reads = []; keychain.reads = [];
    for (let i = 0; i < 3; i++) { await store.get('openai', 'api_key'); await store.get('stripe', 'api_key'); }
    expect(main.reads.filter((r) => !r.startsWith(RESERVED_SERVICE))).toEqual(['openai/api_key']);
    expect(keychain.reads.length).toBe(3);
    keychain.broken = new VaultLockedError();
    await expect(store.get('stripe', 'api_key')).rejects.toMatchObject({ code: 'vault_locked' });
    expect(await store.get('openai', 'api_key')).toBe('v');
  });
});

describe('POST /_keys: a person adds a vault', () => {
  let proxy: CredentialProxy, socketPath: string, answer: PromptResult, asked: VaultRequest[], log: RequestInfo[], store: CredentialStore;
  beforeEach(async () => {
    socketPath = tmpSocketPath(); answer = { outcome: 'approved' }; asked = []; log = [];
    store = new CachingStore(make(), 900);
    const never = async (): Promise<never> => { throw new Error('not asked here'); };
    proxy = createCredentialProxy({
      socketPath, store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: [], projectTokens: new ProjectTokens(store),
      broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: '/nonexistent' }),
      credentialRequests: { declare() {}, prompter: { askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askProjectKey: never, askAgent: never, async askVault(r) { asked.push(r); return answer; } } },
      loopback: { port: 0, token: 'aqm_lb_' + 'several_vaults_0123456789abcdef', host: '127.0.0.1' }, onRequest: (i) => { log.push({ ...i }); },
    });
    await proxy.start();
  });
  afterEach(async () => { await proxy.stop(); cleanupSocket(socketPath); });
  const post = async (body: unknown): Promise<{ status: number; json: any }> => {
    const r = await udsFetch(socketPath, KEYS_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: JSON.parse(r.body) };
  };

  it('add, use and remove, each on the record; only the first two ask', async () => {
    await keychain.set('stripe', 'api_key', 's');
    expect((await post({ action: 'vault_add', vault: 'keychain' })).json).toEqual({ status: 'added', vault: 'keychain', found: 1, left: 0 });
    expect((await post({ action: 'vault_use', vault: 'keychain' })).json.status).toBe('used');
    expect((await post({ action: 'stored' })).json.stored).toEqual([{ service: 'stripe', key: 'api_key', linked: false, vault: 'keychain', shared: false }]);
    expect((await post({ action: 'vault_remove', vault: 'keychain' })).json).toEqual({ status: 'removed', vault: 'keychain', keys: 1 });
    expect(asked.map((a) => [a.action, a.vault])).toEqual([['add', 'Mac Keychain'], ['use', 'Mac Keychain']]);
    expect(log.map((l) => l.path)).toEqual(['add', 'use', 'remove'].map((a) => `${KEYS_PATH}/vault/${a}/keychain`));
    expect(JSON.stringify(log)).not.toContain('"s"');
  });

  const refused: Array<[string, PromptResult, string]> = [['no', { outcome: 'declined' }, 'declined'], ['no answer', { outcome: 'timeout' }, 'pending'], ['no window', { outcome: 'unavailable', reason: 'x' }, 'pending']];
  it.each(refused)('%s: nothing changes', async (_what, says, status) => {
    answer = says;
    expect((await post({ action: 'vault_add', vault: 'keychain' })).json.status).toBe(status);
    expect([shownVaults(dir, '1password'), await main.exists(RESERVED_SERVICE, VAULTS_KEY)]).toEqual([null, false]);
    answer = { outcome: 'approved' };
    await store.vaults!.add('keychain');
    answer = says;
    expect((await post({ action: 'vault_use', vault: 'keychain' })).json.status).toBe(status);
    expect((await store.vaults!.names()).newKeys).toBe('1password');
  });

  const wrong: Array<[string, Record<string, unknown>, number, string]> = [
    ['an unknown vault', { action: 'vault_add', vault: 'lastpass' }, 400, 'vault_invalid'],
    ['a name with text of its own', { action: 'vault_add', vault: 'keychain\nand everything' }, 400, 'vault_invalid'],
    ['a property of every object', { action: 'vault_add', vault: '__proto__' }, 400, 'vault_invalid'],
    ['one that does not open', { action: 'vault_add', vault: 'keeper' }, 409, 'vault_not_ready'],
    ['new keys to one that was not added', { action: 'vault_use', vault: 'keychain' }, 409, 'vault_not_added'],
    ['taking off one that was not added', { action: 'vault_remove', vault: 'keychain' }, 409, 'vault_not_added'],
    ['taking off the main one', { action: 'vault_remove', vault: '1password' }, 409, 'vault_is_main'],
  ];
  it.each(wrong)('nobody is asked about %s', async (_what, body, status, code) => {
    expect(await post(body)).toMatchObject({ status, json: { code } });
    expect(asked).toEqual([]);
  });

  it('after a no, asking again does not open the vault, whose tool may ask by itself', async () => {
    let opened = 0;
    const check = store.vaults!.check.bind(store.vaults!);
    store.vaults!.check = async (n) => { opened++; return check(n); };
    answer = { outcome: 'declined' };
    for (let n = 0; n < 5; n++) expect((await post({ action: 'vault_add', vault: 'keychain' })).json.status).toBe('declined');
    expect([opened, asked.length]).toEqual([1, 1]);
  });

  it('the token of an agent does not reach it', async () => {
    const r = await fetch(`http://${proxy.getLoopbackAddress()}${KEYS_PATH}`, { method: 'POST', headers: { Authorization: 'Bearer aqm_lb_' + 'several_vaults_0123456789abcdef' }, body: JSON.stringify({ action: 'vault_add', vault: 'keychain' }) });
    expect(r.status).toBe(404);
    expect(asked).toEqual([]);
  });

  it('the window says what a yes does', () => {
    expect(vaultMessage({ action: 'add', vault: 'Bitwarden' })).toMatch(/^Let aquaman use Bitwarden as well\?[\s\S]*used again[\s\S]*Cancel if you did not expect this/);
    expect(vaultMessage({ action: 'use', vault: 'Bitwarden' })).toMatch(/^Store new keys in Bitwarden\?[\s\S]*stay where they are/);
  });
});
