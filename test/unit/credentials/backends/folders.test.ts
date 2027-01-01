/** The places inside each vault: how its own tool lists and makes them, and that a store for one of them reads, writes and deletes there and nowhere else. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OnePasswordStore } from '../../../../packages/proxy/src/core/credentials/backends/onepassword.js';
import { BitwardenStore } from '../../../../packages/proxy/src/core/credentials/backends/bitwarden.js';
import { KeeperStore } from '../../../../packages/proxy/src/core/credentials/backends/keeper.js';
import { VaultStore } from '../../../../packages/proxy/src/core/credentials/backends/vault.js';
import { VaultsStore } from '../../../../packages/proxy/src/core/credentials/vaults.js';
import { parseLocator } from '../../../../packages/proxy/src/core/credentials/links.js';
import type { CredentialStore } from '../../../../packages/proxy/src/core/credentials/store.js';
import { startFakeVault } from '../../../helpers/fake-vault.js';

const HEAD = `#!/usr/bin/env python3
import os, sys, json, base64
state = os.path.dirname(os.path.abspath(__file__)) + "/state"; a = sys.argv[1:]
with open(state + ".runs", "a") as f: f.write(json.dumps(a) + "\\n")
db = json.load(open(state))
def save(): json.dump(db, open(state, "w"))
def out(v): print(json.dumps(v)); sys.exit(0)
def after(name): return a[a.index(name) + 1] if name in a else None
def fail(t): sys.stderr.write(t + "\\n"); sys.exit(1)
`;
const OP = `${HEAD}
if a[:2] == ["account", "get"]: out({})
if a[:2] == ["vault", "list"]: out([dict(id=k, name=v, content_version=1) for k, v in db["folders"].items()])
if a[:2] == ["vault", "create"]: db["folders"]["new1"] = a[2]; save(); out(dict(id="new1", name=a[2]))
v = after("--vault") or (a[2] if a[:2] == ["vault", "get"] else None)
v = next((k for k, n in db["folders"].items() if v in (k, n)), None)
if v is None: fail('[ERROR] "x" isn\\'t a vault in this account')
if a[:2] == ["vault", "get"]: out({})
items = db["items"].setdefault(v, {})
if a[:2] == ["item", "list"]: out([dict(title=t) for t in items])
if a[:2] in (["item", "create"], ["item", "edit"]):
    t = json.load(open(after("--template"))); title = t.get("title") or a[2]
    if a[1] == "edit" and title not in items: fail('[ERROR] "' + title + '" isn\\'t an item in the "x" vault')
    items[title] = [x["value"] for x in t["fields"] if x["id"] == "credential"][0]; save(); out({})
if a[2] not in items: fail('[ERROR] "' + a[2] + '" isn\\'t an item in the "x" vault')
if a[:2] == ["item", "get"]: out(dict(value=items[a[2]]))
if a[:2] == ["item", "delete"]: del items[a[2]]; save(); sys.exit(0)
fail("unsupported")
`;
const BW = `${HEAD}
if a == ["status"]: out(dict(status="unlocked", userId="u"))
if a == ["sync"]: sys.exit(0)
if a[:2] == ["list", "folders"]: out([dict(id=k, name=v) for k, v in db["folders"].items()] + [dict(id=None, name="No Folder")])
if a[:2] == ["list", "collections"]: out([dict(id=k, name=v) for k, v in db["collections"].items()] if after("--organizationid") == "org" else [])
body = lambda: json.loads(base64.b64decode(a[2] if len(a) > 2 and a[0] == "create" else sys.stdin.read()))
if a[:2] == ["create", "folder"]: db["folders"]["f9"] = body()["name"]; save(); out(dict(id="f9", name=db["folders"]["f9"]))
if a[:2] == ["list", "items"]:
    s, f, c = after("--search"), after("--folderid"), after("--collectionid")
    out([i for i in db["items"] if (s is None or s in i["name"]) and (f is None or i.get("folderId") == (None if f == "null" else f)) and (c is None or c in (i.get("collectionIds") or []))])
if a[:2] == ["create", "item"]: i = body(); db["n"] = db.get("n", 0) + 1; i["id"] = "i%d" % db["n"]; db["items"].append(i); save(); out(i)
one = next((i for i in db["items"] if i["id"] == a[2]), None)
if one is None: fail("Not found.")
if a[:2] == ["get", "item"]: out(one)
if a[:2] == ["edit", "item"]: one.update(json.loads(base64.b64decode(sys.stdin.read()))); save(); out(one)
if a[:2] == ["delete", "item"]: db["items"].remove(one); save(); sys.exit(0)
fail("unsupported")
`;

let dir: string, before: NodeJS.ProcessEnv;
const state = (): any => JSON.parse(fs.readFileSync(path.join(dir, 'state'), 'utf-8'));
const runs = (): string[][] => fs.readFileSync(path.join(dir, 'state.runs'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
const tool = (name: string, script: string, start: unknown): void => {
  fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'state'), JSON.stringify(start));
};
beforeEach(() => {
  before = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-folders-'));
  Object.assign(process.env, { PATH: `${dir}:${process.env['PATH']}`, BITWARDENCLI_APPDATA_DIR: dir, BW_SESSION: 'made-up-session' });
});
afterEach(() => { process.env = before; fs.rmSync(dir, { recursive: true, force: true }); });

/** A key is stored here, moved there and back, and is in one of the two at any time. */
async function roundTrip(home: CredentialStore, main: 'vault' | '1password' | 'bitwarden' | 'keeper', id: string): Promise<void> {
  const store = new VaultsStore(home, { main, configDir: dir, services: [], open: async () => { throw new Error('no other'); } });
  await store.set('openai', 'api_key', 'made-up');
  const there = home.folders!.open(id);
  await store.choose(`${main}:${id}`, 'there', []);
  for (const [to, here] of [[`${main}:${id}`, true], [main, false], [`${main}:${id}`, true]] as const) {
    expect(await store.moveTo('openai/api_key', to)).toEqual({ left: false });
    expect([await store.get('openai', 'api_key'), await there.exists('openai', 'api_key'), (await there.list()).length]).toEqual(['made-up', here, here ? 1 : 0]);
  }
  await store.set('openai', 'api_key', 'made-up-2');
  expect([await there.get('openai', 'api_key'), await store.delete('openai', 'api_key'), (await there.list()).length]).toEqual(['made-up-2', true, 0]);
}
const locator = (text: string) => { const r = parseLocator(text); if (!r.ok) throw new Error(r.error); return r.locator; };

