/**
 * One proxy per machine, with real processes: a gateway's own proxy serves
 * nothing while the daemon runs, and gives way when the daemon starts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { udsFetch } from '../helpers/uds-proxy.js';

const CLI = path.resolve(__dirname, '../../packages/proxy/dist/cli/index.js');

describe('the daemon and the proxy of an OpenClaw gateway', () => {
  let dir: string;
  let children: ChildProcess[];
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-one-'));
    children = [];
    const port = await new Promise<number>((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address() as net.AddressInfo; s.close(() => resolve(p)); }); });
    fs.writeFileSync(path.join(dir, 'config.yaml'), `credentials:\n  backend: encrypted-file\n  proxiedServices: [openai]\nloopback:\n  enabled: true\n  port: ${port}\n  host: 127.0.0.1\n  token: ${'aqm_lb_' + 'one_proxy_test_0123456789abcdef'}\naudit:\n  enabled: true\n  logDir: ${dir}/audit\n`, { mode: 0o600 });
  });
  afterEach(async () => {
    for (const c of children) if (c.exitCode === null) { c.kill('SIGKILL'); await new Promise((r) => c.once('exit', r)); }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const start = async (args: string[], ready: RegExp): Promise<{ child: ChildProcess; out: () => string }> => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env['PATH'], HOME: dir, AQUAMAN_CONFIG_DIR: dir, AQUAMAN_ENCRYPTION_PASSWORD: 'one-proxy-test-password' }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let text = '';
    child.stdout!.on('data', (d) => { text += d; });
    child.stderr!.on('data', (d) => { text += d; });
    await expect.poll(() => text, { timeout: 15_000 }).toMatch(ready);
    return { child, out: () => text };
  };
  const health = async (): Promise<{ pid: number; role: string }> => JSON.parse((await udsFetch(path.join(dir, 'proxy.sock'), '/_health')).body);
  const DAEMON = [['daemon'], /loopback listening/] as const;
  const GATEWAY = [['openclaw', 'plugin-mode'], /"ready":true/] as const;

  it('a gateway that starts second joins the daemon, and serves itself once the daemon is gone', async () => {
    const daemon = await start([...DAEMON[0]], DAEMON[1]);
    const joined = await start([...GATEWAY[0]], GATEWAY[1]);
    expect(await health()).toMatchObject({ pid: daemon.child.pid, role: 'daemon' });
    // Ending the gateway takes nothing away from the daemon.
    joined.child.kill('SIGTERM');
    await new Promise((r) => joined.child.once('exit', r));
    expect((await health()).pid).toBe(daemon.child.pid);

    const again = await start([...GATEWAY[0]], GATEWAY[1]);
    daemon.child.kill('SIGTERM');
    // It ends with an error, which is what makes the plugin start the next one.
    expect(await new Promise((r) => again.child.once('exit', r))).toBe(1);
    const own = await start([...GATEWAY[0]], GATEWAY[1]);
    expect(await health()).toMatchObject({ pid: own.child.pid, role: 'openclaw' });
  }, 60_000);

  it('a daemon that starts second takes over', async () => {
    const gateway = await start([...GATEWAY[0]], GATEWAY[1]);
    const daemon = await start([...DAEMON[0]], DAEMON[1]);
    expect(gateway.child.exitCode).toBe(0);
    expect(await health()).toMatchObject({ pid: daemon.child.pid, role: 'daemon' });
  }, 60_000);
});
