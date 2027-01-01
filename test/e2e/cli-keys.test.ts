/**
 * `aquaman scan`, `move` and `keys` as a person runs them: the real commands
 * against a proxy of this test, whose person is scripted.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, type CredentialProxy } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { expectAppContract } from '../helpers/app-contract.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';

const CLI = path.resolve(__dirname, '../../packages/proxy/dist/cli/index.js');
const TOKEN = 'aqm_lb_' + 'cli_keys_test_0123456789abcdef';
const KEY = 'sk-' + 'proj-' + 'Zq7Lx2Vb9N'.repeat(6);
const NEW_KEY = 'sk-' + 'proj-' + 'Wm4Tc8Rd1K'.repeat(6);
const ENV = `# keep me\nPORT=3000\nOPENAI_API_KEY="${KEY}"\nDATABASE_URL=postgres://shop:hQ82kfLw0zXv@db.example.net/shop\n`;

describe('aquaman scan, move and keys', () => {
  let home: string;
  let env: string;
  let proxy: CredentialProxy | null;
  let store: MemoryStore;
  let answer: Record<string, unknown>;

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-ck-')));
    fs.mkdirSync(path.join(home, 'shop'));
    env = path.join(home, 'shop/.env');
    fs.writeFileSync(env, ENV, { mode: 0o600 });
    fs.writeFileSync(path.join(home, 'shop/package.json'), '{"name":"shop","dependencies":{"openai":"6"}}');
    fs.writeFileSync(path.join(home, 'shop/a.js'), "import OpenAI from 'openai';\nnew OpenAI();\n");
    store = new MemoryStore();
    answer = { outcome: 'approved' };
    const never = async (): Promise<never> => { throw new Error('not asked here'); };
    proxy = createCredentialProxy({
      role: 'daemon', socketPath: path.join(home, 'proxy.sock'), store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: [],
      projectTokens: new ProjectTokens(store), broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: '/nonexistent' }),
      credentialRequests: { declare() {}, prompter: { askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askProjectKey: async () => answer as never } },
      loopback: { port: 0, token: TOKEN, host: '127.0.0.1' }, onRequest: () => {},
    });
    await proxy.start();
    fs.writeFileSync(path.join(home, 'config.yaml'), 'credentials:\n  backend: encrypted-file\n', { mode: 0o600 });
  });
  afterEach(async () => { await proxy?.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  const run = (...args: string[]): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: path.join(home, 'shop'), env: { PATH: '/usr/bin:/bin', HOME: home, AQUAMAN_CONFIG_DIR: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => { expect(out).not.toContain(KEY); expect(out).not.toMatch(/aqm_pt_[0-9a-f]{8}/); resolve({ code, out }); });
  });

  it('scan finds the key, says why the password stays, and shows neither', async () => {
    const r = await run('scan', '.');
    expect([r.code, r.out]).toEqual([0, expect.stringMatching(/Ready to move[\s\S]*OPENAI_API_KEY[\s\S]*Stays where it is[\s\S]*DATABASE_URL/)]);
    expect(r.out).not.toContain('hQ82kfLw0zXv');
    expect(JSON.parse((await run('scan', '.', '--json')).out)).toMatchObject({ v: 1, projects: 1, chats: 0 });
    expect((await run('scan', 'nowhere')).code).toBe(1);
    expect(fs.readFileSync(env, 'utf-8')).toBe(ENV);
  }, 60_000);

  it('move, list, replace, restore: the file is as it was at the end, with the new key', async () => {
    expect((await run('move')).code).toBe(0);
    const text = fs.readFileSync(env, 'utf-8');
    expect(text).toMatch(/^# keep me\nPORT=3000\nOPENAI_API_KEY="?aqm_pt_[0-9a-f]{48}"?\n[\s\S]*OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:\d+\/openai\/v1\n/);
    const listed = JSON.parse((await run('keys', '--json')).out);
    expect(listed).toMatchObject({ v: 1, daemon: { running: true }, keys: [{ project: 'shop', service: 'openai', name: 'OPENAI_API_KEY', state: 'ok', uses_today: 0 }], agents: [] });
    const id = listed.keys[0].id as string;
    answer = { outcome: 'entered', value: NEW_KEY };
    expect((await run('keys', 'replace', id)).code).toBe(0);
    answer = { outcome: 'approved' };
    expect((await run('keys', 'restore', id)).code).toBe(0);
    expect(fs.readFileSync(env, 'utf-8')).toBe(ENV.replace(KEY, NEW_KEY));
  }, 60_000);

  it('prints what the Mac app reads', async () => {
    fs.mkdirSync(path.join(home, '.hermes'));
    fs.writeFileSync(path.join(home, '.hermes/.env'), `ANTHROPIC_API_KEY=${'sk-' + 'ant-api03-' + 'Hy6Pn3Ks8T'.repeat(9)}-Zq7Lx2AA\n`, { mode: 0o600 });
    const json = async (...args: string[]): Promise<any> => JSON.parse((await run(...args, '--json')).out);
    expectAppContract('scan', await json('scan'), home);
    expectAppContract('move', await json('move'), home);
    const keys = await json('keys');
    expectAppContract('keys', keys, home);
    expectAppContract('restore', await json('keys', 'restore', keys.keys[0].id), home);
  }, 60_000);

  it('the preview is what a move then does, and changes nothing', async () => {
    const r = JSON.parse((await run('move', '--preview', '--json')).out);
    expect(r).toMatchObject({ status: 'preview', results: [{ file: env, name: 'OPENAI_API_KEY', before: [`OPENAI_API_KEY=…${KEY.slice(-4)}`] }] });
    expect(fs.readFileSync(env, 'utf-8')).toBe(ENV);
    expect((await run('move', '--preview')).out).toMatch(/- OPENAI_API_KEY=…\S{4}\n {2}\+ OPENAI_API_KEY=aqm_pt_…\n {2}\+ OPENAI_BASE_URL=/);
    await run('move');
    // Port and token aside, since this proxy has a port of its own.
    const plain = (l: string): string => l.replace(/aqm_pt_[0-9a-f]{48}|aqm_pt_…/, 'T').replace(/127\.0\.0\.1:\d+/, 'P').replace(/"/g, '');
    const now = fs.readFileSync(env, 'utf-8').split('\n').map(plain);
    const was = ENV.split('\n').map(plain);
    expect(now.filter((l) => !was.includes(l))).toEqual(r.results[0].after.map(plain));
    expect(was.filter((l) => !now.includes(l))).toHaveLength(1);
  }, 60_000);

  it('access that was ended can be put back into the file, or taken off the list', async () => {
    await run('move', '.');
    const list = async (): Promise<any[]> => JSON.parse((await run('keys', '--json')).out).keys;
    const [{ id }] = await list();
    expect((await run('keys', 'revoke', id)).out).toContain(`aquaman keys restore ${id}`);
    expect(await list()).toMatchObject([{ id, state: 'ended' }]);
    expect((await run('keys')).out).toContain('Its access was ended');
    expect((await run('keys', 'restore', id)).code).toBe(0);
    expect(fs.readFileSync(env, 'utf-8')).toBe(ENV);
    await run('move');
    const [again] = await list();
    for (const code of [0, 0, 1]) expect((await run('keys', 'revoke', again.id)).code).toBe(code);
    expect(await list()).toEqual([]);
  }, 60_000);

  it('a file or a folder can be named, and one that cannot be moved is not passed over in silence', async () => {
    expect((await run('scan', '.env')).out).toContain('OPENAI_API_KEY');
    expect((await run('scan', 'package.json')).code).toBe(1);
    const r = await run('move', '.', 'typo/.env', '--json');
    expect([r.code, JSON.parse(r.out)]).toMatchObject([1, { status: 'partly', results: [{ status: 'moved' }, { status: 'failed', error: expect.stringContaining('typo') }] }]);
  }, 60_000);

  const ends: Array<[string, () => Promise<void> | void, number]> = [
    ['a person says no', () => { answer = { outcome: 'declined' }; }, 2],
    ['nobody answers', () => { answer = { outcome: 'timeout' }; }, 3],
    ['aquaman is not running', async () => { await proxy!.stop(); proxy = null; }, 4],
    ['there is no key to move', () => { fs.writeFileSync(env, 'PORT=1\n'); }, 1],
  ];
  it.each(ends)('move changes nothing and says so by its exit code: %s', async (_what, make, code) => {
    await make();
    const before = fs.readFileSync(env, 'utf-8');
    expect((await run('move', '.env')).code).toBe(code);
    expect(fs.readFileSync(env, 'utf-8')).toBe(before);
  }, 60_000);
});