describe('1Password: its vaults', () => {
  beforeEach(() => tool('op', OP, { folders: { h0: 'aquaman', w1: 'Work' }, items: {} }));

  it('are listed by op, and one is made by it', async () => {
    const { folders } = new OnePasswordStore({ vault: 'aquaman' });
    const all = await folders.list();
    expect([all, folders.home(all)?.id, folders.word]).toEqual([[{ id: 'h0', name: 'aquaman' }, { id: 'w1', name: 'Work' }], 'h0', 'vault']);
    expect(await folders.make!('Team')).toEqual({ id: 'new1', name: 'Team' });
  });

  it('a key moves between two of them', async () => {
    await roundTrip(new OnePasswordStore({ vault: 'aquaman' }), '1password', 'w1');
    expect(state().items['w1']).toEqual({});
    expect(JSON.stringify(runs())).not.toContain('made-up');
  }, 60_000);

  it('what aquaman stored is not read under a second name, in whichever vault it is', async () => {
    const store = new OnePasswordStore({ vault: 'aquaman' });
    await expect(store.readLinked(locator('op://Work/aquaman-openai-api_key/credential'))).rejects.toThrow(/aquaman itself wrote/);
  });
});

describe('Bitwarden: its folders', () => {
  beforeEach(() => tool('bw', BW, { folders: { f1: 'aquaman', f2: 'Work' }, collections: { c1: 'Shared', c2: 'Ops' }, items: [] }));

  it('are listed by bw without the one that is none, and one is made by it', async () => {
    const { folders } = new BitwardenStore({});
    const all = await folders!.list();
    expect([all, folders!.home(all)?.id]).toEqual([[{ id: 'f1', name: 'aquaman' }, { id: 'f2', name: 'Work' }], 'f1']);
    expect(await folders!.make!('Team')).toEqual({ id: 'f9', name: 'Team' });
  });

  it('a key moves between two of them, also in a process that has not looked up its own folder', async () => {
    await roundTrip(new BitwardenStore({}), 'bitwarden', 'f2');
    const store = new BitwardenStore({});
    await store.set('github', 'token', 'made-up');
    await roundTrip(new BitwardenStore({}), 'bitwarden', 'f2');
    expect(state().items.map((i: any) => [i.name, i.folderId]).sort()).toEqual([['aquaman::aquaman_internal::vaults', 'f1'], ['aquaman::github::token', 'f1']]);
  }, 60_000);

  it('a new process does not take the key of another folder for one in its own, and finds keys whose folder was deleted', async () => {
    await new BitwardenStore({}).folders!.open('f2').set('openai', 'api_key', 'made-up');
    const store = new BitwardenStore({});
    expect([await store.get('openai', 'api_key'), await store.list()]).toEqual([null, []]);
    const { items } = state();
    fs.writeFileSync(path.join(dir, 'state'), JSON.stringify({ folders: { f2: 'Work' }, collections: {}, items: [...items, { ...items[0], id: 'i0', name: 'aquaman::github::token', folderId: null }] }));
    expect(await new BitwardenStore({}).list()).toEqual([{ service: 'github', key: 'token' }]);
  });

  it('in an organization they are its collections, and making one is left to its administrator', async () => {
    const store = new BitwardenStore({ organizationId: 'org', collectionId: 'c1' });
    const all = await store.folders!.list();
    expect([store.folders!.word, all.map((c) => c.name), store.folders!.home(all)?.name, store.folders!.make]).toEqual(['collection', ['Shared', 'Ops'], 'Shared', undefined]);
    await roundTrip(new BitwardenStore({ organizationId: 'org', collectionId: 'c1' }), 'bitwarden', 'c2');
    fs.writeFileSync(path.join(dir, 'state'), JSON.stringify({ ...state(), items: [] }));
    await store.folders!.open('c2').set('openai', 'api_key', 'made-up');
    expect(state().items.map((i: any) => i.collectionIds)).toEqual([['c2']]);
    expect([await store.folders!.open('c2').get('openai', 'api_key'), await store.folders!.open('c1').get('openai', 'api_key')]).toEqual(['made-up', null]);
  }, 60_000);

  it('one session opens all of them, and when it ends it ends for all', async () => {
    const store = new BitwardenStore({});
    const there = store.folders!.open('f2') as BitwardenStore;
    store.forgetSession();
    expect([store.vaultState(), there.vaultState()]).toEqual(['locked', 'locked']);
  });
});

