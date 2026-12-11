/**
 * Real processes write one audit log at the same time while another reads
 * it, as a daemon, an OpenClaw-hosted proxy and `aquaman audit verify` do on
 * one config directory. Each writing process keeps chains of its own, so
 * afterwards: no file holds entries of two processes, every chain is
 * numbered from 1 without a gap, every entry a process acknowledged is on
 * disk once, and no read found the log broken. The same with writers that
 * are killed in the middle.
 *
 * The processes are test/helpers/audit-log-child.ts. They use a temporary
 * directory and nothing else.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AuditLogger } from 'aquaman-core';
import { chainFilesOf } from '../helpers/audit-log.js';

const CHILD = path.resolve(__dirname, '../helpers/audit-log-child.ts');
// The process itself, not a launcher around it: a kill has to reach the writer.
const TSX_LOADER = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href;

interface Child {
  proc: ChildProcess;
  /** Settles once the process has loaded and waits for the go file. */
  ready: Promise<void>;
  /** The JSON line it prints when its time is up. Rejects for a process that did not end by itself. */
  result: Promise<any>;
  /** Settles when the process is gone, however it went. */
  gone: Promise<void>;
  /** The ids of the entries it acknowledged so far. */
  acks(): string[];
}

const running = new Set<ChildProcess>();

