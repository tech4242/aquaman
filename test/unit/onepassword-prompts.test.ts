/**
 * How the 1Password store keeps the prompts `op` raises to a minimum, and
 * what it answers when one was not approved. `op` ties a Touch ID approval
 * to the terminal of the session it runs in (1Password: "an ID that's based
 * on the current tty, plus the start time"), so an `op` in a session of its
 * own asks again on every run. A stand-in `op` reports whether it shares the
 * session of the process that started it, logs its runs, and dismisses its
 * prompt when told to.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OnePasswordStore } from '../../packages/proxy/src/core/credentials/backends/onepassword.js';
import { isVaultToolError, VAULT_PROMPT_DISMISSED_CODE } from '../../packages/proxy/src/core/credentials/vault-cli.js';

const OP_FAKE = `#!/usr/bin/env python3
import os, sys, json
d = os.environ["OP_FAKE_DIR"]
a = sys.argv[1:]
with open(d + "/runs", "a") as f: f.write(" ".join(a[:2]) + "\\n")
if os.path.exists(d + "/dismiss"):
    sys.stderr.write("[ERROR] 2026/12/18 15:19:26 authorization prompt dismissed, please try again\\n"); sys.exit(1)
items = d + "/items.json"
db = json.load(open(items)) if os.path.exists(items) else {}
if a[:2] == ["account", "get"] or a[:2] == ["vault", "get"]:
    print("{}"); sys.exit(0)
if a[:2] == ["item", "get"]:
    if a[2] == "aquaman-session-check":
        print(json.dumps({"value": "same" if os.getsid(0) == os.getsid(os.getppid()) else "own"})); sys.exit(0)
    if a[2] in db:
        print(json.dumps({"value": db[a[2]]})); sys.exit(0)
    sys.stderr.write('[ERROR] "' + a[2] + '" isn\\'t an item in the "aquaman" vault\\n'); sys.exit(1)
if a[:2] in (["item", "create"], ["item", "edit"]):
    t = json.load(open(a[a.index("--template") + 1]))
    title = t.get("title") or a[2]
    if a[1] == "edit" and title not in db:
        sys.stderr.write('[ERROR] "' + title + '" isn\\'t an item in the "aquaman" vault\\n'); sys.exit(1)
    db[title] = [x["value"] for x in t["fields"] if x["id"] == "credential"][0]
    json.dump(db, open(items, "w")); print("{}"); sys.exit(0)
if a[:2] == ["item", "delete"]:
    db.pop(a[2], None); json.dump(db, open(items, "w")); sys.exit(0)
sys.exit(1)
`;

describe('1Password: prompts', () => {
  let dir: string;
  let oldPath: string | undefined;
  const runs = (): string[] => (fs.existsSync(path.join(dir, 'runs')) ? fs.readFileSync(path.join(dir, 'runs'), 'utf-8').trim().split('\n') : []);
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-op-prompts-'));
    fs.writeFileSync(path.join(dir, 'op'), OP_FAKE, { mode: 0o755 });
    oldPath = process.env['PATH'];
    process.env['PATH'] = `${dir}:${oldPath}`;
    process.env['OP_FAKE_DIR'] = dir;
  });
  afterAll(() => {
    process.env['PATH'] = oldPath;
    delete process.env['OP_FAKE_DIR'];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    for (const f of ['runs', 'dismiss', 'items.json']) fs.rmSync(path.join(dir, f), { force: true });
  });

  it('runs op in the session of the process that asked, so one approval covers the runs after it', async () => {
    const store = new OnePasswordStore({ vault: 'aquaman' });
    expect(await store.get('session', 'check')).toBe('same');
    expect(await store.get('session', 'check')).toBe('same');
  });

  it('asks op about the vault once, and edits an item it has seen without reading it again', async () => {
    const store = new OnePasswordStore({ vault: 'aquaman' });
    fs.rmSync(path.join(dir, 'runs'), { force: true });
    await store.set('svc', 'key', 'one');
    await store.set('svc', 'key', 'two');
    await store.set('svc', 'other', 'three');
    expect(runs()).toEqual(['vault get', 'item get', 'item create', 'item edit', 'item get', 'item create']);
    expect(await store.get('svc', 'key')).toBe('two');
  });

  it('creates an item it saw before that was removed meanwhile', async () => {
    const store = new OnePasswordStore({ vault: 'aquaman' });
    await store.set('svc', 'key', 'one');
    fs.writeFileSync(path.join(dir, 'items.json'), '{}');
    await store.set('svc', 'key', 'again');
    expect(await store.get('svc', 'key')).toBe('again');
  });

  it('a dismissed prompt is its own error with a code and a fix, never "not found"', async () => {
    const store = new OnePasswordStore({ vault: 'aquaman' });
    fs.writeFileSync(path.join(dir, 'dismiss'), '');
    for (const call of [() => store.get('svc', 'key'), () => store.set('svc', 'key', 'v'), () => store.list(), () => store.readLinked({ path: ['Private', 'Item'], field: 'password' } as never)]) {
      const err = await call().then(() => null, (e: unknown) => e);
      expect(isVaultToolError(err)).toBe(true);
      expect((err as { code: string }).code).toBe(VAULT_PROMPT_DISMISSED_CODE);
      expect((err as { fix: string }).fix).toMatch(/do not repeat it/);
    }
  });

  it('a prompt dismissed when the store is made says so, not "not signed in"', () => {
    fs.writeFileSync(path.join(dir, 'dismiss'), '');
    expect(() => new OnePasswordStore({ vault: 'aquaman' })).toThrow(/prompt was dismissed/);
  });
});