describe('Keeper: its folders', () => {
  const HOME = 'AAAAAAAAAAAAAAAAAAAAAA', WORK = '-BBBBBBBBBBBBBBBBBBBBB';
  beforeEach(() => {
    fs.copyFileSync(path.resolve(import.meta.dirname, '../../../helpers/fake-keeper.mjs'), path.join(dir, 'keeper'));
    fs.chmodSync(path.join(dir, 'keeper'), 0o755);
    process.env['KEEPER_FAKE_STATE'] = path.join(dir, 'state');
    fs.writeFileSync(path.join(dir, 'state'), JSON.stringify({ folders: { [HOME]: 'aquaman', [WORK]: 'Work' }, records: {} }));
  });

  it('are listed by keeper, and a key moves between two of them, one with a UID that looks like an option', async () => {
    const store = new KeeperStore({ folderUid: HOME });
    const all = await store.folders.list();
    expect([all, store.folders.home(all)?.name]).toEqual([[{ id: HOME, name: 'aquaman' }, { id: WORK, name: 'Work' }], 'aquaman']);
    await roundTrip(store, 'keeper', WORK);
    expect(() => store.folders.open('x; rm')).toThrow(/not the UID/);
  }, 60_000);
});

describe('HashiCorp Vault: its secrets engines', () => {
  it('only KV v2 ones are offered, a key moves between two, and no address leads elsewhere', async () => {
    const server = await startFakeVault();
    try {
      server.acceptWrites = true;
      server.answers['/v1/sys/internal/ui/mounts'] = { data: { secret: { 'secret/': { type: 'kv', options: { version: '2' } }, 'team/kv/': { type: 'kv', options: { version: '2' } }, 'old/': { type: 'kv', options: { version: '1' } }, 'pki/': { type: 'pki', options: null } } } };
      const store = new VaultStore({ address: server.address, token: 'made-up-token' });
      const all = await store.folders.list();
      expect([all.map((m) => m.id), store.folders.home(all)?.id]).toEqual([['secret', 'team/kv'], 'secret']);
      for (const id of ['../sys', 'a//b', 'a?b', '', 'a/..']) expect(() => store.folders.open(id)).toThrow(/not the path/);
      const there = store.folders.open('team/kv');
      await there.set('openai', 'api_key', 'made-up');
      expect([await there.get('openai', 'api_key'), await store.get('openai', 'api_key')]).toEqual(['made-up', null]);
      await expect(store.readLinked(locator('vault://team%2Fkv/aquaman/openai/api_key#credential'))).rejects.toThrow(/aquaman itself wrote/);
    } finally { await server.close(); }
  });
});
