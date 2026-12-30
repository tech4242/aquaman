/**
 * `aquaman move hermes`, the real command against a proxy of this test: the
 * person is scripted, Hermes is the stand-in, and the end state is the one
 * Hermes's own project asks for. Its settings are changed by `hermes config
 * set` alone, and no real key is left in them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, type CredentialProxy } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { fakeHermesCalls, installFakeHermes } from '../helpers/fake-hermes.js';

const CLI = path.resolve(__dirname, '../../packages/proxy/dist/cli/index.js');
const TOKEN = 'aqm_lb_' + 'move_hosts_test_0123456789abcdef';
const KEY = 'sk-' + 'ant-api03-' + 'Zq7Lx2Vb9N'.repeat(9) + 'AA';

describe('aquaman move hermes', () => {
  let home: string;
  let bin: string;
  let env: string;
  let proxy: CredentialProxy;
  let store: MemoryStore;
  let outcome: 'approved' | 'declined';
  let keptHome: string | undefined;

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-mh-')));
    bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    fs.mkdirSync(path.join(home, '.hermes'));
    env = path.join(home, '.hermes/.env');
    fs.writeFileSync(env, `# mine\nANTHROPIC_API_KEY=${KEY}\nWEATHER_TOKEN=stays-as-it-is\n`, { mode: 0o600 });
    store = new MemoryStore();
    outcome = 'approved';
    keptHome = process.env['HOME'];
    process.env['HOME'] = home;
    const never = async (): Promise<never> => { throw new Error('not asked here'); };
    proxy = createCredentialProxy({
      role: 'daemon', socketPath: path.join(home, 'proxy.sock'), store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: [],
      projectTokens: new ProjectTokens(store), broker: createBrokerScope({ configPath: '/nonexistent', projectsPath: '/nonexistent' }),
      credentialRequests: { declare() {}, prompter: { askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never, askProjectKey: async () => ({ outcome }) } },
      loopback: { port: 0, token: TOKEN, host: '127.0.0.1' }, onRequest: () => {},
    });
    await proxy.start();
    const port = proxy.getLoopbackAddress()!.split(':')[1];
    fs.writeFileSync(path.join(home, 'config.yaml'), `credentials:\n  backend: encrypted-file\nloopback:\n  enabled: true\n  port: ${port}\n  host: 127.0.0.1\n  token: ${TOKEN}\n`, { mode: 0o600 });
  });
  afterEach(async () => {
    await proxy.stop();
    if (keptHome === undefined) delete process.env['HOME']; else process.env['HOME'] = keptHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const run = (...args: string[]): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'move', 'hermes', ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, AQUAMAN_CONFIG_DIR: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => resolve({ code, out }));
  });

  it('the key is in the vault, Hermes stored the rest itself, and its other settings are as they were', async () => {
    installFakeHermes(bin);
    const r = await run();
    expect([r.code, r.out]).toEqual([0, expect.stringContaining('ANTHROPIC_API_KEY is in your vault')]);
    expect(await store.get('anthropic', 'api_key')).toBe(KEY);
    const text = fs.readFileSync(env, 'utf-8');
    expect(text).not.toContain(KEY);
    expect(text).toContain('# mine\n');
    expect(text).toContain('WEATHER_TOKEN=stays-as-it-is\n');
    // A token of Hermes's own, not the one hosts share.
    const own = /hermesToken: (aqm_lb_[0-9a-f]{48})/.exec(fs.readFileSync(path.join(home, 'config.yaml'), 'utf-8'))![1]!;
    expect(text).toContain(`ANTHROPIC_API_KEY=${own}`);
    expect(text).not.toContain(TOKEN);
    expect(r.out).not.toContain(own);
    expect(text).toMatch(/ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:\d+\/anthropic/);
    expect(r.out).not.toMatch(new RegExp(`${KEY}|${TOKEN}`));
    // The plugin comes from Hermes's own catalog.
    expect(r.out).toContain('hermes plugins install aquaman --enable');
    expect(JSON.stringify(fakeHermesCalls(bin))).not.toContain('WEATHER_TOKEN');
    // It is listed from then on, without Hermes's settings being read again.
    const listed = JSON.parse(await new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [CLI, 'keys', '--json'], { env: { PATH: '/usr/bin:/bin', HOME: home, AQUAMAN_CONFIG_DIR: home }, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = ''; child.stdout.on('data', (d) => { out += d; }); child.on('exit', () => resolve(out));
    }));
    expect(listed.agents).toEqual([{ host: 'hermes', service: 'anthropic', name: 'ANTHROPIC_API_KEY', uses_today: 0 }]);
    expect(await run()).toMatchObject({ code: 0, out: expect.stringContaining('holds no key that can be moved') });
  }, 60_000);

  it('a Hermes that does not know its own version is asked what it can do', async () => {
    installFakeHermes(bin, { says: 'unknown' });
    const r = await run();
    expect([r.code, r.out]).toEqual([0, expect.stringContaining('ANTHROPIC_API_KEY is in your vault')]);
    expect(fs.readFileSync(env, 'utf-8')).not.toContain(KEY);
  }, 60_000);

  const left: Array<[string, () => void, number, RegExp]> = [
    ['the person says no', () => { outcome = 'declined'; installFakeHermes(bin); }, 2, /said no/],
    ['there is no Hermes program', () => {}, 1, /hermes program did not start/],
    ['Hermes is too old to store the settings', () => { installFakeHermes(bin, { version: '0.19.0' }); }, 1, /Update Hermes/],
    ['Hermes is too old and does not know its version', () => { installFakeHermes(bin, { version: '0.19.0', says: 'unknown' }); }, 1, /Update Hermes/],
  ];
  it.each(left)('nothing is changed anywhere: %s', async (_what, make, code, says) => {
    const before = fs.readFileSync(env, 'utf-8');
    make();
    const r = await run();
    expect([r.code, says.test(r.out)]).toEqual([code, true]);
    expect(fs.readFileSync(env, 'utf-8')).toBe(before);
    expect(await store.list()).toEqual([]);
  }, 60_000);

  it('when Hermes refuses a setting, it goes on with the key it has, and that is said', async () => {
    installFakeHermes(bin, { refuseKey: 'ANTHROPIC_API_KEY' });
    const r = await run();
    expect([r.code, r.out]).toEqual([1, expect.stringContaining('still uses its own copy')]);
    // The address is the vendor's again, so the key Hermes still has goes where it always went.
    expect(fs.readFileSync(env, 'utf-8')).toContain(`ANTHROPIC_API_KEY=${KEY}`);
    expect(fs.readFileSync(env, 'utf-8')).toContain('ANTHROPIC_BASE_URL=https://api.anthropic.com\n');
  }, 60_000);
});
