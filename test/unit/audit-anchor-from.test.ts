/**
 * The audit anchor and where the log begins: `from`, the oldest chain that
 * is supposed to be on disk. Pruning is the only thing that moves it, and
 * the anchor says so before the chains are deleted. Also here: the log an
 * earlier version wrote and its anchor, several processes behind caches, the
 * bound on the last write at shutdown, the second look `audit verify` takes
 * before it reports a difference, and anchoring switched off.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogger, CachingStore, MemoryStore, computeChainedHash, type CredentialStore } from 'aquaman-core';
import {
  AUDIT_ANCHOR_KEY,
  AuditAnchorFormatError,
  RESERVED_SERVICE,
  acceptAuditLog,
  compareLogWithAnchor,
  createAuditAnchorWriter,
  readAuditAnchor,
  verifyAuditLog,
  writeAuditAnchor,
  type AuditAnchor,
} from 'aquaman-proxy';
import { DEFAULT_ANCHOR_STOP_TIMEOUT_MS } from '../../packages/proxy/src/audit-anchor.js';
import { auditVerifyCommand } from '../../packages/proxy/src/cli/audit-commands.js';
import { CountingStore } from '../helpers/counting-store.js';
import { chainFilesOf, entriesOfFile } from '../helpers/audit-log.js';

const access = { service: 'github', operation: 'use' as const, success: true };
const HASH = 'ab'.repeat(32);
const AT = '2026-11-18T10:00:00.000Z';
const GENESIS = '0'.repeat(64);
/** Chain ids that are on no disk. */
const GONE = '2026-01-01T00-00-00-000Z-0badc0de';
const LATER = '2099-01-01T00-00-00-000Z-0badc0de';

/** Entries 1 to `count` as an earlier version wrote them: numbered through the whole log, no chain named. */
function legacyLines(count: number): Array<{ seq: number; hash: string; line: string }> {
  const out: Array<{ seq: number; hash: string; line: string }> = [];
  let previousHash = GENESIS;
  for (let seq = 1; seq <= count; seq++) {
    const entry: Record<string, unknown> = {
      id: `legacy-${seq}`, seq, timestamp: new Date(Date.UTC(2026, 5, 1, 0, 0, seq)).toISOString(),
      type: 'credential_access', sessionId: 's', agentId: 'agent', data: access, previousHash,
    };
    const hash = computeChainedHash(JSON.stringify(entry), previousHash);
    out.push({ seq, hash, line: JSON.stringify({ ...entry, hash }) });
    previousHash = hash;
  }
  return out;
}

