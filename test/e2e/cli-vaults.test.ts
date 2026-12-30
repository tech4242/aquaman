/** `aquaman vault` with several vaults: the real command against a proxy of this test, whose person is scripted. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, type CredentialProxy } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { expectAppContract } from '../helpers/app-contract.js';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { VaultsStore } from '../../packages/proxy/src/core/credentials/vaults.js';

const CLI = path.resolve(__dirname, '../../packages/proxy/dist/cli/index.js');

describe('aquaman vault add, use and remove', () => {
  let home: string, proxy: CredentialProxy, main: MemoryStore, other: MemoryStore, answer: { outcome: string };
  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-cv-')));
    main = new MemoryStore(); other = new MemoryStore(); answer = { outcome: 'approved' };
    await main.set('anthropic', 'api_key', 'made-up-one');
    await other.set('github', 'token', 'made-up-two');
    const store = new VaultsStore(main, { main: 'encrypted-file', configDir: home, services: [], open: async (n) => { if (n !== 'bitwarden') throw new Error('its tool is not installed'); return other; } });
    const never = async (): Promise<never> => { throw new Error('not asked here'); };
    proxy = createCredentialProxy({
      role: 'daemon', socketPath: path.join(home, 'proxy.sock'), store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: [], projectTokens: new ProjectTokens(store),
      broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: '/nonexistent' }), onRequest: () => {},
      credentialRequests: { declare() {}, prompter: { askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askProjectKey: never, askAgent: never, askVault: async () => answer as never } },
    });
    await proxy.start();
    fs.writeFileSync(path.join(home, 'config.yaml'), 'credentials:\n  backend: encrypted-file\n', { mode: 0o600 });
  });
  afterEach(async () => { if (proxy.isRunning()) await proxy.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  const run = (...args: string[]): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'vault', ...args], { env: { PATH: '/usr/bin:/bin', HOME: home, AQUAMAN_CONFIG_DIR: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => { expect(out).not.toContain('made-up'); resolve({ code, out }); });
  });
  const json = async (...args: string[]): Promise<any> => JSON.parse((await run(...args, '--json')).out);
  const names = async (what: string): Promise<string[]> => (await json()).vaults.filter((v: any) => v[what]).map((v: any) => v.name);

  it('a vault is added with what aquaman had there, takes new keys, and is taken off again', async () => {
    expect([await names('main'), await names('added'), await names('new_keys')]).toEqual([['encrypted-file'], [], ['encrypted-file']]);
    const added = await json('add', 'bitwarden');
    expect(added).toEqual({ v: 1, status: 'added', vault: 'bitwarden', found: 1, left: 0 });
    expectAppContract('vault-add', added, home);
    expect((await run('use', 'bitwarden')).out).toContain('New keys go to Bitwarden now');
    const now = await json();
    expect(now.held.map((h: any) => [h.service, h.vault])).toEqual([['anthropic', 'encrypted-file'], ['github', 'bitwarden']]);
    expectAppContract('vault', now, home);
    expect(await names('new_keys')).toEqual(['bitwarden']);
    expect((await run()).out).toMatch(/Encrypted file\n {2}anthropic\/api_key[\s\S]*Bitwarden .*new keys go here\n {2}github\/token/);
    expect(await run('remove', 'bitwarden')).toMatchObject({ code: 0, out: expect.stringContaining('1 key stays in it') });
    expect([await names('added'), await other.get('github', 'token')]).toEqual([[], 'made-up-two']);
  }, 60_000);

  const ends: Array<[string, () => Promise<void> | void, string[], number, string]> = [
    ['a person says no', () => { answer = { outcome: 'declined' }; }, ['add', 'bitwarden'], 2, 'declined'],
    ['nobody answers', () => { answer = { outcome: 'timeout' }; }, ['add', 'bitwarden'], 3, 'pending'],
    ['its tool is missing', () => {}, ['add', 'keeper'], 1, 'failed'],
    ['no vault has that name', () => {}, ['add', 'lastpass'], 1, 'failed'],
    ['it is the main one', () => {}, ['remove', 'encrypted-file'], 1, 'failed'],
    ['aquaman is not running', () => proxy.stop(), ['add', 'bitwarden'], 4, 'failed'],
  ];
  it.each(ends)('nothing changes and the exit code says so: %s', async (_what, make, args, code, status) => {
    await make();
    const r = await run(...args, '--json');
    expect([r.code, JSON.parse(r.out).status]).toEqual([code, status]);
    expect((await run(...args)).code).toBe(code);
    expect(fs.existsSync(path.join(home, 'vaults.json'))).toBe(false);
  }, 60_000);

  it('an added vault that is locked is named as locked in the list', async () => {
    await json('add', 'bitwarden');
    (other as { vaultState?: () => string }).vaultState = () => 'locked';
    const listed = async (): Promise<any[]> => JSON.parse((await new Promise<string>((done) => {
      const child = spawn(process.execPath, [CLI, 'keys', '--json'], { env: { PATH: '/usr/bin:/bin', HOME: home, AQUAMAN_CONFIG_DIR: home }, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = ''; child.stdout.on('data', (d) => { out += d; }); child.on('close', () => done(out));
    }))).vaults;
    await listed();
    expect((await listed()).filter((v) => v.locked).map((v) => v.name)).toEqual(['bitwarden']);
  }, 60_000);

  it('a vault that needs something first says what', async () => {
    expect((await json('add', 'keeper')).fix).toMatch(/Keeper's command line tool/);
  }, 60_000);
});