function start(role: 'writer' | 'reader' | 'flood', logDir: string, goFile: string, milliseconds: number): Child {
  const proc = spawn(process.execPath, ['--import', TSX_LOADER, CHILD, role, logDir, goFile, String(milliseconds)], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(proc);
  let stdout = '';
  let stderr = '';
  let isReady: () => void;
  const ready = new Promise<void>((resolve) => { isReady = resolve; });
  proc.stdout!.on('data', (d) => {
    stdout += d.toString();
    if (stdout.includes('ready\n')) isReady();
  });
  proc.stderr!.on('data', (d) => { stderr += d.toString(); });
  const lines = () => stdout.slice(0, stdout.lastIndexOf('\n') + 1).split('\n').filter(Boolean);
  let isGone: () => void;
  const gone = new Promise<void>((resolve) => { isGone = resolve; });
  const result = new Promise<any>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code, signal) => {
      running.delete(proc);
      isGone();
      if (code !== 0) return reject(new Error(`${role} exited ${code ?? signal}: ${stderr}`));
      resolve(JSON.parse(lines().pop()!));
    });
  });
  result.catch(() => undefined);
  return {
    proc, result, gone,
    ready: Promise.race([ready, gone]),
    acks: () => lines().filter((line) => line.startsWith('ack ')).map((line) => line.slice(4)),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The whole entries of a file: a writer that was killed may have left part of a line at its end. */
function whole(file: string): any[] {
  const text = fs.readFileSync(file, 'utf-8');
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

describe('several processes writing one audit log while another reads it', () => {
  let dir: string;
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-procs-'));
    dir = path.join(root, 'audit');
  });
  afterEach(async () => {
    for (const proc of running) proc.kill('SIGKILL');
    for (let i = 0; i < 100 && running.size > 0; i++) await sleep(50);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * What must hold of the directory whoever wrote it: each file is one
   * process's, numbered from 1 with every link in place, named by its first
   * entry, and no entry is in the log twice. Returns every entry by id.
   */
  function chainsOnDisk(): { byId: Map<string, any>; files: string[]; sessionsOf: Map<string, string> } {
    const files = chainFilesOf(dir);
    const byId = new Map<string, any>();
    const sessionsOf = new Map<string, string>();
    for (const file of files) {
      // A writer that was killed may leave part of a line at the end; nothing else may be partial.
      const entries = whole(file);
      expect(entries.map((e) => e.seq)).toEqual(Array.from({ length: entries.length }, (_, i) => i + 1));
      const sessions = new Set(entries.map((e) => e.sessionId));
      expect(sessions.size).toBeLessThanOrEqual(1);
      if (entries.length > 0) {
        expect(entries[0].chain.id).toBe(path.basename(file, '.jsonl'));
        expect(entries[0].previousHash).toBe('0'.repeat(64));
        sessionsOf.set(path.basename(file, '.jsonl'), entries[0].sessionId);
      }
      for (const [i, entry] of entries.entries()) {
        if (i > 0) expect(entry.previousHash).toBe(entries[i - 1].hash);
        expect(byId.has(entry.id)).toBe(false);
        byId.set(entry.id, entry);
      }
    }
    return { byId, files, sessionsOf };
  }

  it('two writers and a reader: each process has chains of its own, every acknowledged entry is on disk once, and no read found the log broken', async () => {
    const goFile = path.join(root, 'go');
    const children = [start('writer', dir, goFile, 1500), start('writer', dir, goFile, 1500), start('reader', dir, goFile, 1500)];
    // All three have loaded; they start working at the same moment.
    await Promise.all(children.map((c) => c.ready));
    fs.writeFileSync(goFile, '');
    const [a, b, reader] = await Promise.all(children.map((c) => c.result));

    expect(a.wrote).toBeGreaterThan(0);
    expect(b.wrote).toBeGreaterThan(0);
    expect(a.failed + b.failed).toBe(0);
    expect(reader.reads).toBeGreaterThan(0);
    expect(reader.invalid).toEqual([]);

    const { byId, files, sessionsOf } = chainsOnDisk();
    // Nothing lost and nothing written twice.
    expect(byId.size).toBe(a.wrote + b.wrote);
    for (const child of children.slice(0, 2)) {
      for (const id of child.acks()) expect(byId.has(id)).toBe(true);
    }
    expect(children[0].acks().length).toBe(a.wrote);
    // The chains each process says it began are the files that hold its entries, and nobody else's.
    for (const writer of [a, b]) {
      expect(writer.chains.length).toBeGreaterThan(1);
      for (const id of writer.chains) expect(sessionsOf.get(id)).toBe(writer.session);
    }
    expect(files.map((file) => path.basename(file, '.jsonl')).sort()).toEqual([...a.chains, ...b.chains].sort());

    const check = await new AuditLogger({ logDir: dir, readOnly: true }).verifyChain();
    expect(check).toMatchObject({ valid: true, errors: [], entries: a.wrote + b.wrote, missing: [] });
    expect(check.chains.every((chain) => !chain.cut)).toBe(true);
    // Every chain a writer finished is sealed, at its last entry, by a chain that began later.
    const seals = check.chains.flatMap((chain) => Object.entries(chain.seals).map(([id, head]) => `${id} ${head.seq} ${head.hash}`));
    const stillWritten = [a.chains[a.chains.length - 1], b.chains[b.chains.length - 1]];
    for (const chain of check.chains) {
      if (stillWritten.includes(chain.id)) continue;
      expect(seals).toContain(`${chain.id} ${chain.lastSeq} ${chain.lastHash}`);
    }

    // Nothing but the chains: no lock, no write-ahead file, nothing to clean up.
    expect(fs.readdirSync(dir)).toEqual(['chains']);
    expect(fs.readdirSync(path.join(dir, 'chains')).length).toBe(files.length);
  }, 90_000);

  it('six writers started at the same moment, three times over: no file is shared, no id is taken twice, and the log verifies', async () => {
    for (let round = 0; round < 3; round++) {
      fs.rmSync(dir, { recursive: true, force: true });
      const seed = new AuditLogger({ logDir: dir });
      await seed.logCredentialAccess('seed', 'agent', { service: 'github', operation: 'use', success: true });
      seed.close();
      const goFile = path.join(root, `go-${round}`);
      const children = Array.from({ length: 6 }, () => start('writer', dir, goFile, 400));
      await Promise.all(children.map((c) => c.ready));
      fs.writeFileSync(goFile, '');
      const results = await Promise.all(children.map((c) => c.result));

      const { byId, files } = chainsOnDisk();
      expect(byId.size).toBe(1 + results.reduce((n, r) => n + r.wrote, 0));
      for (const r of results) {
        expect(r.wrote).toBeGreaterThan(0);
        expect(r.failed).toBe(0);
      }
      for (const child of children) for (const id of child.acks()) expect(byId.has(id)).toBe(true);
      const own = results.flatMap((r) => r.chains as string[]);
      expect(new Set(own).size).toBe(own.length);
      expect(files).toHaveLength(own.length + 1);
      // The chain that was there when they started is sealed, by whichever of them looked first.
      const check = await new AuditLogger({ logDir: dir, readOnly: true }).verifyChain();
      expect(check).toMatchObject({ valid: true, errors: [], missing: [] });
      expect(check.chains.some((chain) => chain.seals[seed.getPosition().chain!]?.seq === 1)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual(['chains']);
    }
  }, 120_000);

  it('six writers started at the same moment, three of them killed in the middle: every acknowledged entry is on disk once, the log verifies, and the next process seals what they left', async () => {
    for (let round = 0; round < 3; round++) {
      fs.rmSync(dir, { recursive: true, force: true });
      const goFile = path.join(root, `go-kill-${round}`);
      const children = Array.from({ length: 6 }, () => start('writer', dir, goFile, 1200));
      const reader = start('reader', dir, goFile, 1200);
      await Promise.all([...children, reader].map((c) => c.ready));
      fs.writeFileSync(goFile, '');
      // No warning and no chance to finish a line or close a file.
      const killed = children.slice(0, 3);
      for (const child of killed) {
        await sleep(120 + 30 * round);
        child.proc.kill('SIGKILL');
      }
      await Promise.all(killed.map((c) => c.gone));
      const results = await Promise.all(children.slice(3).map((c) => c.result));
      expect((await reader.result).invalid).toEqual([]);
      for (const child of killed) expect(child.proc.signalCode).toBe('SIGKILL');

      const { byId } = chainsOnDisk();
      const acknowledged = children.flatMap((c) => c.acks());
      expect(acknowledged.length).toBeGreaterThan(results.reduce((n, r) => n + r.wrote, 0));
      expect(new Set(acknowledged).size).toBe(acknowledged.length);
      for (const id of acknowledged) expect(byId.has(id)).toBe(true);
      // On disk and not acknowledged: at most the one entry each killed process was writing.
      expect(byId.size - acknowledged.length).toBeLessThanOrEqual(killed.length);

      const before = await new AuditLogger({ logDir: dir, readOnly: true }).verifyChain();
      expect(before).toMatchObject({ valid: true, errors: [], missing: [] });

      // A process that starts afterwards seals every chain nothing had sealed, the killed ones' included.
      const next = new AuditLogger({ logDir: dir });
      await next.logCredentialAccess('next', 'agent', { service: 'github', operation: 'use', success: true });
      next.close();
      const after = await new AuditLogger({ logDir: dir, readOnly: true }).verifyChain();
      expect(after).toMatchObject({ valid: true, errors: [], entries: before.entries + 1 });
      const sealed = new Set(after.chains.flatMap((chain) => Object.keys(chain.seals)));
      const withEntries = after.chains.filter((chain) => chain.entries > 0).map((chain) => chain.id);
      expect(withEntries.filter((id) => !sealed.has(id))).toEqual([next.getPosition().chain]);
      // And once sealed, the end of a killed process's last chain can no longer be taken off unseen.
      const session = `pid-${killed[0].proc.pid}`;
      const last = chainFilesOf(dir).filter((file) => whole(file).length > 0 && whole(file)[0].sessionId === session).pop();
      expect(last).toBeDefined();
      fs.writeFileSync(last!, whole(last!).slice(0, -1).map((entry) => JSON.stringify(entry) + '\n').join(''));
      const cut = await new AuditLogger({ logDir: dir, readOnly: true }).verifyChain();
      expect(cut.valid).toBe(false);
      expect(cut.errors.join('\n')).toMatch(new RegExp(`Chain ${path.basename(last!, '.jsonl')} is not what chain .* sealed`));
    }
  }, 180_000);

  it('a process with fifty requests in flight at all times does not hold up a second writer: nothing is shared between them', async () => {
    const goFile = path.join(root, 'go');
    const flood = start('flood', dir, goFile, 3000);
    await flood.ready;
    fs.writeFileSync(goFile, '');
    while (chainFilesOf(dir).length === 0) await sleep(20);

    const second = new AuditLogger({ logDir: dir });
    const waits: number[] = [];
    for (let i = 0; i < 30; i++) {
      const from = Date.now();
      await second.logCredentialAccess('second', 'agent', { service: 'github', operation: 'use', success: true });
      waits.push(Date.now() - from);
      await sleep(50);
    }
    second.close();
    const other = await flood.result;

    expect(other.failed).toBe(0);
    expect(other.wrote).toBeGreaterThan(50);
    expect(Math.max(...waits)).toBeLessThan(500);
    const { byId, files } = chainsOnDisk();
    // The second writer's thirty entries are one chain; the flood fills a file every so often.
    expect(files.length).toBe(other.chains.length + 1);
    expect(byId.size).toBe(other.wrote + 30);
    const check = await new AuditLogger({ logDir: dir, readOnly: true }).verifyChain();
    expect(check).toMatchObject({ valid: true, errors: [], entries: other.wrote + 30 });
    expect(fs.readdirSync(dir)).toEqual(['chains']);
  }, 90_000);
});
