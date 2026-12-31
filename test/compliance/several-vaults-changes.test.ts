/**
 * Conformance: no change to the vaults loses a key, gives a name another
 * key's value, or says it was done when it was not; also with a second
 * process changing them at the same moment, and after a vault was taken off.
 *
 * NIST SP 800-53 AC-3, AU-2, SC-28.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, ServiceRegistry, type PromptResult, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore, createCredentialStore, type CredentialStore } from 'aquaman-core';
import { VaultsStore } from '../../packages/proxy/src/core/credentials/vaults.js';
import { withLockFile } from '../../packages/proxy/src/core/credentials/lock-file.js';
import { VaultLockedError } from '../../packages/proxy/src/core/credentials/vault-lock.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { RESERVED_SERVICE } from '../../packages/proxy/src/core/credentials/reserved.js';
import { moveKey, planTogether } from '../../packages/proxy/src/move/keys.js';
import { KEYS_PATH } from '../../packages/proxy/src/caller.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Takes a moment for everything, as a vault's tool does. */
class Slow extends MemoryStore {
  ms = 3; broken: Error | null = null; refuse: string | null = null; vaultState?: () => 'locked' | 'unlocked';
  private async turn(): Promise<void> { await wait(this.ms); if (this.broken) throw this.broken; }
  override async get(s: string, k: string) { await this.turn(); return super.get(s, k); }
  override async set(s: string, k: string, v: string) { await this.turn(); if (this.refuse === s) throw new Error('the vault is read only'); return super.set(s, k, v); }
  override async exists(s: string, k: string) { await this.turn(); return super.exists(s, k); }
  override async delete(s: string, k: string) { await this.turn(); return super.delete(s, k); }
  override async list(s?: string) { await this.turn(); return super.list(s); }
}
/** One title for service and key, split at the first hyphen, as 1Password's store does. */
class Joined extends Slow {
  itemIdentity(s: string, k: string): string { return `aquaman-${s}-${k}`; }
  override async get(s: string, k: string) { return super.get('', `${s}-${k}`); }
  override async set(s: string, k: string, v: string) { return super.set('', `${s}-${k}`, v); }
  override async exists(s: string, k: string) { return super.exists('', `${s}-${k}`); }
  override async delete(s: string, k: string) { return super.delete('', `${s}-${k}`); }
  override async list() { return (await super.list()).map(({ key }) => ({ service: key.split('-')[0]!, key: key.split('-').slice(1).join('-') })); }
}

let dir: string, main: Slow, added: Slow, joined: Joined;
/** A store of its own per call, as another process has. */
const make = (): VaultsStore => new VaultsStore(main, {
  main: 'encrypted-file', configDir: dir, services: ServiceRegistry.getBuiltinServiceNames(), open: async (n) => (n === '1password' ? joined : added),
});
const both = async (...p: Array<Promise<unknown>>): Promise<string[]> => (await Promise.allSettled(p)).map((r) => (r.status === 'fulfilled' ? 'done' : (r.reason.code ?? r.reason.message)));

beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-vc-'))); main = new Slow(); added = new Slow(); joined = new Joined(); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('two at the same moment', () => {
  it.each(['two processes', 'one process'])('one name stored twice by %s: one is refused, and the other one\'s value stays', async (who) => {
    for (const later of [0, 4, 9, 14, 20, 28]) {
      const name = `k${later}`;
      const a = make(), b = who === 'one process' ? a : make();
      await a.add('keychain'); await a.use('keychain'); await b.names();
      const first = a.set('stripe', name, 'A');
      await wait(later);
      const [one, two] = await both(first, b.set('stripe', name, 'B'));
      const value = await make().get('stripe', name);
      // The second one either lost, or came after the first was done and changed the value.
      if (two === 'done' && one === 'done') expect(value).toBe('B');
      else expect([[one, two].sort(), value]).toEqual([['done', 'vaults_changed'], one === 'done' ? 'A' : 'B']);
      expect(await added.get('stripe', name)).toBe(value);
    }
  });

  it('two names stored by two processes are both known afterwards', async () => {
    const a = make(), b = make();
    await a.add('keychain'); await a.use('keychain');
    expect(await both(a.set('stripe', 'one', '1'), b.set('github', 'two', '2'))).toEqual(['done', 'done']);
    expect([await make().get('stripe', 'one'), await make().get('github', 'two')]).toEqual(['1', '2']);
  });

  it('two names for one item: one of them is refused', async () => {
    const store = make();
    await store.add('1password'); await store.use('1password');
    expect((await both(store.set('openai', 'org-id', 'A'), store.set('openai-org', 'id', 'B'))).sort()).toEqual(['done', 'vault_item_taken']);
    expect([await store.get('openai', 'org-id'), await store.get('openai-org', 'id')].filter((v) => v !== null)).toHaveLength(1);
  });

  it('a key is stored while an unlock looks through the vault: it stays, and is known once', async () => {
    const store = make();
    await store.add('bitwarden'); await store.use('bitwarden');
    expect(await both(store.set('stripe', 'secret_key', 'A'), store.lookAgain('bitwarden'))).toEqual(['done', 'done']);
    expect([await store.get('stripe', 'secret_key'), (await store.list('stripe')).length]).toEqual(['A', 1]);
  });
});

