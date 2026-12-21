/**
 * The runner that starts a vault's tool without holding up the process, and
 * the queue that lets one tool run at a time. Real `/bin/sh` children.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  runTool, ToolQueue, VaultToolError, isVaultToolError, vaultToolTimeoutMs,
  VAULT_BUSY_CODE, VAULT_TOOL_TIMEOUT_CODE, VAULT_TOOL_TIMEOUT_MS,
} from '../../packages/proxy/src/core/credentials/vault-cli.js';
import { OneAtATime } from '../../packages/proxy/src/core/credentials/one-at-a-time.js';

const env = { PATH: '/usr/bin:/bin' };
const sh = (script: string, opts: Partial<Parameters<typeof runTool>[2]> = {}) => runTool('/bin/sh', ['-c', script], { env, ...opts });
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe('runTool', () => {
  it('returns what the tool printed and its exit status', async () => {
    expect(await sh('echo out; echo err >&2; exit 3')).toEqual({ status: 3, stdout: 'out\n', stderr: 'err\n' });
  });

  it('writes the input to standard input and closes it', async () => {
    expect((await sh('cat', { input: 'a value\n' })).stdout).toBe('a value\n');
    // Without input the tool reads an end of file, not a terminal.
    expect((await sh('cat; echo done')).stdout).toBe('done\n');
  });

  it('gives a tool no standard input at all when asked to', async () => {
    expect((await sh('cat; echo done', { stdin: 'ignore' })).stdout).toBe('done\n');
  });

  it('gives the tool the listed environment and nothing else', async () => {
    process.env['AQ_RUNNER_NOT_LISTED'] = 'from the parent';
    try {
      const result = await runTool('/usr/bin/env', [], { env: { PATH: '/usr/bin:/bin', ONLY: 'this' } });
      // Node adds NODE_V8_COVERAGE to every child by itself while the coverage of child processes is collected.
      const given = result.stdout.split('\n').filter((line) => line !== '' && !line.startsWith('NODE_V8_COVERAGE=')).sort();
      expect(given).toEqual(['ONLY=this', 'PATH=/usr/bin:/bin']);
    } finally {
      delete process.env['AQ_RUNNER_NOT_LISTED'];
    }
  });

  it('a tool that cannot be started is an error in the result, not a thrown one', async () => {
    const result = await runTool('/nonexistent/tool', [], { env });
    expect(result.status).toBeNull();
    expect(result.error).toBeInstanceOf(Error);
  });

  it('a tool that exits without reading its input is answered by its exit status', async () => {
    const result = await sh('exit 4', { input: 'x'.repeat(1024 * 1024) });
    expect(result.status).toBe(4);
  });

  it('stops a tool that prints more than is read', async () => {
    const result = await sh('yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { maxBuffer: 64 * 1024 });
    expect(result.error?.message).toMatch(/more than is read/);
  });

  it('stops a tool at its timeout together with what it started, and says so with a code and a fix', async () => {
    let caught: unknown;
    const from = Date.now();
    // The tool prints the pid of a child of its own and waits for it.
    const pidFile = `${process.env['TMPDIR'] ?? '/tmp'}/aq-runner-${process.pid}-${Date.now()}`;
    try {
      await sh(`sleep 600 & echo $! > ${pidFile}; wait`, { timeoutMs: 300 });
    } catch (err) {
      caught = err;
    }
    const { readFileSync, unlinkSync } = await import('node:fs');
    const child = Number(readFileSync(pidFile, 'utf-8'));
    unlinkSync(pidFile);
    expect(Date.now() - from).toBeLessThan(5000);
    expect(caught).toBeInstanceOf(VaultToolError);
    expect(isVaultToolError(caught)).toBe(true);
    expect((caught as VaultToolError).code).toBe(VAULT_TOOL_TIMEOUT_CODE);
    expect((caught as VaultToolError).fix).toMatch(/aquaman doctor/);
    await new Promise((r) => setTimeout(r, 200));
    expect(alive(child)).toBe(false);
  });

  // `op` ties a Touch ID approval to the terminal of the session it runs in: in a session of its own it asks on every run.
  const sameSession = 'import os; print(os.getsid(0) == os.getsid(os.getppid()))';
  it('starts a tool in a session of its own by default, and in this process\'s session when asked to', async () => {
    expect((await runTool('/usr/bin/env', ['python3', '-c', sameSession], { env })).stdout.trim()).toBe('False');
    expect((await runTool('/usr/bin/env', ['python3', '-c', sameSession], { env, ownGroup: false })).stdout.trim()).toBe('True');
  });

  it('stops a tool kept in this process\'s session at its timeout together with what it started, with the same code', async () => {
    const pidFile = `${process.env['TMPDIR'] ?? '/tmp'}/aq-runner-own-${process.pid}-${Date.now()}`;
    let caught: unknown;
    try {
      await sh(`sleep 600 & echo "$$ $!" > ${pidFile}; wait`, { timeoutMs: 300, ownGroup: false });
    } catch (err) {
      caught = err;
    }
    const { readFileSync, unlinkSync } = await import('node:fs');
    const [tool, child] = readFileSync(pidFile, 'utf-8').trim().split(' ').map(Number);
    unlinkSync(pidFile);
    expect((caught as VaultToolError).code).toBe(VAULT_TOOL_TIMEOUT_CODE);
    await new Promise((r) => setTimeout(r, 200));
    expect(alive(tool)).toBe(false);
    expect(alive(child)).toBe(false);
    // This process was not signalled along with it.
    expect(alive(process.pid)).toBe(true);
  });

  it('does not hold up the process while the tool runs', async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 20);
    await sh('sleep 0.5');
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(10);
  });
});

describe('vaultToolTimeoutMs', () => {
  it.each([
    [undefined, VAULT_TOOL_TIMEOUT_MS],
    ['1500', 1500],
    ['99', VAULT_TOOL_TIMEOUT_MS],
    ['3600001', VAULT_TOOL_TIMEOUT_MS],
    ['1.5', VAULT_TOOL_TIMEOUT_MS],
    ['soon', VAULT_TOOL_TIMEOUT_MS],
  ])('AQUAMAN_VAULT_TOOL_TIMEOUT_MS=%s gives %s', (set, expected) => {
    expect(vaultToolTimeoutMs(set === undefined ? {} : { AQUAMAN_VAULT_TOOL_TIMEOUT_MS: set })).toBe(expected);
  });
});

describe('isVaultToolError', () => {
  it('is true for both codes, also on a plain Error that crossed a module boundary, and for nothing else', () => {
    expect(isVaultToolError(Object.assign(new Error('x'), { code: VAULT_BUSY_CODE, fix: 'f' }))).toBe(true);
    expect(isVaultToolError(Object.assign(new Error('x'), { code: VAULT_TOOL_TIMEOUT_CODE, fix: 'f' }))).toBe(true);
    expect(isVaultToolError(Object.assign(new Error('x'), { code: 'vault_locked' }))).toBe(false);
    expect(isVaultToolError({ code: VAULT_BUSY_CODE })).toBe(false);
    expect(isVaultToolError(null)).toBe(false);
  });
});

describe('ToolQueue', () => {
  const gate = () => {
    let open!: () => void;
    const wait = new Promise<void>((r) => { open = r; });
    return { wait, open };
  };

  it('runs one task at a time, in the order they were asked for', async () => {
    const queue = new ToolQueue();
    const log: string[] = [];
    let running = 0;
    let most = 0;
    const task = (name: string) => queue.run(async () => {
      most = Math.max(most, ++running);
      log.push(name);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return name;
    });
    expect(await Promise.all(['a', 'b', 'c', 'd'].map(task))).toEqual(['a', 'b', 'c', 'd']);
    expect(log).toEqual(['a', 'b', 'c', 'd']);
    expect(most).toBe(1);
  });

  it('a task that fails does not stop the ones behind it', async () => {
    const queue = new ToolQueue();
    const failed = queue.run(async () => { throw new Error('boom'); });
    const after = queue.run(async () => 'still served');
    await expect(failed).rejects.toThrow('boom');
    expect(await after).toBe('still served');
  });

  it('refuses the task after `max` are waiting, with vault_busy and a fix, and takes tasks again once there is room', async () => {
    const queue = new ToolQueue(2);
    const first = gate();
    const running = queue.run(() => first.wait);
    // Let the first one start, so it is running and no longer waiting.
    await Promise.resolve();
    await Promise.resolve();
    const waiting = [queue.run(async () => 1), queue.run(async () => 2)];
    let caught: unknown;
    await queue.run(async () => 3).catch((err) => { caught = err; });
    expect(isVaultToolError(caught)).toBe(true);
    expect((caught as VaultToolError).code).toBe(VAULT_BUSY_CODE);
    expect((caught as VaultToolError).fix).toBeTruthy();
    first.open();
    await running;
    expect(await Promise.all(waiting)).toEqual([1, 2]);
    expect(await queue.run(async () => 4)).toBe(4);
  });
});

describe('OneAtATime', () => {
  it('runs changes in order, each after the one before it finished, also after one that failed', async () => {
    const changes = new OneAtATime();
    let record: string[] = [];
    const change = (name: string, fail = false) => changes.run(async () => {
      const read = [...record];
      await new Promise((r) => setTimeout(r, 5));
      if (fail) throw new Error(`no ${name}`);
      record = [...read, name];
    });
    const all = [change('a'), change('b', true), change('c')];
    await expect(all[1]).rejects.toThrow('no b');
    await Promise.all([all[0], all[2]]);
    expect(record).toEqual(['a', 'c']);
  });
  it('a tool whose helper left its process group and holds its output open still ends at the timeout, and the queue goes on', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-runner-helper-'));
    const pidFile = path.join(dir, 'pid');
    const tool = path.join(dir, 'tool.js');
    // The tool starts a helper in a session of its own that inherits its output, as a tool's background daemon does, and hangs.
    fs.writeFileSync(tool, `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
      c.unref();
      setTimeout(() => {}, 60000);
    `);
    const queue = new ToolQueue();
    const started = Date.now();
    const first = queue.run(() => runTool(process.execPath, [tool], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeoutMs: 700 }));
    const second = queue.run(async () => 'ran');
    try {
      await expect(first).rejects.toMatchObject({ code: 'vault_tool_timeout' });
      expect(Date.now() - started).toBeLessThan(5000);
      await expect(second).resolves.toBe('ran');
    } finally {
      try { process.kill(Number(fs.readFileSync(pidFile, 'utf-8')), 'SIGKILL'); } catch { /* it never started */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('a tool that prints more than is read ends at once although something else holds its output open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-runner-flood-'));
    const pidFile = path.join(dir, 'pid');
    const tool = path.join(dir, 'tool.js');
    fs.writeFileSync(tool, `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
      c.unref();
      process.stdout.write('x'.repeat(4096));
      setTimeout(() => {}, 60000);
    `);
    const started = Date.now();
    try {
      const result = await runTool(process.execPath, [tool], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeoutMs: 15_000, maxBuffer: 1024 });
      expect(result.error?.message).toBe('the tool printed more than is read');
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      try { process.kill(Number(fs.readFileSync(pidFile, 'utf-8')), 'SIGKILL'); } catch { /* it never started */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