describe('audit anchor: where the log begins', () => {
  let dir: string;
  let inner: MemoryStore;
  let store: CountingStore;
  let reports: string[];
  let opened: AuditLogger[];

  const fill = async (logger: AuditLogger, count: number) => {
    for (let i = 0; i < count; i++) await logger.logCredentialAccess('s', 'agent', access);
  };
  const stored = async (): Promise<AuditAnchor | null> => {
    const raw = await inner.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
    return raw === null ? null : JSON.parse(raw);
  };
  const put = (anchor: Record<string, unknown>) =>
    inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify({ at: AT, ...anchor }));
  const writer = (logger: AuditLogger, overrides: { store?: CredentialStore; intervalSeconds?: number; stopTimeoutMs?: number } = {}) =>
    createAuditAnchorWriter({
      logger,
      store: overrides.store ?? store,
      intervalSeconds: overrides.intervalSeconds ?? 3600,
      stopTimeoutMs: overrides.stopTimeoutMs,
      report: (line) => reports.push(line),
    });
  /** A logger on the directory: a process. */
  const open = (options: Partial<ConstructorParameters<typeof AuditLogger>[0]> = {}) => {
    const logger = new AuditLogger({ logDir: dir, ...options });
    opened.push(logger);
    return logger;
  };
  /** A logger whose every entry is a chain of its own and that keeps next to nothing, so every chain after its first prunes all before it. */
  const pruning = () => open({ maxLogSizeBytes: 1, maxArchives: 1 });
  /** Every entry a chain of its own, everything kept. */
  const chainPerEntry = () => open({ maxLogSizeBytes: 1, maxArchives: 0 });
  const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  const verify = (from: CredentialStore = store, anchoring = true) =>
    verifyAuditLog({ logger: open({ readOnly: true }), openStore: async () => from, anchoring });
  const chainOf = (logger: AuditLogger): string => logger.getPosition().chain!;
  const headOf = (logger: AuditLogger) => ({ seq: logger.getPosition().lastSeq, hash: logger.getPosition().lastHash });
  const fileOf = (chain: string) => path.join(dir, 'chains', `${chain}.jsonl`);
  const chainsOnDisk = () => chainFilesOf(dir).map((file) => path.basename(file, '.jsonl'));
  /** The log of an earlier version on disk: entries `from` to `to`, the first `archived` of them in an archive. */
  const legacyLog = (to: number, from = 1, archived = 0) => {
    const lines = legacyLines(to).slice(from - 1);
    if (archived > 0) {
      fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'archive', 'audit-2026-06-01T00-00-00-000Z.jsonl'), lines.slice(0, archived).map((l) => l.line + '\n').join(''));
    }
    fs.writeFileSync(path.join(dir, 'current.jsonl'), lines.slice(archived).map((l) => l.line + '\n').join(''));
    return lines[lines.length - 1];
  };
  const legacyFilesOnDisk = () => [
    ...(fs.existsSync(path.join(dir, 'current.jsonl')) ? ['current.jsonl'] : []),
    ...(fs.existsSync(path.join(dir, 'archive')) ? fs.readdirSync(path.join(dir, 'archive')) : []),
  ];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-anchor-from-'));
    inner = new MemoryStore();
    store = new CountingStore(inner);
    reports = [];
    opened = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const logger of opened) logger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('the stored value', () => {
    it('carries `from`, a chain id, when it is given one, and has no such field otherwise', async () => {
      const withFrom = await writeAuditAnchor(inner, { chains: { [LATER]: { seq: 9, hash: HASH } }, from: GONE });
      expect(withFrom).toMatchObject({ v: 2, chains: { [LATER]: { seq: 9, hash: HASH } }, from: GONE });
      expect(await readAuditAnchor(inner)).toEqual(withFrom);

      const without = await writeAuditAnchor(inner, { chains: { [LATER]: { seq: 9, hash: HASH } } });
      expect('from' in without).toBe(false);
      expect(await readAuditAnchor(inner)).toEqual(without);
      expect('from' in (await readAuditAnchor(inner))!).toBe(false);
    });

    it.each([0, 4, 1.5, null, true, [GONE], { id: GONE }])('a `from` of %j is not an anchor', async (from) => {
      await put({ v: 2, chains: {}, from });
      await expect(readAuditAnchor(inner)).rejects.toThrow(AuditAnchorFormatError);
    });

    it('an anchor an earlier version wrote is read as the anchor of that version\'s log, its `from` the sequence that log begins at', async () => {
      await put({ v: 1, seq: 9, hash: HASH, from: 4 });
      expect(await readAuditAnchor(inner)).toEqual({ v: 2, chains: { legacy: { seq: 9, hash: HASH, from: 4 } }, at: AT });
      // One stored without `from` is an anchor for a whole log.
      await put({ v: 1, seq: 9, hash: HASH });
      expect(await readAuditAnchor(inner)).toEqual({ v: 2, chains: { legacy: { seq: 9, hash: HASH, from: 1 } }, at: AT });
    });

    it.each([0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 2])('an earlier version\'s anchor with a `from` of %s is not an anchor', async (from) => {
      await put({ v: 1, seq: 9, hash: HASH, from });
      await expect(readAuditAnchor(inner)).rejects.toThrow(AuditAnchorFormatError);
    });
  });

  describe('the log an earlier version wrote, and its anchor', () => {
    const v1 = (seq: number, hash: string, from?: number): AuditAnchor => ({ v: 2, chains: { legacy: { seq, hash, ...(from === undefined ? {} : { from }) } }, at: AT });

    it('names an earlier log that begins later than its anchor says as head_missing, with the range, and passes one that begins at or before it', async () => {
      const last = legacyLog(6, 4);
      const logger = open({ readOnly: true });
      for (const read of [undefined, await logger.verifyChain()]) {
        expect(await compareLogWithAnchor(logger, v1(6, last.hash, 2), read)).toEqual({
          state: 'head_missing',
          unanchored: 0,
          message: `entries 2 to 3 of the log from before chains are missing: they were on disk when the anchor was written (${AT}), and it now begins at sequence 4`,
        });
        expect((await compareLogWithAnchor(logger, v1(6, last.hash, 4), read)).state).toBe('matches');
        expect((await compareLogWithAnchor(logger, v1(6, last.hash, 5), read)).state).toBe('matches');
      }
    });

    it('a different entry at the anchored sequence is reported before a missing head; an earlier log that is short or gone is truncated or missing', async () => {
      legacyLog(6, 4);
      const logger = open({ readOnly: true });
      expect((await compareLogWithAnchor(logger, v1(6, HASH, 1))).state).toBe('rebuilt');
      const short = await compareLogWithAnchor(logger, v1(9, HASH, 1));
      expect(short.state).toBe('truncated');
      expect(short.message).toContain('the log from before chains is truncated: it ends at sequence 6');
      fs.unlinkSync(path.join(dir, 'current.jsonl'));
      const gone = await compareLogWithAnchor(logger, v1(9, HASH, 1));
      expect(gone.state).toBe('missing');
      expect(gone.message).toContain('the log from before chains is missing');
    });

    it('a process that starts on an earlier log that begins later than its anchor says pauses and reports the range', async () => {
      const last = legacyLog(6, 4, 1);
      await put({ v: 1, seq: 6, hash: last.hash, from: 1 });
      const before = await inner.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);

      const logger = open();
      const w = writer(logger);
      await w.ready;
      expect(w.isPaused()).toBe(true);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain('AUDIT FAILURE: the audit log does not match its anchor: entries 1 to 3 of the log from before chains are missing');
      await fill(logger, 2);
      await w.stop();
      expect(store.sets).toBe(0);
      expect(await inner.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY)).toBe(before);
      expect((await verify()).anchor.status).toBe('head_missing');
    });

    it('the first new chain seals the earlier log, and the record then holds that chain and no `from`: nothing was pruned', async () => {
      const last = legacyLog(6, 1, 3);
      await put({ v: 1, seq: 6, hash: last.hash });
      const files = legacyFilesOnDisk();
      const text = fs.readFileSync(path.join(dir, 'current.jsonl'), 'utf-8');

      const logger = open();
      const w = writer(logger);
      await w.ready;
      expect(w.isPaused()).toBe(false);
      await fill(logger, 2);
      await w.stop();
      const anchor = (await stored())!;
      expect(anchor).toMatchObject({ v: 2, chains: { [chainOf(logger)]: headOf(logger) } });
      expect(Object.keys(anchor.chains)).toEqual([chainOf(logger)]);
      expect('from' in anchor).toBe(false);
      expect(entriesOfFile(fileOf(chainOf(logger)))[0].chain.seals).toEqual({ legacy: { seq: 6, hash: last.hash, from: 1 } });
      // The earlier log is read, never written.
      expect(legacyFilesOnDisk()).toEqual(files);
      expect(fs.readFileSync(path.join(dir, 'current.jsonl'), 'utf-8')).toBe(text);
      expect(await verify()).toMatchObject({ valid: true, chain: { entries: 8, missing: [] }, anchor: { status: 'matches', unanchored: 0 } });

      // The earlier log is still held to what was sealed: its beginning removed, or an entry of it changed.
      fs.rmSync(path.join(dir, 'archive'), { recursive: true });
      expect((await verify()).valid).toBe(false);
    });

    it('the earlier log is pruned first and whole, at the write after the one that made the anchor say the log begins at the first chain', async () => {
      const last = legacyLog(6, 1, 3);
      await put({ v: 1, seq: 6, hash: last.hash, from: 1 });
      const seen: string[][] = [];
      const watching = { ...inner, get: inner.get.bind(inner), set: async (s: string, k: string, v: string) => { seen.push(legacyFilesOnDisk()); await inner.set(s, k, v); } } as unknown as CredentialStore;

      const logger = pruning();
      const w = writer(logger, { store: watching });
      await w.ready;
      await fill(logger, 1);
      await settle();
      // The write that says the log begins at the first chain deletes nothing.
      expect(seen).toEqual([['current.jsonl', 'audit-2026-06-01T00-00-00-000Z.jsonl']]);
      expect(await stored()).toMatchObject({ chains: { [chainOf(logger)]: headOf(logger) }, from: chainOf(logger) });
      expect(legacyFilesOnDisk()).toEqual(['current.jsonl', 'audit-2026-06-01T00-00-00-000Z.jsonl']);
      expect(await verify()).toMatchObject({ valid: true, chain: { missing: [], entries: 7 }, anchor: { status: 'matches' } });
      // The next write finds the record saying so, and then the earlier log goes, whole. What went is written
      // down in the logger's chain, and the anchor moves on to that entry.
      await w.flush();
      expect(seen).toEqual([['current.jsonl', 'audit-2026-06-01T00-00-00-000Z.jsonl'], []]);
      expect(legacyFilesOnDisk()).toEqual([]);
      expect(await stored()).toMatchObject({ chains: { [chainOf(logger)]: headOf(logger) }, from: chainOf(logger) });
      // The logger's one entry, and the one that says what was deleted.
      expect(await verify()).toMatchObject({ valid: true, chain: { missing: ['legacy'], entries: 2 }, anchor: { status: 'matches' } });
      await w.stop();
      expect(reports).toEqual([]);
    });
  });

  describe('the writer and `from`', () => {
    it('anchors a log that was never pruned with the oldest chain on disk as `from`', async () => {
      const earlier = open();
      await fill(earlier, 2);
      const logger = open();
      const w = writer(logger);
      await w.ready;
      await fill(logger, 3);
      await w.stop();
      expect(await stored()).toMatchObject({ chains: { [chainOf(logger)]: { seq: 3 } }, from: chainOf(earlier) });
    });

    it('writes at once when chains are to be pruned, with the new beginning, and does not wait for the interval; the chains go at the write after that', async () => {
      const logger = pruning();
      const w = writer(logger);
      await w.ready;
      await fill(logger, 1);
      await settle();
      // One chain, nothing to prune, an hour until the first write.
      expect(store.sets).toBe(0);
      const first = chainOf(logger);

      await fill(logger, 1);
      await settle();
      const second = chainOf(logger);
      // Step one: the record says the log begins at the second chain. Every chain is still on disk.
      expect(store.sets).toBe(1);
      expect(await stored()).toMatchObject({ chains: { [second]: { seq: 1 } }, from: second });
      expect(chainsOnDisk()).toEqual([first, second]);
      expect(await verify()).toMatchObject({ valid: true, chain: { missing: [], entries: 2 }, anchor: { status: 'matches', from: second } });

      // Step two: the next write reads that record and deletes; what it stores is the entry that says what went.
      await w.flush();
      expect(store.sets).toBe(2);
      expect(chainsOnDisk()).toEqual([second]);
      expect(await verify()).toMatchObject({ valid: true, chain: { missing: [first] }, anchor: { status: 'matches', from: second } });

      // A third chain: its write moves `from` and deletes nothing, having found the record at the second chain.
      await fill(logger, 1);
      await settle();
      const third = chainOf(logger);
      expect(await stored()).toMatchObject({ chains: { [third]: { seq: 1 } }, from: third });
      expect(chainsOnDisk()).toEqual([second, third]);
      // A fourth: the write it causes finds the record at the third chain, deletes the second, and moves `from` on.
      await fill(logger, 1);
      await settle();
      // The deletion is written down in the fourth chain, as its second entry, and the anchor holds that.
      expect(await stored()).toMatchObject({ chains: { [chainOf(logger)]: { seq: 2 } }, from: chainOf(logger) });
      expect(chainsOnDisk()).toEqual([third, chainOf(logger)]);
      expect((await verify()).valid).toBe(true);
      // The last write at shutdown deletes what the record already excludes.
      await w.stop();
      expect(chainsOnDisk()).toEqual([chainOf(logger)]);
      expect((await verify()).valid).toBe(true);
      expect(reports).toEqual([]);
    });

    it('a writer with chains still to delete stays due: the deletion comes at the next interval, with no new entry', async () => {
      const logger = pruning();
      const w = writer(logger, { intervalSeconds: 0.05 });
      await w.ready;
      await fill(logger, 2);
      const [first, second] = chainsOnDisk();
      // The write is made at once and is awaited by nobody: look as soon as the record is there.
      for (let i = 0; i < 100 && (await stored()) === null; i++) await settle(1);
      expect((await stored())!.from).toBe(second);
      await settle(150);
      expect(chainsOnDisk()).toEqual([second]);
      // One write for where the log begins, one for the entry that says what was deleted.
      expect(store.sets).toBe(2);
      expect(first < second).toBe(true);
      await w.stop();
      expect(reports).toEqual([]);
    });

    it('the anchor is written before the chains are deleted, and not by the same write: at the write, and after it, they are all still on disk', async () => {
      const seen: Array<{ from: string; onDisk: string[] }> = [];
      const reads: string[][] = [];
      const watching = {
        ...inner,
        get: async (s: string, k: string) => { reads.push(chainsOnDisk()); return inner.get(s, k); },
        set: async (s: string, k: string, v: string) => { seen.push({ from: JSON.parse(v).from, onDisk: chainsOnDisk() }); await inner.set(s, k, v); },
      } as unknown as CredentialStore;
      const logger = pruning();
      const w = writer(logger, { store: watching });
      await w.ready;
      await fill(logger, 1);
      const first = chainOf(logger);
      reads.length = 0;
      await fill(logger, 1);
      await settle();
      expect(seen).toEqual([{ from: chainOf(logger), onDisk: [first, chainOf(logger)] }]);
      expect(reads.length).toBeGreaterThanOrEqual(2);
      // Also at the look after the write, and when the write is done.
      expect(reads.every((onDisk) => onDisk.includes(first))).toBe(true);
      expect(chainsOnDisk()).toEqual([first, chainOf(logger)]);

      // The deletion follows a reading of the record that already begins after the chain.
      reads.length = 0;
      await w.flush();
      // The second reading is the look after the anchor moved on to the entry that says what was deleted.
      expect(reads).toEqual([[first, chainOf(logger)], [chainOf(logger)]]);
      expect(chainsOnDisk()).toEqual([chainOf(logger)]);
      expect(seen).toHaveLength(2);
      await w.stop();
    });

    it('a process that stops between the anchor and the deletion leaves more log than its anchor asks for, never less, and the next process prunes', async () => {
      // The store takes the write and then never answers again: the process is gone before it deletes anything.
      let written = false;
      const dying = {
        ...inner,
        get: (s: string, k: string) => (written ? new Promise<string | null>(() => {}) : inner.get(s, k)),
        set: async (s: string, k: string, v: string) => { await inner.set(s, k, v); written = true; },
      } as unknown as CredentialStore;
      const stopped = pruning();
      writer(stopped, { store: dying });
      await fill(stopped, 2);
      await settle();
      const [first, second] = chainsOnDisk();
      expect(chainsOnDisk()).toHaveLength(2);
      expect(await stored()).toMatchObject({ chains: { [second]: { seq: 1 } }, from: second });
      expect(await verify()).toMatchObject({ valid: true, chain: { entries: 2, missing: [] }, anchor: { status: 'matches', from: second } });

      // A process that keeps everything does not move the beginning back to the chain that is still there.
      const keeping = open();
      const k = writer(keeping);
      await k.ready;
      expect(k.isPaused()).toBe(false);
      await fill(keeping, 1);
      await k.stop();
      expect(await stored()).toMatchObject({ chains: { [chainOf(keeping)]: { seq: 1 } }, from: second });
      expect(chainsOnDisk()).toEqual([first, second, chainOf(keeping)]);

      // One that prunes removes what the first left.
      const next = pruning();
      const w = writer(next);
      await w.ready;
      await fill(next, 1);
      await settle();
      // Its first write found the record beginning at the second chain: the chain before that goes now, the rest at the next write.
      expect(chainsOnDisk()).toEqual([second, chainOf(keeping), chainOf(next)]);
      // The entry after its own says what its first deletion took; the next deletion adds a third.
      expect(await stored()).toMatchObject({ chains: { [chainOf(next)]: { seq: 2 } }, from: chainOf(next) });
      expect((await verify()).valid).toBe(true);
      await w.flush();
      expect(chainsOnDisk()).toEqual([chainOf(next)]);
      expect(await stored()).toMatchObject({ chains: { [chainOf(next)]: { seq: 3 } }, from: chainOf(next) });
      expect((await verify()).valid).toBe(true);
      await w.stop();
      expect(reports).toEqual([]);
    });

    it('a write before pruning that fails is reported, nothing is deleted, and it is tried again at the interval without a new entry', async () => {
      const logger = pruning();
      const w = writer(logger, { intervalSeconds: 0.05 });
      await w.ready;
      const set = vi.spyOn(inner, 'set').mockRejectedValueOnce(new Error('backend is down'));
      await fill(logger, 2);
      await settle();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatch(/^AUDIT FAILURE: could not write the audit anchor to the credential store: backend is down\. .*entries since the last anchor are not anchored yet/);
      expect(await stored()).toBeNull();
      expect(chainsOnDisk()).toHaveLength(2);
      expect((await verify()).valid).toBe(true);

      // The interval after: the record is written. The one after that: the chain goes.
      await settle(250);
      // The failed write, the one that says where the log begins, and the one for the entry that says what was deleted.
      expect(set).toHaveBeenCalledTimes(3);
      expect(await stored()).toMatchObject({ chains: { [chainOf(logger)]: { seq: 2 } }, from: chainOf(logger) });
      expect(chainsOnDisk()).toEqual([chainOf(logger)]);
      await w.stop();
    });

    it('while the store cannot be read nothing is deleted; the chains go at the write after the one that could write the anchor', async () => {
      const logger = pruning();
      const w = writer(logger);
      await w.ready;
      let down = true;
      vi.spyOn(inner, 'get').mockImplementation(async (...args: Parameters<MemoryStore['get']>) => {
        if (down) throw new Error('backend is down');
        return MemoryStore.prototype.get.apply(inner, args);
      });
      await fill(logger, 3);
      await settle();
      expect(chainsOnDisk()).toHaveLength(3);
      expect(store.sets).toBe(0);
      expect(reports.length).toBeGreaterThan(0);
      expect(reports.every((line) => line.startsWith('AUDIT FAILURE: could not read the audit anchor from the credential store: backend is down.'))).toBe(true);

      down = false;
      await w.flush();
      expect((await stored())!.from).toBe(chainOf(logger));
      expect(chainsOnDisk()).toHaveLength(3);
      await w.flush();
      expect(chainsOnDisk()).toEqual([chainOf(logger)]);
      expect((await stored())!.from).toBe(chainOf(logger));
      expect((await verify()).valid).toBe(true);
      await w.stop();
    });

    it('pruning in a process whose anchoring is paused writes nothing and deletes nothing', async () => {
      await put({ v: 2, chains: { [LATER]: { seq: 40, hash: HASH } } });
      const logger = pruning();
      const w = writer(logger);
      await w.ready;
      expect(w.isPaused()).toBe(true);
      await fill(logger, 4);
      await settle();
      await w.stop();
      expect(store.sets).toBe(0);
      expect(await stored()).toMatchObject({ chains: { [LATER]: { seq: 40 } } });
      expect(chainsOnDisk()).toHaveLength(4);
    });

    it('after stop, pruning is no longer listened to', async () => {
      const logger = pruning();
      const w = writer(logger);
      await w.ready;
      await w.stop();
      await fill(logger, 4);
      await settle();
      expect(store.sets).toBe(0);
    });

    it('the oldest chain deleted under a running process is not excused by that process\'s next anchor: only pruning moves `from`', async () => {
      const earlier = open();
      await fill(earlier, 2);
      const first = chainOf(earlier);
      const logger = open();
      const w = writer(logger);
      await w.ready;
      await fill(logger, 1);
      await w.flush();
      expect((await stored())!.from).toBe(first);

      fs.unlinkSync(fileOf(first));
      expect(await verify()).toMatchObject({ valid: false, anchor: { status: 'head_missing' } });

      await fill(logger, 1);
      await w.flush();
      await fill(logger, 1);
      await w.stop();
      expect(await stored()).toMatchObject({ chains: { [chainOf(logger)]: { seq: 3 } }, from: first });
      expect(await verify()).toMatchObject({ valid: false, chain: { missing: [first] }, anchor: { status: 'head_missing', from: first } });
    });

    it('a chain deleted before a pruning process starts is not excused when that process prunes nothing', async () => {
      const earlier = open({ maxLogSizeBytes: 1_000_000, maxArchives: 1 });
      await fill(earlier, 2);
      const e = writer(earlier);
      await e.stop();
      const first = chainOf(earlier);
      const second = open({ maxLogSizeBytes: 1_000_000, maxArchives: 1 });
      await fill(second, 1);
      const s = writer(second);
      await s.stop();
      expect(await stored()).toMatchObject({ chains: { [chainOf(second)]: { seq: 1 } }, from: first });

      fs.unlinkSync(fileOf(first));
      const logger = open({ maxLogSizeBytes: 1_000_000, maxArchives: 1 });
      const w = writer(logger);
      await w.ready;
      await fill(logger, 2);
      await w.stop();
      expect((await stored())!.from).toBe(first);
      expect((await verify()).anchor.status).toBe('head_missing');
    });

    it.fails('open: the oldest chain deleted just before a process prunes the chains after it is still reported as missing', async () => {
      const earlier = chainPerEntry();
      await fill(earlier, 3);
      const e = writer(earlier);
      await e.stop();
      const [first] = chainsOnDisk();
      expect((await stored())!.from).toBe(first);
      fs.unlinkSync(fileOf(first));
      expect((await verify()).valid).toBe(false);

      const logger = pruning();
      const w = writer(logger);
      await w.ready;
      await fill(logger, 1);
      await settle();
      await w.stop();
      // Only what this process pruned was pruned; the chain that went before it should still be reported.
      expect((await verify()).valid).toBe(false);
    });

    it('a chain another process pruned under its writer is not anchored again; the writer goes on in a new chain and `from` stays', async () => {
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logA = open();
      const a = writer(logA);
      await a.ready;
      await fill(logA, 2);
      await a.flush();
      const pruned = chainOf(logA);
      expect(await stored()).toMatchObject({ chains: { [pruned]: { seq: 2 } }, from: pruned });

      const logB = pruning();
      const b = writer(logB);
      await b.ready;
      await fill(logB, 1);
      await settle();
      expect(await stored()).toMatchObject({ chains: { [chainOf(logB)]: { seq: 1 } }, from: chainOf(logB) });
      expect(Object.keys((await stored())!.chains)).toEqual([chainOf(logB)]);
      expect(chainsOnDisk()).toEqual([pruned, chainOf(logB)]);
      await b.flush();
      expect(chainsOnDisk()).toEqual([chainOf(logB)]);

      await fill(logA, 1);
      expect(stderr.mock.calls.flat().join('\n')).toContain(`the audit file of this process (chain ${pruned}) is no longer in the audit directory`);
      expect(stderr.mock.calls.flat().join('\n')).not.toContain('AUDIT FAILURE');
      expect(chainOf(logA)).not.toBe(pruned);
      await a.flush();
      const anchor = (await stored())!;
      expect(anchor.chains[pruned]).toBeUndefined();
      expect(anchor.chains[chainOf(logA)]).toEqual(headOf(logA));
      expect(anchor.from).toBe(chainOf(logB));
      expect(await verify()).toMatchObject({ valid: true, chain: { missing: [pruned] }, anchor: { status: 'matches', unanchored: 0 } });
      await a.stop();
      await b.stop();
      expect(reports).toEqual([]);
    });
  });

  describe('several processes anchoring into one store', () => {
    it('each process behind its own cache: the record another process wrote is read from the backend, not from memory', async () => {
      // Two processes on one audit directory, as in daemons with a backend whose reads are cached for 15 minutes.
      const cacheA = new CachingStore(inner, 900);
      const cacheB = new CachingStore(store, 900);
      const logA = open();
      await fill(logA, 2);
      const a = writer(logA, { store: cacheA });
      await a.flush();
      // B starts and reads the record, with A at 2, into its cache, then writes an entry, which seals A at 2.
      const logB = open();
      const b = writer(logB, { store: cacheB });
      await b.ready;
      expect(store.gets).toBe(1);
      await fill(logB, 1);

      await fill(logA, 2);
      await a.flush();
      expect((await stored())!.chains).toEqual({ [chainOf(logA)]: headOf(logA) });

      // From the record it remembers, B would drop A's line as sealed and store its own alone. The store holds A at 4.
      await b.flush();
      expect(store.gets).toBe(3);
      expect(store.sets).toBe(1);
      expect((await stored())!.chains).toEqual({ [chainOf(logA)]: headOf(logA), [chainOf(logB)]: headOf(logB) });
      await a.stop();
      await b.stop();
      expect(await verify()).toMatchObject({ valid: true, anchor: { status: 'matches', unanchored: 0 } });
    });

    it('a process that reads the record late, after another wrote and anchored, is not taken to be behind its anchor', async () => {
      const logB = open();
      const get = vi.spyOn(inner, 'get').mockRejectedValueOnce(new Error('backend is down'));
      const b = writer(logB);
      await b.ready;
      expect(reports).toHaveLength(1);
      await fill(logB, 1);

      const logA = open();
      await fill(logA, 3);
      const a = writer(logA);
      await a.flush();
      expect((await stored())!.chains).toEqual({ [chainOf(logA)]: headOf(logA) });

      await b.flush();
      expect(get).toHaveBeenCalled();
      expect(b.isPaused()).toBe(false);
      expect(reports).toHaveLength(1);
      await fill(logB, 1);
      await b.stop();
      await a.stop();
      expect((await stored())!.chains).toEqual({ [chainOf(logA)]: headOf(logA), [chainOf(logB)]: headOf(logB) });
      expect((await stored())!.from).toBe(chainOf(logB));
    });

    /** One record, and a second way to it whose writes can be held back: a process with a slow vault tool. */
    const heldBack = () => {
      let gate: Promise<void> | null = null;
      let open = () => {};
      let waiting = 0;
      const slow = {
        get: (s: string, k: string) => inner.get(s, k),
        set: async (s: string, k: string, v: string) => {
          if (gate) {
            waiting++;
            await gate;
          }
          await inner.set(s, k, v);
        },
        delete: (s: string, k: string) => inner.delete(s, k),
        list: (s?: string) => inner.list(s),
        exists: (s: string, k: string) => inner.exists(s, k),
      } as CredentialStore;
      return {
        slow,
        hold() { gate = new Promise<void>((resolve) => { open = resolve; }); },
        release() { open(); gate = null; },
        /** Settles once a write is waiting behind the gate. */
        async held() { for (let i = 0; i < 200 && waiting === 0; i++) await settle(1); expect(waiting).toBe(1); },
      };
    };

    it('a record put back by a process that read it before `from` moved finds every chain still on disk: nothing is deleted on the strength of the write just made', async () => {
      // X: the chain of a process that ran before, anchored.
      const before = open();
      await fill(before, 2);
      await writer(before).stop();
      const x = chainOf(before);
      expect(await stored()).toMatchObject({ chains: { [x]: { seq: 2 } }, from: x });

      // C reads the record, with `from` at X, and its write is under way (a slow vault tool).
      const way = heldBack();
      const logC = open();
      const c = writer(logC, { store: way.slow });
      await c.ready;
      await fill(logC, 1);
      way.hold();
      const cWrite = c.flush();
      await way.held();

      // B begins a chain, is over what it keeps, and writes that the log begins at its own chain.
      const logB = pruning();
      const b = writer(logB);
      await b.ready;
      await fill(logB, 1);
      await settle();
      expect(await stored()).toMatchObject({ chains: { [chainOf(logB)]: { seq: 1 } }, from: chainOf(logB) });
      // Nothing is deleted by that write.
      expect(chainsOnDisk()).toEqual([x, chainOf(logC), chainOf(logB)]);

      // C's write lands, from its older reading: the record says the log begins at X again.
      way.release();
      await cWrite;
      expect((await stored())!.from).toBe(x);
      // X is there, so that is true, and no chain is reported missing.
      expect(chainsOnDisk()).toEqual([x, chainOf(logC), chainOf(logB)]);
      expect(await verify()).toMatchObject({ valid: true, chain: { valid: true, missing: [], entries: 4 }, anchor: { status: 'matches', from: x } });
      // A process that starts now is not behind its anchor.
      const starting = open();
      const s = writer(starting);
      await s.ready;
      expect(s.isPaused()).toBe(false);
      await s.stop();

      // B's next write finds the record at X, so it deletes nothing, and writes its beginning again.
      await b.flush();
      expect((await stored())!.from).toBe(chainOf(logB));
      expect(chainsOnDisk()).toEqual([x, chainOf(logC), chainOf(logB)]);
      expect((await verify()).valid).toBe(true);
      // Only the write after that, which reads the record beginning at B's chain, deletes.
      await b.flush();
      expect(chainsOnDisk()).toEqual([chainOf(logB)]);
      expect(await verify()).toMatchObject({ valid: true, anchor: { status: 'matches', from: chainOf(logB) } });
      await b.stop();
      await c.stop();
      expect(reports).toEqual([]);
    });

    it('a writer never stores a beginning earlier than one it stored before: an older `from` put back after its chains went is corrected at its next write', async () => {
      const before = open();
      await fill(before, 2);
      await writer(before).stop();
      const x = chainOf(before);

      const way = heldBack();
      const logC = open();
      const c = writer(logC, { store: way.slow });
      await c.ready;
      await fill(logC, 1);
      way.hold();
      const cWrite = c.flush();
      await way.held();

      // B moves `from` and, a write later, deletes, all while C's write is still held.
      const logB = pruning();
      const b = writer(logB);
      await b.ready;
      await fill(logB, 1);
      await settle();
      await b.flush();
      expect(chainsOnDisk()).toEqual([chainOf(logB)]);
      expect((await stored())!.from).toBe(chainOf(logB));

      way.release();
      await cWrite;
      expect((await stored())!.from).toBe(x);

      // B has nothing left to prune; an entry makes it write, and it does not take the stored `from` for its own.
      await fill(logB, 1);
      await b.flush();
      const anchor = (await stored())!;
      expect(anchor.from).toBe(chainOf(logB));
      expect(anchor.chains[chainOf(logB)]).toEqual(headOf(logB));
      expect(await verify()).toMatchObject({ valid: true, anchor: { status: 'matches', from: chainOf(logB) } });
      await b.stop();
      await c.stop();
    });

    it.fails('open: once an anchor write held back across two writes of the pruning process has landed, the log verifies before that process writes again', async () => {
      const before = open();
      await fill(before, 2);
      await writer(before).stop();
      const way = heldBack();
      const logC = open();
      const c = writer(logC, { store: way.slow });
      await c.ready;
      await fill(logC, 1);
      way.hold();
      const cWrite = c.flush();
      await way.held();
      const logB = pruning();
      const b = writer(logB);
      await b.ready;
      await fill(logB, 1);
      await settle();
      await b.flush();
      way.release();
      await cWrite;
      // Nothing was removed that pruning did not remove.
      const result = await verify();
      expect({ valid: result.valid, status: result.anchor.status }).toEqual({ valid: true, status: 'matches' });
    });

    it('a stored value that stopped being an anchor while the process ran is reported once and not overwritten', async () => {
      const logger = open();
      const w = writer(logger);
      await w.ready;
      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, 'replaced by something else');
      await fill(logger, 2);
      await w.flush();
      expect(w.isPaused()).toBe(true);
      expect(reports).toEqual([
        `AUDIT FAILURE: the value stored at ${RESERVED_SERVICE}/${AUDIT_ANCHOR_KEY} is not an audit anchor, so the audit log cannot be checked against it. No new anchor is written. Run: aquaman audit verify`,
      ]);
      await fill(logger, 1);
      await w.stop();
      expect(store.sets).toBe(0);
      expect(await inner.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY)).toBe('replaced by something else');
      expect(reports).toHaveLength(1);
    });

    it('a store that cannot be read just before a write is reported, nothing is written blind, and the write is tried again', async () => {
      const logger = open();
      const w = writer(logger, { intervalSeconds: 0.05 });
      await w.ready;
      const get = vi.spyOn(inner, 'get').mockRejectedValueOnce(new Error('backend is down'));
      await fill(logger, 2);
      await w.flush();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatch(/^AUDIT FAILURE: could not read the audit anchor from the credential store: backend is down\./);
      expect(store.sets).toBe(0);

      await settle(120);
      expect(get.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(await stored()).toMatchObject({ chains: { [chainOf(logger)]: { seq: 2 } }, from: chainOf(logger) });
      await w.stop();
    });
  });

  describe('stopping', () => {
    it('waits five seconds at most by default', () => {
      expect(DEFAULT_ANCHOR_STOP_TIMEOUT_MS).toBe(5000);
    });

    it.each([
      ['write', (s: MemoryStore) => { s.set = () => new Promise<void>(() => {}); }],
      ['read', (s: MemoryStore) => { s.get = () => new Promise<string | null>(() => {}); }],
    ])('a store whose %s never answers does not hold up the process: stop settles after the bound and says the last anchor was not written', async (_what, hang) => {
      const logger = open();
      const w = writer(logger, { stopTimeoutMs: 80 });
      await w.ready;
      await fill(logger, 3);
      hang(inner);

      const started = Date.now();
      await w.stop();
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(75);
      expect(took).toBeLessThan(2000);
      expect(reports).toEqual([
        'AUDIT FAILURE: the last audit anchor was not written: the credential store did not answer within 80 ms while stopping. ' +
        'Entries since the last anchor are not anchored until a process seals or anchors them. Run: aquaman audit verify',
      ]);
    });

    it('a store that answers in time is not reported, and the bound leaves no timer behind', async () => {
      vi.useFakeTimers();
      try {
        const logger = open();
        const w = writer(logger, { stopTimeoutMs: 60_000 });
        await w.ready;
        await fill(logger, 2);
        await w.stop();
        expect((await stored())!.chains[chainOf(logger)].seq).toBe(2);
        expect(reports).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('verifyAuditLog', () => {
    /** Three processes one after another, the last one anchored. */
    const three = async () => {
      const loggers = [open(), open(), open()];
      for (const logger of loggers) await fill(logger, 2);
      const w = writer(loggers[2]);
      await w.stop();
      return loggers.map(chainOf);
    };

    it('the oldest chain deleted: listed as missing without an anchor, a failure with one, with the fix and the anchor\'s `from`', async () => {
      const [first, second, third] = await three();
      const anchor = await inner.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
      expect(JSON.parse(anchor!)).toMatchObject({ chains: { [third]: { seq: 2 } }, from: first });
      fs.unlinkSync(fileOf(first));

      await inner.delete(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
      expect(await verify()).toMatchObject({ valid: true, chain: { valid: true, missing: [first], entries: 4 }, anchor: { status: 'not_anchored' } });

      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, anchor!);
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.chain).toMatchObject({ valid: true, missing: [first] });
      expect(result.anchor).toMatchObject({ status: 'head_missing', chains: 1, from: first });
      expect(result.anchor.message).toMatch(new RegExp(`^chain ${first} is missing: a later chain sealed it, and the anchor \\(written .*\\) says the log begins at chain ${first}$`));
      expect(result.anchor.unanchored).toBeUndefined();
      expect(result.fix).toContain('aquaman audit accept');
      expect(second).not.toBe(first);
    });

    it('a chain in the middle deleted is an error of the chains themselves, whatever the anchor says', async () => {
      const [first, second, third] = await three();
      fs.unlinkSync(fileOf(second));
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.chain.valid).toBe(false);
      expect(result.chain.errors).toEqual([`Chain ${third} seals chain ${second}, which is missing while older chains are still there`]);
      // An anchor that begins after it does not excuse it.
      await writeAuditAnchor(inner, { chains: (await stored())!.chains, from: third });
      expect((await verify()).valid).toBe(false);
      expect(first < second).toBe(true);
    });

    it('a difference that a serving process caused between the two reads is not reported: the second look decides', async () => {
      const serving = open();
      await fill(serving, 5);
      await writeAuditAnchor(inner, { chains: { [chainOf(serving)]: headOf(serving) }, from: chainOf(serving) });

      // The log has been read up to 5. Before the anchor is read, the process writes two entries and anchors them.
      const get = inner.get.bind(inner);
      let openedStore = 0;
      let reads = 0;
      inner.get = async (service, key) => {
        if (reads++ === 0) {
          await fill(serving, 2);
          await writeAuditAnchor(inner, { chains: { [chainOf(serving)]: headOf(serving) }, from: chainOf(serving) });
        }
        return get(service, key);
      };
      const result = await verifyAuditLog({ logger: open({ readOnly: true }), openStore: async () => { openedStore++; return inner; }, anchoring: true });
      expect(result.valid).toBe(true);
      expect(result.anchor).toMatchObject({ status: 'matches', unanchored: 0 });
      expect(result.chain.entries).toBe(7);
      expect(reads).toBe(2);
      expect(openedStore).toBe(1);
    });

    it('a difference that is still there at the second look is reported, and the store is opened once', async () => {
      const logger = open();
      await fill(logger, 3);
      await put({ v: 2, chains: { [chainOf(logger)]: { seq: 9, hash: HASH } } });
      let openedStore = 0;
      const result = await verifyAuditLog({ logger: open({ readOnly: true }), openStore: async () => { openedStore++; return store; }, anchoring: true });
      expect(result).toMatchObject({ valid: false, anchor: { status: 'truncated', chains: 1 } });
      expect(store.gets).toBe(2);
      expect(openedStore).toBe(1);
    });

    it('a matching anchor is read once', async () => {
      const logger = open();
      await fill(logger, 3);
      await writeAuditAnchor(inner, { chains: { [chainOf(logger)]: headOf(logger) }, from: chainOf(logger) });
      expect((await verify()).valid).toBe(true);
      expect(store.gets).toBe(1);
    });
  });

  describe('audit verify, printed', () => {
    const printed = async (from: CredentialStore = store): Promise<{ code: number; out: string }> => {
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); });
      const code = await auditVerifyCommand({}, { config: { audit: { enabled: true, logDir: dir } }, openStore: async () => from, proxyRunning: async () => false });
      vi.restoreAllMocks();
      return { code, out: out.join('\n') };
    };

    it('says that the anchor has the log begin after the chains that are gone, after pruning', async () => {
      const logger = pruning();
      const w = writer(logger);
      await w.ready;
      await fill(logger, 4);
      await w.stop();
      const { code, out } = await printed();
      expect(code).toBe(0);
      expect(out).toContain('Audit log integrity verified');
      expect(out).toContain('  Entries: 2');
      expect(out).toContain('  Chains: 1 (1 older chain is not on disk; the anchor says the log begins after them)');
      expect(out).toContain('  Anchor: the anchor matches the log (1 chain anchored)');
    });

    it('says so when nothing says where the log should begin, and lists a missing oldest chain as the failure when the anchor does', async () => {
      const earlier = open();
      await fill(earlier, 3);
      const logger = open();
      await fill(logger, 3);
      fs.unlinkSync(fileOf(chainOf(earlier)));

      // No anchor at all.
      const bare = await printed();
      expect(bare.code).toBe(0);
      expect(bare.out).toContain('  Entries: 3');
      expect(bare.out).toContain('  Chains: 1 (1 older chain is not on disk, and no anchor says whether they should be)');

      // An anchor without `from` is one for a log nothing was pruned from, so the missing chain fails.
      await writeAuditAnchor(inner, { chains: { [chainOf(logger)]: headOf(logger) } });
      const whole = await printed();
      expect(whole.code).toBe(1);
      expect(whole.out).toContain(`chain ${chainOf(earlier)} is missing: a later chain sealed it`);
      expect(whole.out).toContain('says the log begins with its first chain');

      // An anchor that says the log begins at the chain that is gone.
      await writeAuditAnchor(inner, { chains: { [chainOf(logger)]: headOf(logger) }, from: chainOf(earlier) });
      const failed = await printed();
      expect(failed.code).toBe(1);
      expect(failed.out).toContain('Audit log integrity FAILED');
      expect(failed.out).toContain(`  - Anchor: chain ${chainOf(earlier)} is missing: a later chain sealed it`);
      expect(failed.out).toContain('aquaman audit accept');
    });
  });

  describe('acceptAuditLog', () => {
    it('sets `from` to the oldest chain that is on disk, and holds the one chain that records the reset', async () => {
      const earlier = open();
      await fill(earlier, 3);
      const logger = open();
      await fill(logger, 3);
      await writeAuditAnchor(inner, { chains: { [chainOf(logger)]: headOf(logger) }, from: chainOf(earlier) });
      fs.unlinkSync(fileOf(chainOf(earlier)));
      expect((await verify()).anchor.status).toBe('head_missing');

      const accepting = open({ selfPrune: false });
      expect(await acceptAuditLog({ logger: accepting, store })).toEqual({ accepted: true, hadAnchor: true, chain: chainOf(accepting) });
      expect(await stored()).toMatchObject({ chains: { [chainOf(accepting)]: { seq: 1 } }, from: chainOf(logger) });
      expect(Object.keys((await stored())!.chains)).toEqual([chainOf(accepting)]);
      expect(await verify()).toMatchObject({ valid: true, chain: { missing: [chainOf(earlier)] }, anchor: { status: 'matches', from: chainOf(logger), unanchored: 0 } });
    });

    it('on an empty log, `from` is the chain that records the reset', async () => {
      await put({ v: 2, chains: { [GONE]: { seq: 6, hash: HASH } }, from: GONE });
      const accepting = open({ selfPrune: false });
      expect(await acceptAuditLog({ logger: accepting, store })).toEqual({ accepted: true, hadAnchor: true, chain: chainOf(accepting) });
      expect(await stored()).toMatchObject({ chains: { [chainOf(accepting)]: { seq: 1 } }, from: chainOf(accepting) });
      expect((await verify()).valid).toBe(true);
    });

    it('with the earlier log still on disk, the reset seals it and the anchor has no `from`', async () => {
      const last = legacyLog(6, 4);
      await put({ v: 1, seq: 6, hash: last.hash, from: 1 });
      expect((await verify()).anchor.status).toBe('head_missing');
      const accepting = open({ selfPrune: false });
      expect(await acceptAuditLog({ logger: accepting, store })).toMatchObject({ accepted: true, hadAnchor: true });
      const anchor = (await stored())!;
      expect(anchor.chains).toEqual({ [chainOf(accepting)]: headOf(accepting) });
      expect('from' in anchor).toBe(false);
      expect(entriesOfFile(fileOf(chainOf(accepting)))[0].chain.seals).toEqual({ legacy: { seq: 6, hash: last.hash, from: 4 } });
      expect(await verify()).toMatchObject({ valid: true, anchor: { status: 'matches', unanchored: 0 } });
    });
  });

  describe('anchoring switched off (`intervalSeconds: 0`)', () => {
    const small = () => open({ maxLogSizeBytes: 600, maxArchives: 2 });

    it('with an anchor still in the store: pruning tells it where the log begins first, no line is added, and audit verify does not report a missing head', async () => {
      // Anchored once, while it was on.
      const first = small();
      const on = writer(first, { intervalSeconds: 60 });
      await on.ready;
      await fill(first, 3);
      await on.stop();
      const began = chainsOnDisk()[0];
      expect((await stored())!.from).toBe(began);

      // Switched off, and the log goes on until chains are pruned.
      const seen: Array<{ from: string; oldestOnDisk: string }> = [];
      const watching = { ...inner, get: inner.get.bind(inner), set: async (s: string, k: string, v: string) => { seen.push({ from: JSON.parse(v).from, oldestOnDisk: chainsOnDisk()[0] }); await inner.set(s, k, v); } } as unknown as CredentialStore;
      const logger = small();
      const off = writer(logger, { store: watching, intervalSeconds: 0 });
      await fill(logger, 30);
      await settle();
      await off.stop();

      const anchor = (await stored())!;
      expect(anchor.from! > began).toBe(true);
      expect(anchor.from).toBe(chainsOnDisk()[0]);
      // Nothing of the log that was written with anchoring off is anchored, and the pruned chain's line is gone.
      expect(anchor.chains).toEqual({});
      // Each write came before its deletion: what it says is gone was still there.
      expect(seen.length).toBeGreaterThan(0);
      for (const write of seen) expect(write.oldestOnDisk < write.from).toBe(true);
      expect(chainsOnDisk().length).toBeLessThan(10);
      expect(reports).toEqual([]);

      const report = await verify(store, false);
      expect(report).toMatchObject({ valid: true, chain: { valid: true }, anchor: { status: 'matches', from: anchor.from } });
    });

    it('with no anchor in the store: none is made, and chains are pruned all the same', async () => {
      const logger = small();
      const off = writer(logger, { intervalSeconds: 0 });
      await off.ready;
      await fill(logger, 30);
      await settle();
      await off.stop();
      expect(store.sets).toBe(0);
      expect(await stored()).toBeNull();
      expect(chainsOnDisk().length).toBeLessThan(10);
      expect(logger.ownChains().length).toBeGreaterThan(10);
      expect(reports).toEqual([]);
      const report = await verify(store, false);
      expect(report).toMatchObject({ valid: true, anchor: { status: 'off' } });
      expect(report.chain.missing).toHaveLength(1);
    });

    it('with an anchor in the store and the store unreadable: nothing is deleted', async () => {
      const first = small();
      const on = writer(first, { intervalSeconds: 60 });
      await fill(first, 3);
      await on.stop();
      vi.spyOn(inner, 'get').mockRejectedValue(new Error('backend is down'));
      const logger = small();
      const off = writer(logger, { intervalSeconds: 0 });
      await fill(logger, 30);
      await settle();
      expect(chainsOnDisk().length).toBeGreaterThan(10);
      expect(reports.length).toBeGreaterThan(0);
      expect(reports[0]).toContain('could not read the audit anchor from the credential store: backend is down. Requests are still served and logged. It is tried again when the next chain begins.');
      await off.stop();
    });
  });
});