describe('the lock', () => {
  const busy = (): Error => new Error('busy');
  it('of a process that is gone is taken over by one of those that wait', async () => {
    const file = path.join(dir, 'x.lock');
    fs.writeFileSync(file, '999999999 abc');
    let inside = 0, most = 0;
    await Promise.all(Array.from({ length: 8 }, () => withLockFile(file, busy, async () => { most = Math.max(most, ++inside); await wait(3); inside--; })));
    expect([most, fs.readdirSync(dir)]).toEqual([1, []]);
  });
  it('is given back when the work fails', async () => {
    const file = path.join(dir, 'x.lock');
    await expect(withLockFile(file, busy, async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('a vault that was taken off and added again', () => {
  it('a service whose own name has a hyphen has its key back under it', async () => {
    const store = make();
    await store.add('1password'); await store.use('1password');
    await store.set('my-service', 'api_key', 'v');
    await store.remove('1password');
    expect(await store.get('my-service', 'api_key')).toBe(null);
    joined.broken = new VaultLockedError();
    await store.add('1password');
    joined.broken = null;
    expect(await store.add('1password')).toEqual({ found: 1, left: 0 });
    expect(await store.get('my-service', 'api_key')).toBe('v');
  });

  it('the token of its project never opens the key of another project, and never puts that one into its file', async () => {
    const key = (c: string): string => 'sk-' + 'proj-' + Array.from({ length: 60 }, (_, i) => (i % 2 ? c : 'abcdefghijklmnopqrstuvwxyz0123456789'[i % 36])).join('');
    const file = (d: string, value: string): string => {
      const f = path.join(dir, d, 'web', '.env');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(f), 'package.json'), '{}');
      fs.writeFileSync(f, `OPENAI_API_KEY=${value}\n`, { mode: 0o600 });
      return f;
    };
    const store = make(), tokens = new ProjectTokens(store), origin = 'http://127.0.0.1:8585';
    const move = async (f: string) => moveKey({ store, tokens, credentialKey: () => 'api_key' }, (await planTogether(f, 'OPENAI_API_KEY', origin))[0]!, origin);
    await store.add('keychain'); await store.use('keychain');
    const first = await move(file('one', key('K')));
    await store.remove('keychain');
    const second = await move(file('two', key('Z')));
    expect(second.key).not.toBe(first.key);
    expect(await store.get(first.service, first.key)).toBe(null);
    await store.add('keychain');
    expect([await store.get(first.service, first.key) === key('K'), await store.get(second.service, second.key) === key('Z')]).toEqual([true, true]);
  });

  it('a value stored in the main vault while the file beside the record was another one\'s is not hidden by the old one', async () => {
    const store = make();
    await store.add('keychain'); await store.use('keychain'); await store.set('stripe', 'secret_key', 'old');
    fs.writeFileSync(path.join(dir, 'vaults.json'), JSON.stringify({ main: '1password', added: [], new_keys: '1password' }));
    const back = make();
    await back.set('stripe', 'secret_key', 'new');
    await back.add('bitwarden');
    expect(await back.get('stripe', 'secret_key')).toBe('new');
  });
});

describe('through the daemon', () => {
  let log: RequestInfo[], asked: string[];
  const serve = async (store: CredentialStore, fn: (post: (at: string, body: unknown) => Promise<{ status: number; json: any }>) => Promise<void>, says: PromptResult = { outcome: 'approved' }): Promise<void> => {
    const socketPath = tmpSocketPath(); log = []; asked = [];
    const person = (what: string) => async () => { asked.push(what); return says; };
    const proxy = createCredentialProxy({
      socketPath, store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: [], projectTokens: new ProjectTokens(store),
      broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: '/nonexistent' }), onRequest: (i) => { log.push({ ...i }); },
      credentialRequests: { declare() {}, prompter: { askValue: person('value'), askApproval: person('approval'), askVault: person('vault') } as any },
    });
    await proxy.start();
    try {
      await fn(async (at, body) => { const r = await udsFetch(socketPath, at, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, json: JSON.parse(r.body) }; });
    } finally { await proxy.stop(); cleanupSocket(socketPath); }
  };

  it('a key in the main vault can be asked for while the vault for new keys is locked; a new one cannot, and nobody is asked for it', async () => {
    const store = make();
    await main.set('stripe', 'secret_key', 'v');
    await store.add('bitwarden'); await store.use('bitwarden');
    added.vaultState = () => 'locked'; added.broken = new VaultLockedError();
    await serve(store, async (post) => {
      expect(await post('/broker/request', { service: 'stripe', key: 'secret_key' })).toMatchObject({ status: 200, json: { status: 'approved' } });
      expect(await post('/broker/request', { service: 'github', key: 'token' })).toMatchObject({ status: 503, json: { code: 'vault_locked' } });
      expect(asked).toEqual(['approval']);
      expect((await post(KEYS_PATH, { action: 'list' })).json.locked).toEqual([]);
      await wait(20);
      expect((await post(KEYS_PATH, { action: 'list' })).json.locked).toEqual(['bitwarden']);
    });
  });

  it('a name that is taken in the vault for new keys is said before a person types the value', async () => {
    const store = make();
    await store.add('keychain'); await store.use('keychain'); await added.set('stripe', 'secret_key', 'left');
    await serve(store, async (post) => {
      expect(await post('/broker/request', { service: 'stripe', key: 'secret_key' })).toMatchObject({ status: 409, json: { code: 'vault_item_taken', fix: expect.any(String) } });
      expect(asked).toEqual([]);
    });
  });

  it('a vault that was locked when it was added is looked through when it is added once more, and nobody is asked twice', async () => {
    const store = make();
    await added.set('stripe', 'secret_key', 'v');
    added.broken = new VaultLockedError();
    await store.add('bitwarden');
    added.broken = null;
    await serve(make(), async (post) => {
      expect((await post(KEYS_PATH, { action: 'vault_add', vault: 'bitwarden' })).json).toMatchObject({ status: 'added', found: 1 });
      expect(asked).toEqual([]);
    });
  });

  it.each(['vault_add', 'vault_use'])('%s that fails after the yes is in the log as failed', async (action) => {
    const store = make();
    if (action === 'vault_use') await store.add('keychain');
    await serve(store, async (post) => {
      main.refuse = RESERVED_SERVICE;
      expect((await post(KEYS_PATH, { action, vault: 'keychain' })).json.status).toBe('failed');
      expect(log.map((l) => l.error)).toEqual([undefined, expect.stringMatching(/^failed: /)]);
    });
  });
});

describe('the settings name another server than the one a person agreed to', () => {
  let where: string;
  const at = (): VaultsStore => new VaultsStore(main, { main: 'encrypted-file', configDir: dir, services: [], where: () => where, open: async () => added });

  it('nothing is read from it or stored in it, until a person agrees to the new one', async () => {
    where = 'https://a.example';
    const store = at();
    await store.add('vault'); await store.use('vault');
    await store.set('stripe', 'k', '1');
    expect([await store.moved('vault'), store.called('vault')]).toEqual([false, 'HashiCorp Vault (https://a.example)']);
    where = 'https://b.example';
    for (const again of [store, at()]) {
      expect(await again.moved('vault')).toBe(true);
      for (const attempt of [() => again.get('stripe', 'k'), () => again.set('stripe', 'k', '2'), () => again.set('stripe', 'new', '3'), () => again.delete('stripe', 'k')]) await expect(attempt()).rejects.toMatchObject({ code: 'vault_changed', fix: expect.stringContaining('aquaman vault add vault') });
    }
    expect(await added.list()).toEqual([{ service: 'stripe', key: 'k' }]);
    // A session that opens does not agree in the person's place.
    await store.lookAgain('vault');
    expect(await store.moved('vault')).toBe(true);
    await store.add('vault');
    expect([await store.moved('vault'), await store.get('stripe', 'k')]).toEqual([false, '1']);
  });
});

describe('opening an added vault', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env['PATH'] = saved['PATH']; if (saved['AQUAMAN_CONFIG_DIR'] === undefined) delete process.env['AQUAMAN_CONFIG_DIR']; else process.env['AQUAMAN_CONFIG_DIR'] = saved['AQUAMAN_CONFIG_DIR']; });

  it.each([
    ['1password', 'op', 'if [ "$1" = account ]; then /bin/sleep 1; exit 0; fi\necho "[]"'],
    ['bitwarden', 'bw', 'if [ "$1" = status ]; then /bin/sleep 1; echo \'{"status":"locked","userId":"u"}\'; exit 0; fi\nexit 1'],
  ] as const)('%s, whose tool takes its time, holds up nothing else', async (vault, tool, script) => {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env['PATH'] = `${bin}:/usr/bin:/bin`; process.env['AQUAMAN_CONFIG_DIR'] = dir;
    const store = await createCredentialStore({ backend: 'encrypted-file', encryptionPassword: 'a-test-password-of-some-length', serving: true, links: false });
    let last = Date.now(), gap = 0;
    const clock = setInterval(() => { gap = Math.max(gap, Date.now() - last); last = Date.now(); }, 10);
    await store.vaults!.check(vault);
    clearInterval(clock);
    expect(gap).toBeLessThan(700);
  }, 30_000);
});
