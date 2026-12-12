/**
 * What goes with a deleted chain is written down first.
 *
 * Old chains are deleted to keep the log within its size. Before a chain
 * goes, the writer that deletes it puts one entry into its own chain: per
 * caller and service, how many requests there were, how many ended well, and
 * when the first and the last were. So what a caller did is still counted
 * after the entries themselves are gone, however much was written after them.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import nodeFs, * as fs from 'node:fs';
import * as os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { AuditLogger } from '../../packages/proxy/src/core/audit/logger.js';
import { formatAccess } from '../../packages/proxy/src/audit-record.js';
import { createAuditAnchorWriter } from '../../packages/proxy/src/audit-anchor.js';
import { MemoryStore } from '../../packages/proxy/src/core/credentials/store.js';
import type { AuditEntry, CredentialAccess, PrunedSummary, PrunedUse } from '../../packages/proxy/src/core/types.js';
import { chainFilesOf, entriesOfFile } from '../helpers/audit-log.js';

describe('audit log: what a deletion takes is written down first', () => {
  let dir: string;
  let opened: AuditLogger[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-pruned-'));
    opened = [];
  });

  /** The logger reads the file system's functions as named exports, which follow a replaced one only when told. */
  const restore = () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  };

  afterEach(() => {
    restore();
    for (const logger of opened) logger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const open = (options: Partial<ConstructorParameters<typeof AuditLogger>[0]> = {}) => {
    const logger = new AuditLogger({ logDir: dir, ...options });
    opened.push(logger);
    return logger;
  };
  /** Keeps everything: a process that only writes. */
  const keeping = () => open({ maxArchives: 0 });
  /** Its first entry deletes every chain before its own. */
  const pruning = () => open({ maxLogSizeBytes: 1, maxArchives: 1 });

  const use = (logger: AuditLogger, caller: string, service: string, more: Partial<CredentialAccess> = {}) =>
    logger.logCredentialAccess('s', 'a', { service, operation: 'use', success: true, caller, ...more } as CredentialAccess);
  /** A forwarded request: one entry before it is sent, one when it ended. */
  const forwarded = async (logger: AuditLogger, caller: string, service: string, request: string, ok: boolean) => {
    await use(logger, caller, service, { phase: 'intent', request });
    await use(logger, caller, service, { phase: 'outcome', request, success: ok, ...(ok ? {} : { error: 'upstream answered 500' }) });
  };

  const records = (): Array<AuditEntry & { data: CredentialAccess & { pruned: PrunedSummary } }> =>
    chainFilesOf(dir).flatMap((file) => entriesOfFile(file))
      .filter((entry) => (entry.data as CredentialAccess).pruned !== undefined) as never;
  const counted = (summary: PrunedSummary, caller: string, service: string): PrunedUse | undefined =>
    summary.uses.find((u) => u.caller === caller && u.service === service);
  const chainIds = () => chainFilesOf(dir).map((file) => path.basename(file, '.jsonl'));

  it('counts per caller and service: requests, how many ended well, the first and the last time', async () => {
    const old = keeping();
    await forwarded(old, 'loopback', 'anthropic', 'r1', true);
    await forwarded(old, 'loopback', 'anthropic', 'r2', false);
    await forwarded(old, 'route', 'stripe', 'r3', true);
    await use(old, 'operator', 'github');
    await use(old, 'loopback', 'github', { success: false, error: 'broker_ref_unapproved' });
    const written = entriesOfFile(chainFilesOf(dir)[0]);
    const gone = chainIds();
    old.close();

    const logger = pruning();
    await use(logger, 'operator', 'github');

    expect(chainIds()).toEqual([logger.getPosition().chain!]);
    const [record] = records();
    expect(records()).toHaveLength(1);
    expect(record.data.pruned.chains).toEqual(gone);
    expect(record.data.pruned.entries).toBe(written.length);
    const anthropic = written.filter((e) => (e.data as CredentialAccess).service === 'anthropic');
    expect(counted(record.data.pruned, 'loopback', 'anthropic')).toEqual({
      caller: 'loopback', service: 'anthropic', requests: 2, ok: 1,
      first: new Date(anthropic[0].timestamp).toISOString(), last: new Date(anthropic[3].timestamp).toISOString(),
    });
    expect(counted(record.data.pruned, 'route', 'stripe')).toMatchObject({ requests: 1, ok: 1 });
    expect(counted(record.data.pruned, 'operator', 'github')).toMatchObject({ requests: 1, ok: 1 });
    expect(counted(record.data.pruned, 'loopback', 'github')).toMatchObject({ requests: 1, ok: 0 });
    expect(record.data.pruned.uses).toHaveLength(4);
    // It is an entry of the chain like any other: sequence, hash, and the log verifies.
    expect(record.seq).toBe(2);
    expect((await open({ readOnly: true }).verifyChain()).valid).toBe(true);
  });

  it('is in the file before the first chain is deleted', async () => {
    const old = keeping();
    await use(old, 'loopback', 'anthropic');
    await use(old, 'loopback', 'anthropic');
    const gone = chainFilesOf(dir)[0];
    old.close();

    const logger = pruning();
    const seen: Array<{ file: string; noted: number }> = [];
    const unlink = nodeFs.unlinkSync;
    vi.spyOn(nodeFs, 'unlinkSync').mockImplementation((file) => {
      if (String(file).endsWith('.jsonl')) seen.push({ file: String(file), noted: records().length });
      return unlink(file);
    });
    syncBuiltinESMExports();
    await use(logger, 'operator', 'github');

    expect(seen).toEqual([{ file: gone, noted: 1 }]);
    expect(records()[0].data.pruned.uses).toEqual([expect.objectContaining({ caller: 'loopback', service: 'anthropic', requests: 2, ok: 2 })]);
  });

  it('nothing is deleted when what goes cannot be written down', async () => {
    const old = keeping();
    await use(old, 'loopback', 'anthropic');
    const gone = chainIds();
    old.close();

    // Deletion waits for a gate here, so the entry that says what goes is the next write after the logger's own.
    const logger = pruning();
    const told: string[][] = [];
    logger.gatePruning((chains) => { told.push(chains); });
    await use(logger, 'operator', 'github');
    expect(told).toEqual([gone]);

    const write = nodeFs.writeSync;
    vi.spyOn(nodeFs, 'writeSync').mockImplementation(((fd: number, buffer: Uint8Array, ...rest: unknown[]) => {
      if (Buffer.from(buffer).toString('utf-8').includes('"pruned"')) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return (write as (...args: unknown[]) => number)(fd, buffer, ...rest);
    }) as typeof nodeFs.writeSync);
    syncBuiltinESMExports();
    expect(() => logger.removeChains(gone)).toThrow('no space left on device');
    expect(chainIds()).toContain(gone[0]);
    expect(records()).toEqual([]);

    restore();
    logger.removeChains(gone);
    expect(chainIds()).not.toContain(gone[0]);
    expect(records()).toHaveLength(1);
    expect((await open({ readOnly: true }).verifyChain()).valid).toBe(true);
  });

  it('an entry that reached the file but could not be flushed stands: nothing is deleted then, and the chain is not written down twice', async () => {
    const old = keeping();
    for (let i = 0; i < 5; i++) await use(old, 'loopback', 'anthropic');
    const gone = chainIds();
    old.close();

    let failing = true;
    const logger = open({
      maxLogSizeBytes: 1, maxArchives: 1,
      flush: (fd: number) => { if (failing) throw new Error('EIO: i/o error, fsync'); nodeFs.fsyncSync(fd); },
    } as never);
    const told: string[][] = [];
    logger.gatePruning((chains) => { told.push(chains); });
    await use(logger, 'operator', 'github');
    expect(() => logger.removeChains(gone)).toThrow('EIO');
    expect(chainIds()).toContain(gone[0]);
    expect(records()).toHaveLength(1);

    failing = false;
    logger.removeChains(gone);
    expect(chainIds()).not.toContain(gone[0]);
    expect(records()).toHaveLength(1);

    // Later deletions carry the one entry on: five requests, not ten.
    logger.gatePruning(null);
    for (let i = 0; i < 3; i++) await use(logger, 'operator', 'github');
    const last = records().pop()!;
    expect(counted(last.data.pruned, 'loopback', 'anthropic')).toMatchObject({ requests: 5, ok: 5 });
    expect((await open({ readOnly: true }).verifyChain()).valid).toBe(true);
  });

  it('a chain that is written down and cannot be removed is said so once, tried again, and not written down twice', async () => {
    const old = keeping();
    for (let i = 0; i < 5; i++) await use(old, 'loopback', 'anthropic');
    const gone = chainIds();
    old.close();
    const logger = keeping();
    await use(logger, 'operator', 'github');

    const said: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => { said.push(line); });
    const unlink = nodeFs.unlinkSync;
    vi.spyOn(nodeFs, 'unlinkSync').mockImplementation(() => { throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); });
    syncBuiltinESMExports();
    logger.removeChains(gone);
    logger.removeChains(gone);
    expect(chainIds()).toContain(gone[0]);
    expect(records()).toHaveLength(1);
    expect(said).toEqual([expect.stringContaining(`the audit chain ${gone[0]} is written down as deleted and could not be removed (EPERM`)]);

    vi.spyOn(nodeFs, 'unlinkSync').mockImplementation(unlink);
    syncBuiltinESMExports();
    logger.removeChains(gone);
    expect(chainIds()).not.toContain(gone[0]);
    expect(records()).toHaveLength(1);
    expect(counted(records()[0].data.pruned, 'loopback', 'anthropic')).toMatchObject({ requests: 5 });
  });

  it('a chain whose file outlived the entry that says it was deleted is not counted again when both go', async () => {
    const old = keeping();
    for (let i = 0; i < 5; i++) await use(old, 'loopback', 'anthropic');
    const [first] = chainIds();
    const kept = fs.readFileSync(chainFilesOf(dir)[0]);
    old.close();

    // A process writes the chain down and deletes it; the file is put back, as after a stop between the two.
    const stopped = keeping();
    await use(stopped, 'operator', 'github');
    stopped.removeChains([first]);
    stopped.close();
    fs.writeFileSync(path.join(dir, 'chains', `${first}.jsonl`), kept);

    const logger = pruning();
    await use(logger, 'operator', 'github');
    expect(chainIds()).toEqual([logger.getPosition().chain!]);
    const last = records().pop()!;
    expect(counted(last.data.pruned, 'loopback', 'anthropic')).toMatchObject({ requests: 5, ok: 5 });
  });

  it('what an earlier deletion wrote down is carried on when its own chain goes', async () => {
    const first = keeping();
    await use(first, 'loopback', 'anthropic');
    await use(first, 'loopback', 'anthropic', { success: false, error: 'upstream answered 500' });
    await use(first, 'route', 'stripe');
    const start = new Date(entriesOfFile(chainFilesOf(dir)[0])[0].timestamp).toISOString();
    first.close();

    // Every entry of this writer is a chain of its own and deletes the ones before it.
    const logger = pruning();
    await use(logger, 'loopback', 'anthropic');
    await use(logger, 'loopback', 'openai');
    await use(logger, 'route', 'stripe');
    await use(logger, 'operator', 'github');

    expect(chainIds()).toEqual([logger.getPosition().chain!]);
    const last = records().pop()!;
    // Everything that was ever deleted, counted once: six entries of five chains, however many notes were made on the way.
    expect(last.data.pruned.entries).toBe(6);
    expect(counted(last.data.pruned, 'loopback', 'anthropic')).toMatchObject({ requests: 3, ok: 2, first: start });
    expect(counted(last.data.pruned, 'loopback', 'openai')).toMatchObject({ requests: 1, ok: 1 });
    expect(counted(last.data.pruned, 'route', 'stripe')).toMatchObject({ requests: 2, ok: 2 });
    expect(counted(last.data.pruned, 'operator', 'github')).toBeUndefined();
    expect((await open({ readOnly: true }).verifyChain()).valid).toBe(true);
  });

  it('a caller that makes up service names fills its own list and no one else\'s', async () => {
    const old = keeping();
    for (let i = 0; i < 80; i++) await use(old, 'route', `made-up-${String(i).padStart(2, '0')}`);
    await use(old, 'loopback', 'anthropic');
    for (let i = 0; i < 20; i++) await use(old, `agent:${String(i).padStart(2, '0')}`, 'github');
    old.close();

    const logger = pruning();
    await use(logger, 'operator', 'github');
    const { pruned } = records()[0].data;

    const route = pruned.uses.filter((u) => u.caller === 'route');
    expect(route).toHaveLength(65);
    expect(counted(pruned, 'route', '(other)')).toMatchObject({ requests: 16, ok: 16 });
    expect(route.reduce((n, u) => n + u.requests, 0)).toBe(80);
    // The other caller's line is whole.
    expect(counted(pruned, 'loopback', 'anthropic')).toMatchObject({ requests: 1, ok: 1 });
    // Sixteen callers by name, the rest together; every request is in some line.
    expect(new Set(pruned.uses.map((u) => u.caller)).size).toBe(17);
    expect(counted(pruned, '(other)', 'github')).toMatchObject({ requests: 6 });
    expect(pruned.uses.reduce((n, u) => n + u.requests, 0)).toBe(101);
    expect(pruned.entries).toBe(101);
  });

  it('with an anchor writer beside the logger: the entry is written at the deletion, and the anchor then holds it', async () => {
    const old = keeping();
    await use(old, 'loopback', 'anthropic');
    const gone = chainIds();
    old.close();

    const store = new MemoryStore();
    const logger = pruning();
    const reports: string[] = [];
    const writer = createAuditAnchorWriter({ logger, store, intervalSeconds: 3600, report: (line) => reports.push(line) });
    await writer.ready;
    await use(logger, 'operator', 'github');
    // One write says where the log begins, the next deletes.
    await writer.flush();
    await writer.flush();
    expect(gone).toHaveLength(1);
    expect(chainIds()).toEqual([logger.getPosition().chain!]);
    expect(records()).toHaveLength(1);
    const anchor = JSON.parse((await store.get('aquaman_internal', 'audit_anchor'))!) as { chains: Record<string, { seq: number; hash: string }> };
    expect(anchor.chains[logger.getPosition().chain!]).toEqual({ seq: 2, hash: records()[0].hash });
    await writer.stop();
    expect(reports).toEqual([]);
  });

  it('audit tail prints one line per caller and service under the entry', async () => {
    const old = keeping();
    await forwarded(old, 'loopback', 'anthropic', 'r1', true);
    await use(old, 'route', 'stripe', { success: false, error: 'policy' });
    old.close();
    const logger = pruning();
    await use(logger, 'operator', 'github');

    const lines = formatAccess(records()[0].data).split('\n');
    expect(lines[0]).toMatch(/^aquaman_internal rotate OK \(1 chain\(s\) deleted to keep the log within its size\)$/);
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(/^ {4}pruned: loopback anthropic, 1 request, 1 ok, \d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ to \d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ$/),
      expect.stringMatching(/^ {4}pruned: route stripe, 1 request, 0 ok, /),
    ]);
  });

  it('a logger that deletes nothing writes no such entry', async () => {
    const old = keeping();
    await use(old, 'loopback', 'anthropic');
    old.close();
    const logger = keeping();
    await use(logger, 'operator', 'github');
    logger.removeChains([]);
    expect(records()).toEqual([]);
    expect(chainIds()).toHaveLength(2);
  });
});
