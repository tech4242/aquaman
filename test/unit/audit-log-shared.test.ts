/**
 * One audit directory, several loggers: every writer has a chain file of its
 * own, so nothing is shared between them. What a reader may do to the log
 * (nothing), that two writers never write one file and both chains verify,
 * what a seal in a later chain shows about an earlier one, which names in
 * the directory are read at all, and what a writer does when its file is
 * gone or a write fails.
 *
 * Two `AuditLogger` objects on one directory stand in for two processes; the
 * same thing with real processes is test/e2e/audit-log-processes.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogger, computeChainedHash } from 'aquaman-core';
import { chainFilesOf, entriesOfFile, auditEntriesOf } from '../helpers/audit-log.js';

const GENESIS = '0'.repeat(64);
const access = { service: 'github', operation: 'use' as const, success: true };

describe('one audit directory, several loggers', () => {
  let dir: string;
  let errors: ReturnType<typeof vi.spyOn>;
  const chainFile = (id: string) => path.join(dir, 'chains', `${id}.jsonl`);
  const read = (id: string): any[] => entriesOfFile(chainFile(id));
  const write = (id: string, entries: any[]) => fs.writeFileSync(chainFile(id), entries.map((e) => JSON.stringify(e) + '\n').join(''));
  const ids = () => chainFilesOf(dir).map((file) => path.basename(file, '.jsonl'));
  const log = (logger: AuditLogger, session = 's') => logger.logCredentialAccess(session, 'agent', access);
  const reported = () => errors.mock.calls.map((c) => String(c[0]));
  const reader = () => new AuditLogger({ logDir: dir, readOnly: true });
  const verify = () => reader().verifyChain();
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function fill(logger: AuditLogger, count: number, session = 's'): Promise<any[]> {
    const out: any[] = [];
    for (let i = 0; i < count; i++) out.push(await log(logger, session));
    return out;
  }

  /** Entries hashed and linked as a logger would have written them, as chain `id`. */
  function rechain(id: string, entries: any[], seals?: Record<string, { seq: number; hash: string }>): any[] {
    let previous = GENESIS;
    return entries.map((entry, i) => {
      const { chain: _chain, ...rest } = entry;
      const relinked: any = { ...rest, seq: i + 1, ...(i === 0 ? { chain: { id, ...(seals ? { seals } : {}) } } : {}), previousHash: previous };
      relinked.hash = computeChainedHash(JSON.stringify({ ...relinked, hash: undefined }), previous);
      previous = relinked.hash;
      return relinked;
    });
  }

  /** Every name under the audit directory, with its bytes (a link with where it points). */
  function snapshot(root = dir): Record<string, string> {
    const out: Record<string, string> = {};
    if (!fs.existsSync(root)) return out;
    const walk = (at: string) => {
      for (const name of fs.readdirSync(at).sort()) {
        const full = path.join(at, name);
        const rel = path.relative(root, full);
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) {
          out[rel + '/'] = '';
          walk(full);
        } else if (stat.isSymbolicLink()) {
          out[rel] = `-> ${fs.readlinkSync(full)}`;
        } else if (stat.isFile()) {
          out[rel] = `${stat.mtimeMs} ${fs.readFileSync(full).toString('base64')}`;
        } else {
          out[rel] = 'not a file';
        }
      }
    };
    walk(root);
    return out;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-shared-'));
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('a reader changes nothing', () => {
    it('opened on a directory that does not exist, it creates none and reports an empty log', async () => {
      const missing = path.join(dir, 'not-there');
      const r = new AuditLogger({ logDir: missing, readOnly: true });
      await r.initialize();
      expect(await r.verifyChain()).toEqual({ valid: true, errors: [], entries: 0, chains: [], missing: [] });
      expect(await r.tail(5)).toEqual([]);
      expect(await r.getEntries()).toEqual([]);
      expect(await r.hashAt('legacy', 1)).toBeNull();
      expect(r.headOf('legacy')).toBeNull();
      expect(r.listChains()).toEqual([]);
      expect(r.sealedByOwn()).toEqual(new Map());
      expect(r.getPosition()).toEqual({ chain: null, lastSeq: 0, lastHash: GENESIS });
      expect(fs.existsSync(missing)).toBe(false);
    });

    it('beside chains, an unfinished line and what an earlier version left, every read leaves each byte, name and time as it was', async () => {
      const a = new AuditLogger({ logDir: dir });
      const b = new AuditLogger({ logDir: dir });
      await fill(a, 4);
      await fill(b, 3);
      fs.appendFileSync(chainFile(a.getPosition().chain!), '{"id":"a writer in mid-append');
      // An entry an earlier version left in its write-ahead file, its lock and its log.
      fs.writeFileSync(path.join(dir, 'current.wal'), '{"left":"by a writer in mid-append"}\n');
      fs.writeFileSync(path.join(dir, 'write.lock'), JSON.stringify({ pid: 1 }));
      fs.writeFileSync(path.join(dir, 'current.jsonl'), '');
      const before = snapshot();

      const r = reader();
      await r.initialize();
      expect(await r.verifyChain()).toMatchObject({ valid: true, entries: 7 });
      expect(await r.verifyIntegrity()).toEqual({ valid: true, errors: [] });
      expect(await r.hashAt(a.getPosition().chain!, 2)).toMatch(/^[0-9a-f]{64}$/);
      expect(r.headOf(b.getPosition().chain!)?.seq).toBe(3);
      expect(await r.tail(2)).toHaveLength(2);
      expect(await r.getEntries()).toHaveLength(7);
      expect(r.listChains()).toHaveLength(3);
      expect(r.pruneCandidates()).toEqual([]);
      expect(r.sealedByOwn()).toEqual(new Map());
      expect(r.endChain()).toBeNull();
      r.close();
      expect(snapshot()).toEqual(before);
    });

    it('refuses to write or delete, and says which logger it is', async () => {
      await fill(new AuditLogger({ logDir: dir }), 1);
      const before = snapshot();
      const r = reader();
      await expect(log(r)).rejects.toThrow('opened for reading only');
      await expect(r.logToolCall('s', 'a', 'tool', {})).rejects.toThrow('opened for reading only');
      await expect(r.logToolResult('s', 'a', 'id', {})).rejects.toThrow('opened for reading only');
      expect(() => r.removeChains(ids())).toThrow('opened for reading only');
      expect(r.getPosition().chain).toBeNull();
      expect(snapshot()).toEqual(before);
    });

    it('reading through a logger that may write, before it has written, creates nothing either', async () => {
      await fill(new AuditLogger({ logDir: dir }), 2);
      const before = snapshot();
      const idle = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 1 });
      await idle.initialize();
      expect((await idle.verifyChain()).valid).toBe(true);
      expect(await idle.getEntries()).toHaveLength(2);
      expect(idle.pruneCandidates()).toEqual([]);
      idle.close();
      expect(snapshot()).toEqual(before);
    });

    it('a result with errors is read again when the files changed during the read, and taken when they did not', async () => {
      // A reader that read chain A before its writer's third entry and chain
      // B, which seals that entry, after it: the seal is ahead of what it read.
      const a = new AuditLogger({ logDir: dir });
      await fill(a, 3);
      const idA = a.getPosition().chain!;
      await fill(new AuditLogger({ logDir: dir }), 1);
      const whole = fs.readFileSync(chainFile(idA), 'utf-8');
      const lines = whole.trimEnd().split('\n');
      const behind = lines.slice(0, 2).join('\n') + '\n';
      fs.writeFileSync(chainFile(idA), behind);

      const r = reader();
      const mark = vi.spyOn(r as any, 'filesMark');
      const original = mark.getMockImplementation() ?? (AuditLogger.prototype as any).filesMark;

      // The third entry lands while the first read is under way.
      mark.mockImplementationOnce(function (this: AuditLogger) {
        fs.writeFileSync(chainFile(idA), whole);
        return original.call(this);
      });
      expect(await r.verifyChain()).toMatchObject({ valid: true, entries: 4 });
      expect(mark).toHaveBeenCalledTimes(1);

      // Nothing changed during the read: the errors are the log's own, after one more look.
      fs.writeFileSync(chainFile(idA), behind);
      mark.mockClear();
      const result = await r.verifyChain();
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([expect.stringMatching(new RegExp(`^Chain ${idA} is not what chain \\S+ sealed: at sequence 3 it has no entry$`))]);
      expect(mark).toHaveBeenCalledTimes(2);

      // A log that changes during every read is reported after the third.
      mark.mockClear();
      let n = 0;
      mark.mockImplementation(function (this: AuditLogger) {
        fs.appendFileSync(chainFile(idA), `not an entry ${n++}\n`);
        return original.call(this);
      });
      expect((await r.verifyChain()).valid).toBe(false);
      expect(mark).toHaveBeenCalledTimes(6);
    });
  });

  describe('two writers never share a file', () => {
    it('writes that interleave go each to its writer\'s own chain, numbered from 1, and both chains verify', async () => {
      const a = new AuditLogger({ logDir: dir });
      const b = new AuditLogger({ logDir: dir });
      await a.initialize();
      await b.initialize();
      const written = { a: [] as any[], b: [] as any[] };
      for (let i = 0; i < 6; i++) {
        written.a.push(await log(a, 'from-a'));
        written.b.push(await log(b, 'from-b'));
      }
      const [idA, idB] = [a.getPosition().chain!, b.getPosition().chain!];
      expect(idA).not.toBe(idB);
      expect(ids()).toEqual([idA, idB].sort());
      expect(read(idA)).toEqual(JSON.parse(JSON.stringify(written.a)));
      expect(read(idB)).toEqual(JSON.parse(JSON.stringify(written.b)));
      expect(read(idA).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(read(idB).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      for (let i = 1; i < 6; i++) {
        expect(written.a[i].previousHash).toBe(written.a[i - 1].hash);
        expect(written.b[i].previousHash).toBe(written.b[i - 1].hash);
      }
      expect(a.getPosition()).toEqual({ chain: idA, lastSeq: 6, lastHash: written.a[5].hash });
      expect(b.getPosition()).toEqual({ chain: idB, lastSeq: 6, lastHash: written.b[5].hash });
      const result = await verify();
      expect(result).toMatchObject({ valid: true, errors: [], entries: 12, missing: [] });
      expect(result.chains.map((c) => c.entries)).toEqual([6, 6]);
    });

    it('writes started at the same moment by both are each written once, in the chain of the logger that wrote them', async () => {
      const a = new AuditLogger({ logDir: dir });
      const b = new AuditLogger({ logDir: dir });
      const all = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? log(a, 'from-a') : log(b, 'from-b'))));
      expect(ids()).toHaveLength(2);
      for (const [logger, session] of [[a, 'from-a'], [b, 'from-b']] as const) {
        const lines = read(logger.getPosition().chain!);
        expect(lines.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect(new Set(lines.map((e) => e.sessionId))).toEqual(new Set([session]));
      }
      const onDisk = auditEntriesOf(dir).map((e) => e.id).sort();
      expect(onDisk).toEqual(all.map((e) => e!.id).sort());
      expect(await verify()).toMatchObject({ valid: true, entries: 40 });
    });

    it('two loggers that begin in the same millisecond get two files', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
      const loggers = Array.from({ length: 8 }, () => new AuditLogger({ logDir: dir }));
      await Promise.all(loggers.map((logger) => log(logger)));
      const made = loggers.map((logger) => logger.getPosition().chain!);
      expect(new Set(made).size).toBe(8);
      expect(ids()).toEqual(made);
      for (const id of made) expect(read(id).map((e) => e.seq)).toEqual([1]);
      expect(await verify()).toMatchObject({ valid: true, entries: 8 });
    });

    it('a chain that begins beside others seals where each of them stood, and goes on beside them', async () => {
      const a = new AuditLogger({ logDir: dir });
      const [, a2] = await fill(a, 2);
      const b = new AuditLogger({ logDir: dir });
      const [b1] = await fill(b, 1);
      expect(b1.chain.seals).toEqual({ [a.getPosition().chain!]: { seq: 2, hash: a2.hash } });
      // Both go on; what was sealed is still there under the entries that followed.
      await fill(a, 3);
      await fill(b, 3);
      const result = await verify();
      expect(result).toMatchObject({ valid: true, entries: 9, missing: [] });
      expect(await reader().hashAt(a.getPosition().chain!, 2)).toBe(a2.hash);
    });

    it('one writer deleting old chains may delete an older chain another writer still writes: that writer goes on in a new chain, and neither writes into the other\'s file', async () => {
      const steady = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(steady, 2, 'steady');
      const first = steady.getPosition().chain!;
      // Every entry of the busy writer fills its file, and it keeps two bytes of log.
      const busy = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 1 });
      await fill(busy, 6, 'busy');
      expect(ids()).toEqual([busy.getPosition().chain!]);
      expect(reported()).toEqual([]);

      const more = await fill(steady, 2, 'steady');
      expect(more.map((e) => e.seq)).toEqual([1, 2]);
      expect(steady.ownChains()).toEqual([first, steady.getPosition().chain!]);
      expect(reported()).toEqual([expect.stringContaining(`chain ${first}) is no longer in the audit directory`)]);
      expect(ids()).toEqual([busy.getPosition().chain!, steady.getPosition().chain!]);
      // The busy writer's entry, and its own note of what it deleted.
      expect(read(busy.getPosition().chain!).map((e) => e.sessionId)).toEqual(['busy', 'system']);
      expect(read(steady.getPosition().chain!).map((e) => e.sessionId)).toEqual(['steady', 'steady']);
      expect(await verify()).toMatchObject({ valid: true, entries: 4 });
    });

    it('entries of all chains are listed in the order of their times, and entries of one chain keep their order', async () => {
      const a = new AuditLogger({ logDir: dir });
      const b = new AuditLogger({ logDir: dir });
      const order: string[] = [];
      for (const logger of [a, b, b, a, b, a]) {
        order.push((await log(logger))!.id);
        await pause(4);
      }
      const r = reader();
      expect((await r.getEntries()).map((e) => e.id)).toEqual(order);
      expect((await r.tail(2)).map((e) => e.id)).toEqual(order.slice(-2));
      expect((await r.getEntries({ offset: 1, limit: 3 })).map((e) => e.id)).toEqual(order.slice(1, 4));

      // A chain whose clock went back between two entries: the later entry is still listed after the earlier.
      const idA = a.getPosition().chain!;
      const lines = read(idA);
      lines[2].timestamp = new Date(0).toISOString();
      write(idA, rechain(idA, lines));
      const listed = (await r.getEntries()).map((e) => e.id);
      expect(listed.indexOf(lines[2].id)).toBeGreaterThan(listed.indexOf(lines[1].id));
      // It is listed at the time of the entry before it in its chain, which was before the other chain's last.
      expect(listed).toEqual([order[0], order[1], order[2], order[3], order[5], order[4]]);
    });
  });

  describe('a chain that a later chain sealed', () => {
    /** Chain A of three entries, then chain B, which seals A at its third entry, and two more entries in B. */
    async function sealed(): Promise<{ a: string; b: string; writerA: AuditLogger }> {
      const writerA = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(writerA, 3);
      const writerB = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(writerB, 3);
      return { a: writerA.getPosition().chain!, b: writerB.getPosition().chain!, writerA };
    }

    it.each([
      ['an entry of it edited', (a: string) => {
        const lines = read(a);
        lines[1].sessionId = 'forged';
        write(a, lines);
      }, (a: string) => new RegExp(`^Chain ${a} entry 1: hash mismatch`)],
      ['an entry of it edited and everything after it hashed again', (a: string) => {
        const lines = read(a);
        lines[1].sessionId = 'forged';
        write(a, rechain(a, lines));
      }, (a: string, b: string) => new RegExp(`^Chain ${a} is not what chain ${b} sealed: at sequence 3 it has hash [0-9a-f]{64}, not [0-9a-f]{64}$`)],
      ['its last entry removed', (a: string) => {
        write(a, read(a).slice(0, 2));
      }, (a: string, b: string) => new RegExp(`^Chain ${a} is not what chain ${b} sealed: at sequence 3 it has no entry$`)],
      ['its last entry cut in the middle of the line', (a: string) => {
        const text = fs.readFileSync(chainFile(a), 'utf-8');
        fs.writeFileSync(chainFile(a), text.slice(0, text.length - 40));
      }, (a: string, b: string) => new RegExp(`^Chain ${a} is not what chain ${b} sealed: at sequence 3 it has no entry$`)],
      ['emptied', (a: string) => {
        fs.writeFileSync(chainFile(a), '');
      }, (a: string, b: string) => new RegExp(`^Chain ${a} is not what chain ${b} sealed: at sequence 3 it has no entry$`)],
      ['an entry in the middle removed and the rest hashed again', (a: string) => {
        const lines = read(a);
        write(a, rechain(a, [lines[0], lines[2]]));
      }, (a: string, b: string) => new RegExp(`^Chain ${a} is not what chain ${b} sealed: at sequence 3 it has no entry$`)],
      ['its beginning removed', (a: string) => {
        write(a, read(a).slice(1));
      }, (a: string) => new RegExp(`^Chain ${a} begins at sequence 2, not at 1$`)],
      ['rebuilt with other entries, as many as before', (a: string) => {
        write(a, rechain(a, read(a).map((e) => ({ ...e, sessionId: 'rebuilt' }))));
      }, (a: string, b: string) => new RegExp(`^Chain ${a} is not what chain ${b} sealed: at sequence 3 it has hash`)],
      ['replaced by another chain\'s file under its name', (a: string, b: string) => {
        fs.copyFileSync(chainFile(b), chainFile(a));
      }, (a: string, b: string) => new RegExp(`^Chain ${a}: its first entry names chain "${b}"$`)],
    ])('is found changed: %s', async (_name, change, error) => {
      const { a, b } = await sealed();
      expect((await verify()).valid).toBe(true);
      change(a, b);
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.errors.filter((e) => error(a, b).test(e))).toHaveLength(1);
      // The same through the earlier name.
      expect((await reader().verifyIntegrity()).valid).toBe(false);
    });

    it('the seal itself cannot be taken out of the later chain without its hash showing it', async () => {
      const { a, b } = await sealed();
      const lines = read(b);
      delete lines[0].chain.seals;
      write(b, lines);
      write(a, read(a).slice(0, 1));
      expect((await verify()).errors).toEqual([expect.stringMatching(new RegExp(`^Chain ${b} entry 0: hash mismatch`))]);
    });

    it('entries its writer added after the seal are no change to it', async () => {
      const { a, writerA } = await sealed();
      await fill(writerA, 2);
      expect(read(a)).toHaveLength(5);
      expect(await verify()).toMatchObject({ valid: true, entries: 8, missing: [] });
    });

    it('deleted when it is the oldest chain, it is named as missing and the log still verifies: that is also what pruning leaves', async () => {
      const { a } = await sealed();
      fs.rmSync(chainFile(a));
      const result = await verify();
      expect(result).toMatchObject({ valid: true, errors: [], entries: 3, missing: [a] });
    });

    it.each(['a link to a copy of it', 'a directory', 'a pipe'])('replaced by %s under its name, it counts as not there', async (kind) => {
      const { a } = await sealed();
      const copy = path.join(dir, 'copy-of-a.jsonl');
      fs.renameSync(chainFile(a), copy);
      if (kind === 'a directory') fs.mkdirSync(chainFile(a));
      else if (kind === 'a pipe') expect(spawnSync('mkfifo', [chainFile(a)]).status).toBe(0);
      else fs.symlinkSync(copy, chainFile(a));
      const started = Date.now();
      const result = await verify();
      expect(Date.now() - started).toBeLessThan(1500);
      expect(result).toMatchObject({ valid: true, entries: 3, missing: [a] });
      expect(await reader().getEntries()).toHaveLength(3);
      expect(reader().headOf(a)).toBeNull();
    });

    it('a hole: a chain deleted while an older one is still there is an error, not pruning', async () => {
      const a = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(a, 2);
      const b = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(b, 2);
      const c = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(c, 2);
      const [idA, idB, idC] = [a, b, c].map((logger) => logger.getPosition().chain!);
      fs.rmSync(chainFile(idB));
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([`Chain ${idC} seals chain ${idB}, which is missing while older chains are still there`]);
      expect(result.missing).toEqual([]);

      // With the older one gone as well, what is missing is everything before a chain: named, and no error.
      fs.rmSync(chainFile(idA));
      expect(await verify()).toMatchObject({ valid: true, missing: [idB] });
    });

    it('a hole among several: every chain that is gone from between others is reported', async () => {
      const made: string[] = [];
      for (let i = 0; i < 5; i++) {
        const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
        await fill(logger, 1);
        made.push(logger.getPosition().chain!);
      }
      fs.rmSync(chainFile(made[1]));
      fs.rmSync(chainFile(made[3]));
      expect((await verify()).errors).toEqual([
        `Chain ${made[2]} seals chain ${made[1]}, which is missing while older chains are still there`,
        `Chain ${made[4]} seals chain ${made[3]}, which is missing while older chains are still there`,
      ]);
    });

    it.fails('open: entries appended to the newest chain outside its writer, with the right numbers, links and hashes, fail verification', async () => {
      const { b } = await sealed();
      const lines = read(b);
      write(b, rechain(b, [...lines, { ...lines[2], id: 'forged', sessionId: 'forged' }], lines[0].chain.seals));
      expect((await verify()).valid).toBe(false);
    });

    it.fails('open: a chain file no logger wrote, hashed as a logger would, fails verification', async () => {
      const { b } = await sealed();
      const forged = b.replace(/-[0-9a-f]{8}$/, '-0badc0de');
      write(forged, rechain(forged, read(b).map((e) => ({ ...e, sessionId: 'forged' }))));
      expect((await verify()).valid).toBe(false);
    });

    it.fails('open: entries a writer added after the last seal of its chain are reported when they are removed', async () => {
      const { a, writerA } = await sealed();
      await fill(writerA, 2);
      write(a, read(a).slice(0, 3));
      expect((await verify()).valid).toBe(false);
    });

    it.fails('open: the newest chain, which nothing seals, is reported when it is deleted', async () => {
      const { b } = await sealed();
      fs.rmSync(chainFile(b));
      const result = await verify();
      expect(result.valid && result.entries === 3 ? 'unseen' : 'seen').toBe('seen');
    });
  });

  describe('names in the directory that are not plain files', () => {
    // A pipe under a chain's name would hold an ordinary open for good, and
    // with it the whole process; a link would have another file read or written.
    const planted = '2026-01-01T00-00-00-000Z-0badc0de';
    function plant(kind: string, outside: string): void {
      fs.mkdirSync(path.join(dir, 'chains'), { recursive: true });
      if (kind === 'a link to a chain file elsewhere') fs.symlinkSync(outside, chainFile(planted));
      else if (kind === 'a link to nothing') fs.symlinkSync(path.join(dir, 'nowhere'), chainFile(planted));
      else if (kind === 'a pipe') expect(spawnSync('mkfifo', [chainFile(planted)]).status).toBe(0);
      else fs.mkdirSync(chainFile(planted));
    }

    it.each(['a link to a chain file elsewhere', 'a link to nothing', 'a pipe', 'a directory'])('%s with a chain\'s name is not read, not sealed and not written, and holds nobody', async (kind) => {
      // A whole, valid chain under that id, kept outside the audit directory.
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-shared-else-'));
      try {
        const source = new AuditLogger({ logDir: elsewhere });
        await fill(source, 2);
        const outside = path.join(elsewhere, 'outside.jsonl');
        fs.writeFileSync(outside, rechain(planted, entriesOfFile(chainFilesOf(elsewhere)[0])).map((e) => JSON.stringify(e) + '\n').join(''));
        const outsideBefore = fs.readFileSync(outside, 'utf-8');
        plant(kind, outside);

        const started = Date.now();
        const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 0 });
        const [first, second] = await fill(logger, 2);
        const r = reader();
        expect(r.listChains().map((chain) => chain.id)).toEqual(logger.ownChains());
        expect(r.headOf(planted)).toBeNull();
        expect(await r.hashAt(planted, 1)).toBeNull();
        expect(await r.getEntries()).toHaveLength(2);
        expect(await r.tail(5)).toHaveLength(2);
        const result = await r.verifyChain();
        expect(result).toMatchObject({ valid: true, entries: 2, missing: [] });
        expect(result.chains.map((chain) => chain.id)).toEqual(logger.ownChains());
        expect(Date.now() - started).toBeLessThan(1500);

        expect(first.chain.seals).toBeUndefined();
        expect(Object.keys(second.chain.seals)).toEqual([logger.ownChains()[0]]);
        // The ids that follow do not start from the planted name's time either way round: they are after it.
        expect(logger.ownChains().every((id) => id > planted)).toBe(true);
        expect(fs.readFileSync(outside, 'utf-8')).toBe(outsideBefore);
        expect(fs.lstatSync(chainFile(planted), { throwIfNoEntry: false })).toBeDefined();
        expect(fs.existsSync(path.join(dir, 'nowhere'))).toBe(false);
      } finally {
        fs.rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it.each(['a plain file', 'a pipe', 'a link to a file'])('%s where the chains directory belongs fails the write at once, and readers see an empty log', async (kind) => {
      const target = path.join(dir, 'chains');
      if (kind === 'a plain file') fs.writeFileSync(target, 'in the way');
      else if (kind === 'a pipe') expect(spawnSync('mkfifo', [target]).status).toBe(0);
      else {
        fs.writeFileSync(path.join(dir, 'elsewhere'), '');
        fs.symlinkSync(path.join(dir, 'elsewhere'), target);
      }
      const logger = new AuditLogger({ logDir: dir });
      const started = Date.now();
      await expect(log(logger)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1500);
      expect(logger.getPosition()).toEqual({ chain: null, lastSeq: 0, lastHash: GENESIS });
      expect(logger.getStats().entryCount).toBe(0);
      expect(await verify()).toMatchObject({ valid: true, entries: 0, chains: [] });
      expect(await reader().getEntries()).toEqual([]);

      // Once it is out of the way the same logger writes.
      fs.rmSync(target);
      expect((await log(logger))!.seq).toBe(1);
      expect(await verify()).toMatchObject({ valid: true, entries: 1 });
    });

    it('files in the chains directory under other names are no chains', async () => {
      await fill(new AuditLogger({ logDir: dir }), 2);
      const [real] = ids();
      const text = fs.readFileSync(chainFile(real), 'utf-8');
      for (const name of ['notes.jsonl', `${real}.jsonl.bak`, `${real.toUpperCase()}.jsonl`, `${real.slice(0, -1)}.jsonl`, `${real}0.jsonl`, `x${real}.jsonl`, `${real.replace(/-[0-9a-f]{8}$/, '-0BADC0DE')}.jsonl`]) {
        fs.writeFileSync(path.join(dir, 'chains', name), text);
      }
      const r = reader();
      // On a file system that does not tell upper from lower case the upper-case name is the chain's own file.
      expect(r.listChains().map((chain) => chain.id)).toEqual([real]);
      expect(await r.verifyChain()).toMatchObject({ valid: true, entries: 2 });
      expect(await r.getEntries()).toHaveLength(2);
    });
  });

  describe('a last line that is not finished', () => {
    const accessOf = (service: string) => ({ service, operation: 'read' as const, success: true });

    it('is not an entry yet: the whole ones are listed, the chain verifies and says it ends in part of a line', async () => {
      const writer = new AuditLogger({ logDir: dir });
      await writer.logCredentialAccess('s', 'a', accessOf('github'));
      await writer.logCredentialAccess('s', 'a', accessOf('stripe'));
      const id = writer.getPosition().chain!;
      const before = fs.readFileSync(chainFile(id), 'utf-8');
      // The first 60 bytes of a third entry, as a reader can see them mid-append.
      fs.appendFileSync(chainFile(id), before.split('\n')[1].slice(0, 60));

      const r = reader();
      expect((await r.getEntries()).map((e) => (e.data as { service: string }).service)).toEqual(['github', 'stripe']);
      expect((await r.tail(1)).map((e) => (e.data as { service: string }).service)).toEqual(['stripe']);
      const result = await r.verifyChain();
      expect(result).toMatchObject({ valid: true, errors: [], entries: 2 });
      expect(result.chains[0]).toMatchObject({ cut: true, entries: 2, lastSeq: 2 });

      // The writer finishes the line: three entries, nothing cut.
      fs.writeFileSync(chainFile(id), before);
      await writer.logCredentialAccess('s', 'a', accessOf('slack'));
      const after = await verify();
      expect(after).toMatchObject({ valid: true, entries: 3 });
      expect(after.chains[0].cut).toBe(false);
    });

    it('left by a writer that stopped there, it stays: the chain still verifies after later chains sealed it', async () => {
      const stopped = new AuditLogger({ logDir: dir });
      const written = await fill(stopped, 2);
      const id = stopped.getPosition().chain!;
      fs.appendFileSync(chainFile(id), '{"id":"the process stopped he');
      const [next] = await fill(new AuditLogger({ logDir: dir }), 1);
      expect(next.chain.seals).toEqual({ [id]: { seq: 2, hash: written[1].hash } });
      const result = await verify();
      expect(result).toMatchObject({ valid: true, entries: 3 });
      expect(result.chains.map((chain) => chain.cut)).toEqual([true, false]);
    });

    it('a whole line that is not an entry is another matter: left out of the listing and an error, wherever it stands', async () => {
      const writer = new AuditLogger({ logDir: dir });
      await fill(writer, 2);
      const id = writer.getPosition().chain!;
      fs.appendFileSync(chainFile(id), 'not an entry\n');
      expect(await reader().getEntries()).toHaveLength(2);
      expect((await verify()).errors).toEqual([`Chain ${id} entry 2: failed to parse JSON`]);

      // An unfinished line that something was written after is a whole line now.
      const other = new AuditLogger({ logDir: dir });
      await fill(other, 1);
      const idB = other.getPosition().chain!;
      const line = fs.readFileSync(chainFile(idB), 'utf-8');
      fs.writeFileSync(chainFile(idB), line + line.slice(0, 50) + '\n');
      const result = await verify();
      expect(result.errors).toContain(`Chain ${idB} entry 1: failed to parse JSON`);
    });
  });

  describe('a chain file that is gone under its writer', () => {
    it('deleted: the writer says so once, not as an audit failure, and goes on in a new chain', async () => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 2);
      const first = logger.getPosition().chain!;
      fs.rmSync(chainFile(first));

      const [next] = await fill(logger, 1);
      const second = logger.getPosition().chain!;
      expect(second).not.toBe(first);
      expect(next.seq).toBe(1);
      expect(next.previousHash).toBe(GENESIS);
      expect(next.chain).toEqual({ id: second });
      expect(logger.ownChains()).toEqual([first, second]);
      expect(reported()).toEqual([
        `aquaman: the audit file of this process (chain ${first}) is no longer in the audit directory; it goes on in a new chain. Run: aquaman audit verify`,
      ]);
      expect(reported()[0]).not.toMatch(/AUDIT FAILURE/);

      await fill(logger, 2);
      expect(reported()).toHaveLength(1);
      expect(ids()).toEqual([second]);
      expect(read(second).map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(logger.getStats().entryCount).toBe(5);
      expect(await verify()).toMatchObject({ valid: true, entries: 3 });
    });

    it('deleted after another chain sealed it: the log shows a chain is missing', async () => {
      const a = new AuditLogger({ logDir: dir });
      await fill(a, 2);
      const idA = a.getPosition().chain!;
      const b = new AuditLogger({ logDir: dir });
      await fill(b, 1);
      const c = new AuditLogger({ logDir: dir });
      await fill(c, 1);
      fs.rmSync(chainFile(b.getPosition().chain!));
      await fill(b, 1);
      const result = await verify();
      // B's first chain is gone from between A and C.
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([`Chain ${c.getPosition().chain!} seals chain ${b.ownChains()[0]}, which is missing while older chains are still there`]);
      expect(result.chains.map((chain) => chain.id)).toEqual([idA, c.getPosition().chain!, b.getPosition().chain!]);
    });

    it('the whole audit directory deleted: the next entry makes it again and begins a new chain', async () => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 2);
      fs.rmSync(dir, { recursive: true, force: true });
      const [next] = await fill(logger, 1);
      expect(next.seq).toBe(1);
      expect(reported()).toHaveLength(1);
      expect(ids()).toEqual([logger.getPosition().chain!]);
      expect(fs.statSync(path.join(dir, 'chains')).mode & 0o777).toBe(0o700);
      expect(await verify()).toMatchObject({ valid: true, entries: 1 });
    });

    it.each(['another file', 'a link to another file'])('replaced by %s under its name: nothing is written into that, and the writer begins a new chain', async (kind) => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 2);
      const first = logger.getPosition().chain!;
      const text = fs.readFileSync(chainFile(first), 'utf-8');
      const other = path.join(dir, 'other.jsonl');
      fs.rmSync(chainFile(first));
      if (kind === 'another file') fs.writeFileSync(chainFile(first), text);
      else {
        fs.writeFileSync(other, text);
        fs.symlinkSync(other, chainFile(first));
      }

      const [next] = await fill(logger, 1);
      expect(next.seq).toBe(1);
      expect(logger.getPosition().chain).not.toBe(first);
      expect(fs.readFileSync(kind === 'another file' ? chainFile(first) : other, 'utf-8')).toBe(text);
      expect(reported()).toHaveLength(1);
      // A plain file put there holds a valid chain, so the new chain seals it like any other.
      expect(next.chain.seals === undefined ? [] : Object.keys(next.chain.seals)).toEqual(kind === 'another file' ? [first] : []);
      expect((await verify()).valid).toBe(true);
    });

    it('emptied, not deleted: the writer goes on in the same file, and verification shows a chain that does not begin at 1', async () => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 3);
      const id = logger.getPosition().chain!;
      fs.truncateSync(chainFile(id), 0);
      const [next] = await fill(logger, 1);
      expect(next.seq).toBe(4);
      expect(read(id).map((e) => e.seq)).toEqual([4]);
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.errors).toContain(`Chain ${id} begins at sequence 4, not at 1`);
    });

    it.each([
      ['moved out of the audit directory', (file: string, away: string) => fs.renameSync(file, path.join(away, 'moved.jsonl'))],
      ['given a second name elsewhere and then removed (ln, rm)', (file: string, away: string) => { fs.linkSync(file, path.join(away, 'moved.jsonl')); fs.rmSync(file); }],
      ['renamed inside the chains directory to a name that is no chain\'s', (file: string) => fs.renameSync(file, path.join(path.dirname(file), 'kept.bak'))],
    ])('%s: the file still exists, so its link count says nothing; the writer sees its name is gone, writes nothing more into it and begins a new chain', async (_name, move) => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 2);
      const first = logger.getPosition().chain!;
      const text = fs.readFileSync(chainFile(first), 'utf-8');
      const away = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-shared-away-'));
      try {
        move(chainFile(first), away);
        const moved = fs.existsSync(path.join(away, 'moved.jsonl')) ? path.join(away, 'moved.jsonl') : path.join(dir, 'chains', 'kept.bak');
        const [next] = await fill(logger, 1);
        const second = logger.getPosition().chain!;
        expect(second).not.toBe(first);
        expect(next.seq).toBe(1);
        expect(next.previousHash).toBe(GENESIS);
        expect(logger.ownChains()).toEqual([first, second]);
        expect(reported()).toEqual([
          `aquaman: the audit file of this process (chain ${first}) is no longer in the audit directory; it goes on in a new chain. Run: aquaman audit verify`,
        ]);
        await fill(logger, 2);
        expect(reported()).toHaveLength(1);
        // Nothing went where no reader looks.
        expect(fs.readFileSync(moved, 'utf-8')).toBe(text);
        expect(ids()).toEqual([second]);
        expect((await reader().getEntries()).map((e) => e.seq)).toEqual([1, 2, 3]);
        expect(await verify()).toMatchObject({ valid: true, entries: 3 });
      } finally {
        fs.rmSync(away, { recursive: true, force: true });
      }
    });

    it('moved away and put back under its name before the next entry: it is the same file, and the writer goes on in it', async () => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 2);
      const first = logger.getPosition().chain!;
      const aside = path.join(dir, 'aside.jsonl');
      fs.renameSync(chainFile(first), aside);
      fs.renameSync(aside, chainFile(first));
      const [next] = await fill(logger, 1);
      expect(next.seq).toBe(3);
      expect(logger.getPosition().chain).toBe(first);
      expect(reported()).toEqual([]);
      expect(await verify()).toMatchObject({ valid: true, entries: 3 });
    });
  });

  describe('a write that fails', () => {
    /** The next write of a line writes `bytes` of it and then fails; `truncateFails`: taking the part back fails too. */
    function failNextWrite(bytes: number, truncateFails = false): void {
      const writeSync = nodeFs.writeSync;
      const ftruncateSync = nodeFs.ftruncateSync;
      vi.spyOn(nodeFs, 'writeSync').mockImplementationOnce(((fd: number, buffer: Uint8Array) => {
        if (bytes > 0) (writeSync as any)(fd, buffer, 0, bytes);
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }) as any);
      if (truncateFails) {
        vi.spyOn(nodeFs, 'ftruncateSync').mockImplementationOnce((() => {
          throw Object.assign(new Error('EIO: i/o error, ftruncate'), { code: 'EIO' });
        }) as any);
      } else {
        vi.spyOn(nodeFs, 'ftruncateSync').mockImplementation(ftruncateSync);
      }
      syncBuiltinESMExports();
    }
    function restore(): void {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    }

    it.each([
      ['with nothing of the line written', 0],
      ['with part of the line written', 80],
    ])('%s: the caller is told, the part is taken back, the chain ends, and the next entry begins another that seals it', async (_name, bytes) => {
      const logger = new AuditLogger({ logDir: dir });
      const written = await fill(logger, 2);
      const first = logger.getPosition().chain!;
      const whole = fs.readFileSync(chainFile(first), 'utf-8');
      let heard = 0;
      logger.onEntryWritten(() => { heard++; });

      failNextWrite(bytes);
      await expect(log(logger)).rejects.toThrow(/ENOSPC/);
      restore();
      expect(fs.readFileSync(chainFile(first), 'utf-8')).toBe(whole);
      expect(heard).toBe(0);
      // Where the logger stands is the last entry that was written.
      expect(logger.getPosition()).toEqual({ chain: first, lastSeq: 2, lastHash: written[1].hash });
      expect(logger.getStats().entryCount).toBe(2);
      expect(await verify()).toMatchObject({ valid: true, entries: 2 });

      const [next] = await fill(logger, 1);
      const second = logger.getPosition().chain!;
      expect(second).not.toBe(first);
      expect(next.seq).toBe(1);
      expect(next.chain.seals).toEqual({ [first]: { seq: 2, hash: written[1].hash } });
      expect(fs.readFileSync(chainFile(first), 'utf-8')).toBe(whole);
      expect(await verify()).toMatchObject({ valid: true, entries: 3, missing: [] });
      expect(reported().filter((line) => /no longer in the audit directory/.test(line))).toEqual([]);
    });

    it('when the part cannot be taken back either, nothing is ever written after it: the chain ends in part of a line and still verifies', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const written = await fill(logger, 2);
      const first = logger.getPosition().chain!;
      const whole = fs.readFileSync(chainFile(first), 'utf-8');

      failNextWrite(80, true);
      await expect(log(logger)).rejects.toThrow(/ENOSPC/);
      restore();
      expect(fs.readFileSync(chainFile(first), 'utf-8')).toHaveLength(whole.length + 80);

      const [next] = await fill(logger, 2);
      expect(next.chain.seals).toEqual({ [first]: { seq: 2, hash: written[1].hash } });
      expect(fs.readFileSync(chainFile(first), 'utf-8')).toHaveLength(whole.length + 80);
      const result = await verify();
      expect(result).toMatchObject({ valid: true, entries: 4 });
      expect(result.chains.map((chain) => [chain.entries, chain.cut])).toEqual([[2, true], [2, false]]);
    });

    it('the first write of a chain failing leaves no chain file, and the logger stands where it stood: nowhere, when it had written nothing', async () => {
      const logger = new AuditLogger({ logDir: dir });
      failNextWrite(40);
      await expect(log(logger)).rejects.toThrow(/ENOSPC/);
      restore();
      expect(fs.readdirSync(path.join(dir, 'chains'))).toEqual([]);
      expect(logger.getPosition()).toEqual({ chain: null, lastSeq: 0, lastHash: GENESIS });
      expect(logger.ownChains()).toEqual([]);
      expect(logger.sealedByOwn()).toEqual(new Map());
      expect(logger.getStats().entryCount).toBe(0);
      expect(await verify()).toMatchObject({ valid: true, entries: 0, chains: [] });

      const [next] = await fill(logger, 1);
      expect(next.seq).toBe(1);
      expect(next.chain.seals).toBeUndefined();
      expect(logger.ownChains()).toEqual([logger.getPosition().chain!]);
      const result = await verify();
      expect(result).toMatchObject({ valid: true, entries: 1 });
      expect(result.chains.map((chain) => [chain.entries, chain.firstSeq])).toEqual([[1, 1]]);
    });

    it('many first writes failing in a row leave no file at all, so a full disk does not fill the directory with empty chains', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const written = await fill(logger, 2);
      const first = logger.getPosition().chain!;
      logger.endChain();
      for (let i = 0; i < 50; i++) {
        failNextWrite(i % 3 === 0 ? 0 : 60);
        await expect(log(logger)).rejects.toThrow(/ENOSPC/);
        restore();
      }
      expect(fs.readdirSync(path.join(dir, 'chains'))).toEqual([`${first}.jsonl`]);
      // Where it stood before: its earlier chain, and that chain's last entry.
      expect(logger.getPosition()).toEqual({ chain: first, lastSeq: 2, lastHash: written[1].hash });
      expect(logger.ownChains()).toEqual([first]);
      expect(logger.sealedByOwn()).toEqual(new Map());
      expect(logger.getStats().entryCount).toBe(2);
      expect(await verify()).toMatchObject({ valid: true, entries: 2 });

      const [next] = await fill(logger, 1);
      const second = logger.getPosition().chain!;
      expect(next.seq).toBe(1);
      expect(next.chain.seals).toEqual({ [first]: { seq: 2, hash: written[1].hash } });
      expect(logger.ownChains()).toEqual([first, second]);
      expect(logger.sealedByOwn()).toEqual(new Map([[first, 2]]));
      expect(ids()).toEqual([first, second]);
      expect(await verify()).toMatchObject({ valid: true, entries: 3, missing: [] });
    });

    it('a first write that fails after the empty file was removed by something else is still only a failed write', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const writeSync = nodeFs.writeSync;
      vi.spyOn(nodeFs, 'writeSync').mockImplementationOnce((() => {
        for (const file of chainFilesOf(dir)) fs.rmSync(file);
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }) as any);
      syncBuiltinESMExports();
      await expect(log(logger)).rejects.toThrow(/ENOSPC/);
      restore();
      expect(writeSync).toBeDefined();
      expect(logger.getPosition().chain).toBeNull();
      const [next] = await fill(logger, 1);
      expect(next.seq).toBe(1);
      expect(await verify()).toMatchObject({ valid: true, entries: 1 });
    });

    it('a write call that takes only part of the line is gone on with until the line is whole', async () => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 1);
      const writeSync = nodeFs.writeSync;
      let calls = 0;
      vi.spyOn(nodeFs, 'writeSync').mockImplementation(((fd: number, buffer: Uint8Array, offset = 0) => {
        calls++;
        return (writeSync as any)(fd, buffer, offset, Math.min(37, buffer.length - offset));
      }) as any);
      syncBuiltinESMExports();
      const [entry] = await fill(logger, 1);
      restore();
      expect(calls).toBeGreaterThan(3);
      expect(read(logger.getPosition().chain!)[1]).toEqual(JSON.parse(JSON.stringify(entry)));
      expect(await verify()).toMatchObject({ valid: true, entries: 2 });
    });

    it('a chains directory that cannot be written fails the write at once, and a reader still reads', async () => {
      if (process.getuid?.() === 0) return; // root writes anywhere
      await fill(new AuditLogger({ logDir: dir }), 2);
      fs.chmodSync(path.join(dir, 'chains'), 0o500);
      try {
        const logger = new AuditLogger({ logDir: dir });
        const started = Date.now();
        await expect(log(logger)).rejects.toThrow(/EACCES/);
        expect(Date.now() - started).toBeLessThan(1500);
        expect(logger.getPosition().chain).toBeNull();
        expect(await verify()).toMatchObject({ valid: true, entries: 2 });
      } finally {
        fs.chmodSync(path.join(dir, 'chains'), 0o700);
      }
    });
  });

  describe('an entry that is flushed before the write returns', () => {
    it('only a durable entry is flushed, through the file the chain is written to; the first of a chain flushes the directory too', async () => {
      const flushed: Array<{ isFile: boolean; size: number }> = [];
      const logger = new AuditLogger({ logDir: dir, flush: (fd) => { flushed.push({ isFile: fs.fstatSync(fd).isFile(), size: fs.fstatSync(fd).size }); } });
      const directories: boolean[] = [];
      const fsyncSync = nodeFs.fsyncSync;
      vi.spyOn(nodeFs, 'fsyncSync').mockImplementation(((fd: number) => {
        directories.push(fs.fstatSync(fd).isDirectory());
        return fsyncSync(fd);
      }) as any);
      syncBuiltinESMExports();

      await logger.logCredentialAccess('s', 'agent', access, { durable: true });
      const file = chainFile(logger.getPosition().chain!);
      expect(flushed).toEqual([{ isFile: true, size: fs.statSync(file).size }]);
      expect(directories).toEqual([true]);

      await logger.logCredentialAccess('s', 'agent', access);
      await logger.logCredentialAccess('s', 'agent', access, { durable: false });
      await logger.logToolCall('s', 'agent', 'bash', {});
      expect(flushed).toHaveLength(1);

      await logger.logCredentialAccess('s', 'agent', access, { durable: true });
      expect(flushed).toHaveLength(2);
      // The whole line was in the file when it was flushed.
      expect(flushed[1].size).toBe(fs.statSync(file).size);
      expect(directories).toEqual([true]);
    });

    it('a flush that fails fails the write; the line is in the file all the same, and the chain goes on', async () => {
      let fails = false;
      const logger = new AuditLogger({ logDir: dir, flush: () => { if (fails) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); } });
      await fill(logger, 1);
      fails = true;
      await expect(logger.logCredentialAccess('s', 'agent', access, { durable: true })).rejects.toThrow(/EIO/);
      fails = false;
      const id = logger.getPosition().chain!;
      expect(read(id).map((e) => e.seq)).toEqual([1, 2]);
      expect(logger.getPosition().lastSeq).toBe(2);
      const next = await logger.logCredentialAccess('s', 'agent', access, { durable: true });
      expect(next!.seq).toBe(3);
      expect(next!.previousHash).toBe(read(id)[1].hash);
      expect(await verify()).toMatchObject({ valid: true, entries: 3 });
    });
    it('the directory is flushed at the first durable entry of a chain, also when that is not the chain\'s first entry, and once per chain', async () => {
      const directories: boolean[] = [];
      const logger = new AuditLogger({ logDir: dir, flush: () => {} });
      const fsyncSync = nodeFs.fsyncSync;
      vi.spyOn(nodeFs, 'fsyncSync').mockImplementation(((fd: number) => {
        directories.push(fs.fstatSync(fd).isDirectory());
        return fsyncSync(fd);
      }) as any);
      syncBuiltinESMExports();

      // The chain begins with entries nothing is done on the strength of: its file is in the directory's cache only.
      await logger.logCredentialAccess('s', 'agent', access);
      await logger.logToolCall('s', 'agent', 'bash', {});
      expect(directories).toEqual([]);
      await logger.logCredentialAccess('s', 'agent', access, { durable: true });
      expect(directories).toEqual([true]);
      await logger.logCredentialAccess('s', 'agent', access, { durable: true });
      expect(directories).toEqual([true]);

      // The next chain: closing the file flushes the file, and its first durable entry the directory again.
      logger.endChain();
      expect(directories).toEqual([true, false]);
      await logger.logCredentialAccess('s', 'agent', access);
      expect(directories).toEqual([true, false]);
      await logger.logCredentialAccess('s', 'agent', access, { durable: true });
      expect(directories).toEqual([true, false, true]);
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      logger.close();
    });

    it('flushChain flushes the open chain file through the logger\'s flush, and does nothing when no file is open', async () => {
      const flushed: number[] = [];
      const logger = new AuditLogger({ logDir: dir, flush: (fd) => { flushed.push(fs.fstatSync(fd).size); } });
      logger.flushChain();
      expect(flushed).toEqual([]);
      await fill(logger, 3);
      expect(flushed).toEqual([]);
      logger.flushChain();
      expect(flushed).toEqual([fs.statSync(chainFile(logger.getPosition().chain!)).size]);
      logger.endChain();
      logger.flushChain();
      expect(flushed).toHaveLength(1);
      // A reader holds no file.
      reader().flushChain();
      expect(flushed).toHaveLength(1);
    });
  });

  describe('the cost of a write', () => {
    it('1,000 entries beside another writer open and read nothing: each entry looks only at whether the writer\'s own file is still the one under its name', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const other = new AuditLogger({ logDir: dir });
      await fill(logger, 5);
      await fill(other, 5);

      const touched: string[] = [];
      const real = { openSync: nodeFs.openSync, readFileSync: nodeFs.readFileSync, readdirSync: nodeFs.readdirSync, readSync: nodeFs.readSync, statSync: nodeFs.statSync, lstatSync: nodeFs.lstatSync };
      for (const name of Object.keys(real) as Array<keyof typeof real>) {
        vi.spyOn(nodeFs, name).mockImplementation(((...args: unknown[]) => {
          touched.push(`${name} ${String(args[0])}`);
          return (real[name] as (...a: unknown[]) => unknown)(...args);
        }) as never);
      }
      syncBuiltinESMExports();

      for (let i = 0; i < 500; i++) {
        await log(logger);
        await log(other);
      }

      vi.restoreAllMocks();
      syncBuiltinESMExports();
      // One look per entry at the name of the writer's own file (moved away or replaced?), and nothing else:
      // no file opened or read, no directory listed, nothing of the other writer's.
      const own = `lstatSync ${chainFile(logger.getPosition().chain!)}`;
      const others = `lstatSync ${chainFile(other.getPosition().chain!)}`;
      expect(touched.filter((line) => line !== own && line !== others)).toEqual([]);
      expect(touched.filter((line) => line === own)).toHaveLength(500);
      expect(touched.filter((line) => line === others)).toHaveLength(500);
      expect(read(logger.getPosition().chain!)).toHaveLength(505);
      expect(read(other.getPosition().chain!)).toHaveLength(505);
      expect((await verify()).valid).toBe(true);
    }, 120_000);

    it('beginning a chain reads the first line and the end of each chain on disk, not the chains', async () => {
      const big = new AuditLogger({ logDir: dir });
      await fill(big, 400);
      const size = fs.statSync(chainFile(big.getPosition().chain!)).size;

      const lengths: number[] = [];
      const readSync = nodeFs.readSync;
      vi.spyOn(nodeFs, 'readSync').mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, ...rest: any[]) => {
        lengths.push(buffer.byteLength);
        return (readSync as any)(fd, buffer, ...rest);
      }) as typeof fs.readSync);
      syncBuiltinESMExports();

      const [first] = await fill(new AuditLogger({ logDir: dir }), 1);

      vi.restoreAllMocks();
      syncBuiltinESMExports();
      expect(first.chain.seals[big.getPosition().chain!].seq).toBe(400);
      expect(lengths.length).toBeGreaterThan(0);
      expect(lengths.reduce((n, length) => n + length, 0)).toBeLessThan(size / 4);
    });
  });
});
