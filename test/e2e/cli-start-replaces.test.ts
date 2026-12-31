/**
 * `aquaman start` after an update: a daemon of another version is still
 * running and knows nothing of the new commands. Here it is a stand-in that
 * answers `/_health` the way such a daemon does.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expectAppContract } from '../helpers/app-contract.js';

const CLI = path.resolve(__dirname, '../../packages/proxy/dist/cli/index.js');
const OTHER = `const [, sock, health] = process.argv; require('http').createServer((q, r) => { if (q.url === '/_health') return r.end(JSON.stringify({ ...JSON.parse(health), pid: process.pid })); r.statusCode = 404; r.end('Not found'); }).listen(sock, () => console.log('up'));`;

describe('aquaman start beside another proxy', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let other: ChildProcess;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-sr-')));
    env = { PATH: '/usr/bin:/bin', HOME: home, AQUAMAN_CONFIG_DIR: home, AQUAMAN_ENCRYPTION_PASSWORD: 'start-replaces-0123456789' };
    const port = 20000 + Math.floor(Math.random() * 20000);
    fs.writeFileSync(path.join(home, 'config.yaml'), `credentials:\n  backend: encrypted-file\nloopback:\n  enabled: true\n  host: 127.0.0.1\n  port: ${port}\n  token: ${'aqm_lb_' + 'start_replaces_0123456789abcdef'}\n`, { mode: 0o600 });
  });
  afterEach(() => {
    other.kill('SIGKILL');
    spawnSync(process.execPath, [CLI, 'stop'], { env });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const start = async (health: object, inPidFile: boolean): Promise<void> => {
    other = spawn(process.execPath, ['-e', OTHER, path.join(home, 'proxy.sock'), JSON.stringify(health)], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => other.stdout!.once('data', r));
    if (inPidFile) fs.writeFileSync(path.join(home, 'daemon.pid'), String(other.pid));
  };
  // Not spawnSync: this process has to notice that the stand-in ended.
  const run = (...args: string[]): Promise<{ code: number | null; json: any }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, json: JSON.parse(out) }));
  });

  it('replaces a daemon of an earlier version, and keys says so until then', async () => {
    await start({ status: 'ok', version: '1.1.3' }, true);
    expect((await run('keys')).json).toMatchObject({ error: 'An older version of aquaman is still running', fix: 'aquaman start' });
    expect(await run('start')).toMatchObject({ code: 0, json: { ok: true, daemon: { running: true, started: true } } });
    expect((await run('keys')).json).toMatchObject({ daemon: { running: true }, keys: [] });
    expect((await run('keys')).json.error).toBeUndefined();
    // The one that runs now is left alone.
    expect((await run('start')).json.daemon.started).toBe(false);
  }, 60_000);

  it('takes the place of a proxy that a gateway started', async () => {
    await start({ status: 'ok', version: '9.9.9', role: 'openclaw' }, false);
    expect(await run('start')).toMatchObject({ code: 0, json: { daemon: { started: true } } });
    expect((await run('keys')).json.error).toBeUndefined();
  }, 60_000);

  it('names the port when another program has it', async () => {
    other = spawn(process.execPath, ['-e', "require('net').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port) })"], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = String(await new Promise((r) => other.stdout!.once('data', r))).trim();
    const config = path.join(home, 'config.yaml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf-8').replace(/port: \d+/, `port: ${port}`));
    expect(await run('start')).toMatchObject({ code: 1, json: { error: expect.stringContaining(`Another program uses port ${port}`), fix: expect.stringContaining('lsof') } });
  }, 60_000);

  it('a login item beside a running daemon waits its turn instead of ending', async () => {
    await start({ status: 'ok', version: '2', role: 'daemon' }, false);
    const child = spawn(process.execPath, [CLI, 'daemon', '--wait-for-config'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    try {
      await vi.waitFor(() => expect(out).toContain('Waiting until it ends'), 15_000);
      other.kill('SIGKILL');
      await vi.waitFor(async () => expect((await run('keys')).json.error).toBeUndefined(), { timeout: 20_000, interval: 500 });
    } finally { child.kill('SIGTERM'); }
  }, 60_000);

  it('start and stop answer in the form the Mac app reads', async () => {
    other = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    for (const command of ['start', 'stop']) expectAppContract(command, (await run(command)).json, home);
  }, 60_000);

  it('stop says whether it stopped something', async () => {
    await start({ status: 'ok', version: '2' }, true);
    expect(await run('stop')).toMatchObject({ code: 0, json: { ok: true, stopped: true } });
    expect(await run('stop')).toEqual({ code: 0, json: { v: 1, ok: true, stopped: false } });
    await start({ status: 'ok', version: '2', role: 'openclaw' }, false);
    expect(await run('stop')).toMatchObject({ code: 1, json: { ok: false, stopped: false, fix: expect.stringContaining('OpenClaw gateway') } });
    // The number in the file is a process that does not answer as the proxy.
    fs.writeFileSync(path.join(home, 'daemon.pid'), String(process.pid));
    expect(await run('stop')).toMatchObject({ code: 1, json: { ok: false, fix: 'aquaman stop' } });
    expect(other.exitCode).toBeNull();
  }, 60_000);

  it('ends nothing it cannot be sure of', async () => {
    await start({ status: 'ok', version: '1.1.3' }, false);
    expect(await run('start')).toMatchObject({ code: 1, json: { ok: false, fix: expect.stringContaining('aquaman stop') } });
    expect(other.exitCode).toBeNull();
  }, 60_000);
});
