/**
 * What the audit anchor relies on in the logger: where a logger stands
 * (`getPosition()`), the last entry of a chain (`headOf()`), what the first
 * entry of a chain seals, the order of chain ids, which chains are to be
 * deleted and who deletes them, and the log an earlier version wrote, read
 * as the chain `legacy`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AuditLogger, computeChainedHash } from 'aquaman-core';
import { LEGACY_CHAIN, chainOlder, chainCoverage } from '../../packages/proxy/src/core/audit/logger.js';
import { chainFilesOf, entriesOfFile } from '../helpers/audit-log.js';

const GENESIS = '0'.repeat(64);
const CHAIN_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;
const access = { service: 'github', operation: 'use' as const, success: true };

describe('audit logger: positions, heads, seals and pruning', () => {
  let dir: string;
  let errors: ReturnType<typeof vi.spyOn>;
  const chainFile = (id: string) => path.join(dir, 'chains', `${id}.jsonl`);
  const read = (id: string): any[] => entriesOfFile(chainFile(id));
  const write = (file: string, entries: any[]) => fs.writeFileSync(file, entries.map((e) => JSON.stringify(e) + '\n').join(''));
  const ids = () => chainFilesOf(dir).map((file) => path.basename(file, '.jsonl'));
  const reader = () => new AuditLogger({ logDir: dir, readOnly: true });
  const verify = () => reader().verifyChain();
  const rehash = (entry: any): any => {
    const out = { ...entry };
    out.hash = computeChainedHash(JSON.stringify({ ...out, hash: undefined }), out.previousHash);
    return out;
  };

  async function fill(logger: AuditLogger, count: number): Promise<any[]> {
    const out: any[] = [];
    for (let i = 0; i < count; i++) out.push(await logger.logCredentialAccess('s', 'agent', access));
    return out;
  }

  /** A chain of `count` entries by a logger of its own; returns the chain's id. */
  async function chainOf(count: number): Promise<string> {
    const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
    await fill(logger, count);
    logger.close();
    return logger.getPosition().chain!;
  }

  /** Entries as an earlier version wrote them: one chain over files, numbered from `firstSeq`, or without numbers. */
  function earlier(count: number, options: { firstSeq?: number; previous?: string; numbered?: boolean } = {}): any[] {
    let previous = options.previous ?? GENESIS;
    return Array.from({ length: count }, (_, i) => {
      const entry: any = {
        id: `old-${options.firstSeq ?? 1}-${i}`,
        ...(options.numbered === false ? {} : { seq: (options.firstSeq ?? 1) + i }),
        timestamp: new Date(1_600_000_000_000 + i).toISOString(), type: 'credential_access', sessionId: 's', agentId: 'agent', data: access, previousHash: previous,
      };
      entry.hash = computeChainedHash(JSON.stringify({ ...entry, hash: undefined }), previous);
      previous = entry.hash;
      return entry;
    });
  }
  const current = () => path.join(dir, 'current.jsonl');
  const archive = (stamp: string) => path.join(dir, 'archive', `audit-${stamp}.jsonl`);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-seq-'));
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('where a logger stands', () => {
    it('numbers entries from 1 in its chain, and the hash covers the number', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const a = await logger.logCredentialAccess('s', 'agent', access);
      const b = await logger.logToolCall('s', 'agent', 'bash', { command: 'ls' });
      const c = await logger.logToolResult('s', 'agent', 'call-1', { ok: true });
      expect([a!.seq, b!.seq, c!.seq]).toEqual([1, 2, 3]);
      const chain = logger.getPosition().chain!;
      expect(chain).toMatch(CHAIN_ID);
      expect(logger.getPosition()).toEqual({ chain, lastSeq: 3, lastHash: c!.hash });
      expect(logger.ownChains()).toEqual([chain]);
      // Only the first entry of a chain says which chain it is.
      expect(a!.chain).toEqual({ id: chain });
      expect(b!.chain).toBeUndefined();
      expect(a!.previousHash).toBe(GENESIS);

      const lines = read(chain);
      expect(lines.map((e) => e.seq)).toEqual([1, 2, 3]);
      // Changing only the number invalidates the entry's own hash.
      const forged = lines.map((e) => ({ ...e }));
      forged[2].seq = 7;
      write(chainFile(chain), forged);
      const result = await logger.verifyChain();
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([
        `Chain ${chain} entry 2: sequence gap (expected 3, got 7)`,
        expect.stringMatching(new RegExp(`^Chain ${chain} entry 2: hash mismatch`)),
      ]);
    });

    it('stands nowhere before its first entry, reports an empty log, and has created nothing', async () => {
      const logDir = path.join(dir, 'not-yet');
      const logger = new AuditLogger({ logDir });
      await logger.initialize();
      expect(logger.getPosition()).toEqual({ chain: null, lastSeq: 0, lastHash: GENESIS });
      expect(logger.ownChains()).toEqual([]);
      expect(logger.getStats()).toEqual({ entryCount: 0, lastHash: GENESIS });
      expect(await logger.verifyChain()).toEqual({ valid: true, errors: [], entries: 0, chains: [], missing: [] });
      expect(await logger.hashAt('2026-01-01T00-00-00-000Z-00000000', 1)).toBeNull();
      expect(logger.listChains()).toEqual([]);
      expect(logger.endChain()).toBeNull();
      expect(fs.existsSync(logDir)).toBe(false);
    });

    it('a new logger on an existing log does not go on in the chain it finds: it begins its own at 1 and seals the other', async () => {
      const first = new AuditLogger({ logDir: dir });
      const written = await fill(first, 3);
      const second = new AuditLogger({ logDir: dir });
      const next = await second.logCredentialAccess('s', 'agent', access);
      expect(next!.seq).toBe(1);
      expect(next!.previousHash).toBe(GENESIS);
      const [a, b] = [first.getPosition().chain!, second.getPosition().chain!];
      expect(a).not.toBe(b);
      expect(next!.chain).toEqual({ id: b, seals: { [a]: { seq: 3, hash: written[2].hash } } });
      // The first logger's position is its own chain's, whatever else is on disk.
      expect(first.getPosition()).toEqual({ chain: a, lastSeq: 3, lastHash: written[2].hash });
      const result = await second.verifyChain();
      expect(result).toMatchObject({ valid: true, errors: [], entries: 4, missing: [] });
      expect(result.chains.map((c) => [c.id, c.entries, c.firstSeq, c.lastSeq])).toEqual([[a, 3, 1, 3], [b, 1, 1, 1]]);
      expect(result.chains[1].lastHash).toBe(next!.hash);
    });

    it('a chain that ended stays the position until the next entry, which begins another', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const written = await fill(logger, 2);
      const a = logger.getPosition().chain!;
      expect(logger.endChain()).toBe(a);
      expect(logger.endChain()).toBeNull();
      expect(logger.getPosition()).toEqual({ chain: a, lastSeq: 2, lastHash: written[1].hash });
      expect(ids()).toEqual([a]);

      const next = await logger.logCredentialAccess('s', 'agent', access);
      const b = logger.getPosition().chain!;
      expect(logger.getPosition()).toEqual({ chain: b, lastSeq: 1, lastHash: next!.hash });
      expect(logger.ownChains()).toEqual([a, b]);
      expect(logger.getStats()).toEqual({ entryCount: 3, lastHash: next!.hash });
      expect(read(a)).toHaveLength(2);
    });

    it('a full file ends the chain after the entry that filled it, not before', async () => {
      const probe = new AuditLogger({ logDir: path.join(dir, 'probe') });
      await fill(probe, 2);
      const twoEntries = fs.statSync(chainFilesOf(path.join(dir, 'probe'))[0]).size;

      const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: twoEntries, maxArchives: 0 });
      await fill(logger, 5);
      const chains = ids();
      expect(chains).toEqual(logger.ownChains());
      // Two entries reach the size (the first is the longer one, and later first entries longer still).
      expect(chains.map((id) => read(id).map((e) => e.seq))).toEqual([[1, 2], [1, 2], [1]]);
      for (const id of chains.slice(0, 2)) expect(fs.statSync(chainFile(id)).size).toBeGreaterThanOrEqual(twoEntries);
      expect(await verify()).toMatchObject({ valid: true, entries: 5 });
    });
  });

  describe('the last entry of a chain', () => {
    it('headOf reads the last whole entry; hashAt any entry', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const written = await fill(logger, 4);
      const chain = logger.getPosition().chain!;
      expect(reader().headOf(chain)).toEqual({ seq: 4, hash: written[3].hash });
      expect(await reader().hashAt(chain, 1)).toBe(written[0].hash);
      expect(await reader().hashAt(chain, 4)).toBe(written[3].hash);
      expect(await reader().hashAt(chain, 5)).toBeNull();
      expect(await reader().hashAt(chain, 0)).toBeNull();

      // A line the writer has not finished is not the head.
      fs.appendFileSync(chainFile(chain), '{"id":"half","seq":5,"hash":"' + 'a'.repeat(20));
      expect(reader().headOf(chain)).toEqual({ seq: 4, hash: written[3].hash });
      expect(await reader().hashAt(chain, 5)).toBeNull();
    });

    it('headOf reads an entry longer than its first look at the end of the file', async () => {
      const logger = new AuditLogger({ logDir: dir });
      await fill(logger, 2);
      const long = await logger.logToolCall('s', 'agent', 'bash', { command: 'x'.repeat(40_000) });
      expect(reader().headOf(logger.getPosition().chain!)).toEqual({ seq: 3, hash: long!.hash });
    });

    it.each([
      ['a chain that is not on disk', '2026-01-01T00-00-00-000Z-0badc0de'],
      ['a name that is not a chain id', 'notes'],
      ['a path out of the directory', '../outside'],
      ['the legacy chain when there is no such log', LEGACY_CHAIN],
      ['an empty name', ''],
    ])('headOf is null for %s', async (_name, id) => {
      await chainOf(2);
      fs.writeFileSync(path.join(dir, 'outside.jsonl'), fs.readFileSync(chainFilesOf(dir)[0]));
      fs.writeFileSync(path.join(dir, 'chains', 'notes.jsonl'), fs.readFileSync(chainFilesOf(dir)[0]));
      expect(reader().headOf(id)).toBeNull();
      expect(await reader().hashAt(id, 1)).toBeNull();
    });

    it('headOf is sequence 0 for a chain file with no entry in it', async () => {
      fs.mkdirSync(path.join(dir, 'chains'));
      const empty = '2026-01-01T00-00-00-000Z-00000000';
      fs.writeFileSync(chainFile(empty), '');
      expect(reader().headOf(empty)).toEqual({ seq: 0, hash: GENESIS });
      fs.writeFileSync(chainFile(empty), 'not an entry\n');
      expect(reader().headOf(empty)).toEqual({ seq: 0, hash: GENESIS });
    });
  });

  describe('what the first entry of a chain seals', () => {
    it('the last entry of every chain nothing had sealed there, and no chain twice at the same entry', async () => {
      const a = new AuditLogger({ logDir: dir });
      const b = new AuditLogger({ logDir: dir });
      const [a1, a2] = await fill(a, 2);
      const idA = a.getPosition().chain!;
      const [b1] = await fill(b, 1);
      const idB = b.getPosition().chain!;
      expect(a1.chain.seals).toBeUndefined();
      expect(b1.chain.seals).toEqual({ [idA]: { seq: 2, hash: a2.hash } });

      // A third chain: A is sealed at its last entry already, B is not.
      const c = new AuditLogger({ logDir: dir });
      const [c1] = await fill(c, 1);
      const idC = c.getPosition().chain!;
      expect(c1.chain.seals).toEqual({ [idB]: { seq: 1, hash: b1.hash } });

      // A goes on: the next chain seals A again where it now ends, and C; B has not moved.
      const [a3] = await fill(a, 1);
      const d = new AuditLogger({ logDir: dir });
      const [d1] = await fill(d, 1);
      expect(d1.chain.seals).toEqual({ [idA]: { seq: 3, hash: a3.hash }, [idC]: { seq: 1, hash: c1.hash } });
      expect(await verify()).toMatchObject({ valid: true, entries: 6, missing: [] });
      expect((await verify()).chains.map((chain) => Object.keys(chain.seals).sort())).toEqual([[], [idA], [idB], [idA, idC].sort()]);
    });

    it('a chain whose last line is unfinished is sealed at its last whole entry, and one with no entry is not sealed', async () => {
      const first = new AuditLogger({ logDir: dir });
      const written = await fill(first, 2);
      const idA = first.getPosition().chain!;
      fs.appendFileSync(chainFile(idA), '{"id":"torn');
      const empty = idA.replace(/-[0-9a-f]{8}$/, '-ffffffff');
      fs.writeFileSync(chainFile(empty), '');

      const [next] = await fill(new AuditLogger({ logDir: dir }), 1);
      expect(next.chain.seals).toEqual({ [idA]: { seq: 2, hash: written[1].hash } });
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chains.find((c) => c.id === idA)).toMatchObject({ cut: true, entries: 2 });
    });

    it('sealedByOwn: what this logger itself wrote into the first entries of the chains it began, and nothing those chains seal in turn', async () => {
      const a = await chainOf(2);
      const b = new AuditLogger({ logDir: dir, maxArchives: 0 });
      expect(b.sealedByOwn()).toEqual(new Map());
      await fill(b, 1);
      const b1 = b.getPosition().chain!;
      expect(b.sealedByOwn()).toEqual(new Map([[a, 2]]));
      b.endChain();
      await fill(b, 3);
      const b2 = b.getPosition().chain!;
      // b1 sealed a, b2 sealed b1: both seals are this logger's own writing, its earlier chain included.
      expect(b.sealedByOwn()).toEqual(new Map([[a, 2], [b1, 1]]));

      const c = new AuditLogger({ logDir: dir, maxArchives: 0 });
      expect(c.sealedByOwn()).toEqual(new Map());
      await fill(c, 1);
      // c sealed b2. What b2 and b1 seal was written by another logger and is not c's to vouch for.
      expect(c.sealedByOwn()).toEqual(new Map([[b2, 3]]));
      // A reader began no chain.
      expect(reader().sealedByOwn()).toEqual(new Map());
      // The answer is a copy: a caller cannot add to what the logger holds.
      c.sealedByOwn().set(a, 99);
      expect(c.sealedByOwn()).toEqual(new Map([[b2, 3]]));

      const { chains } = await verify();
      expect(chainCoverage(chains, { [c.getPosition().chain!]: 1 })).toEqual(new Map([[c.getPosition().chain!, 1], [b2, 3], [b1, 1], [a, 2]]));
      expect(chainCoverage(chains, { [b1]: 1 })).toEqual(new Map([[b1, 1], [a, 2]]));
      expect(chainCoverage(chains, { [a]: 0 })).toEqual(new Map());
    });
    it('sealedByOwn is what the logger wrote, not what its files say now: a first line rewritten on disk, or a chain it seals that claims seals of its own, adds nothing', async () => {
      const other = await chainOf(2);
      const victim = await chainOf(3);
      const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(logger, 2);
      const own = logger.getPosition().chain!;
      expect(logger.sealedByOwn()).toEqual(new Map([[victim, 3]]));

      // Other software rewrites the first line of the logger's own chain, hashed as a logger would, to seal `other` far ahead.
      const lines = read(own);
      lines[0] = rehash({ ...lines[0], chain: { id: own, seals: { ...lines[0].chain.seals, [other]: { seq: 1_000_000_000, hash: 'ab'.repeat(32) } } } });
      write(chainFile(own), lines);
      await fill(logger, 1);
      expect(logger.sealedByOwn()).toEqual(new Map([[victim, 3]]));

      // And plants a chain whose first line seals `other`; the logger's next chain seals the planted chain, and only that.
      const planted = own.replace(/-[0-9a-f]{8}$/, '-ffffffff');
      const first = rehash({ ...read(victim)[0], chain: { id: planted, seals: { [other]: { seq: 1_000_000_000, hash: 'ab'.repeat(32) } } } });
      write(chainFile(planted), [first]);
      logger.endChain();
      const [next] = await fill(logger, 1);
      expect(Object.keys(next.chain.seals)).toContain(planted);
      expect(logger.sealedByOwn().get(other)).toBeUndefined();
      expect(logger.sealedByOwn().get(planted)).toBe(1);
      logger.close();
    });
  });

  describe('chain ids are how chains are ordered', () => {
    it('an id is the time the chain began and eight random hex digits', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
      const id = await chainOf(1);
      expect(id).toMatch(/^2026-01-02T03-04-05-006Z-[0-9a-f]{8}$/);
      expect(fs.readdirSync(path.join(dir, 'chains'))).toEqual([`${id}.jsonl`]);
    });

    it('chains begun in the same millisecond get ids in the order they began', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
      const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 0 });
      await fill(logger, 3);
      const other = await chainOf(1);
      const made = [...logger.ownChains(), other];
      expect(made.map((id) => id.slice(0, 24))).toEqual([
        '2026-01-02T03-04-05-006Z', '2026-01-02T03-04-05-007Z', '2026-01-02T03-04-05-008Z', '2026-01-02T03-04-05-009Z',
      ]);
      expect(ids()).toEqual(made);
      expect((await verify()).valid).toBe(true);
    });

    it('a clock that went back still gives the next chain an id after the newest one', async () => {
      const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(logger, 1);
      const a = logger.getPosition().chain!;
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2001, 0, 1));
      logger.endChain();
      await fill(logger, 1);
      const b = logger.getPosition().chain!;
      const c = await chainOf(1);
      vi.restoreAllMocks();
      expect(chainOlder(a, b)).toBe(true);
      expect(chainOlder(b, c)).toBe(true);
      expect(ids()).toEqual([a, b, c]);
      expect(reader().listChains().map((chain) => chain.id)).toEqual([a, b, c]);
      // The newest chain is the one that seals, and the oldest the one that may go first.
      const result = await verify();
      expect(result).toMatchObject({ valid: true, entries: 3 });
      expect(Object.keys(result.chains[2].seals)).toEqual([b]);
    });

    it('a chain dated in the future by something else in the directory: the next chain still comes after it', async () => {
      fs.mkdirSync(path.join(dir, 'chains'));
      const planted = '2999-06-01T00-00-00-000Z-00000000';
      fs.writeFileSync(chainFile(planted), '');
      const id = await chainOf(1);
      expect(id.slice(0, 24)).toBe('2999-06-01T00-00-00-001Z');
      expect(ids()).toEqual([planted, id]);
    });

    it.each([
      ['a month that does not exist', '2026-99-01T00-00-00-000Z-00000000'],
      ['a day that does not exist', '2026-02-31T00-00-00-000Z-00000000'],
      ['an hour that does not exist', '2026-01-01T99-00-00-000Z-00000000'],
      ['a time that is none at all', '9999-99-99T99-99-99-999Z-ffffffff'],
    ])('a file named for %s is not a chain: it is not listed, and the ids that follow keep to the clock', async (_name, planted) => {
      fs.mkdirSync(path.join(dir, 'chains'));
      const whole = earlier(1).map((e) => rehash({ ...e, chain: { id: planted } }));
      write(chainFile(planted), whole);
      const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
      const [first] = await fill(logger, 1);
      logger.endChain();
      await fill(logger, 1);
      const [a, b] = logger.ownChains();
      const year = String(new Date().getUTCFullYear());
      expect(a.slice(0, 4)).toBe(year);
      expect(b.slice(0, 4)).toBe(year);
      expect(chainOlder(a, b)).toBe(true);
      expect(first.chain.seals).toBeUndefined();
      expect(reader().listChains().map((chain) => chain.id)).toEqual([a, b]);
      expect(reader().headOf(planted)).toBeNull();
      expect(await reader().hashAt(planted, 1)).toBeNull();
      expect(await verify()).toMatchObject({ valid: true, entries: 2 });
      // Not deleted as a chain either.
      logger.removeChains([planted]);
      expect(fs.existsSync(chainFile(planted))).toBe(true);
    });

    it('a chain dated in the last millisecond there is an id for: the write fails, and no file is made that a reader would not list', async () => {
      fs.mkdirSync(path.join(dir, 'chains'));
      const last = '9999-12-31T23-59-59-999Z-00000000';
      fs.writeFileSync(chainFile(last), '');
      const logger = new AuditLogger({ logDir: dir });
      await expect(logger.logCredentialAccess('s', 'agent', access)).rejects.toThrow(/9999-12-31T23-59-59-999Z-00000000.*Fix: /s);
      expect(fs.readdirSync(path.join(dir, 'chains'))).toEqual([`${last}.jsonl`]);
      expect(logger.getPosition()).toEqual({ chain: null, lastSeq: 0, lastHash: GENESIS });
      // With the file gone the same logger writes.
      fs.rmSync(chainFile(last));
      expect((await logger.logCredentialAccess('s', 'agent', access))!.seq).toBe(1);
      expect(await verify()).toMatchObject({ valid: true, entries: 1 });
    });

    it('chainOlder: by id, and the legacy chain before every other', () => {
      const [a, b] = ['2026-01-01T00-00-00-000Z-ffffffff', '2026-01-01T00-00-00-001Z-00000000'];
      expect(chainOlder(a, b)).toBe(true);
      expect(chainOlder(b, a)).toBe(false);
      expect(chainOlder(a, a)).toBe(false);
      expect(chainOlder(LEGACY_CHAIN, a)).toBe(true);
      expect(chainOlder(a, LEGACY_CHAIN)).toBe(false);
      expect(chainOlder(LEGACY_CHAIN, LEGACY_CHAIN)).toBe(false);
    });
  });

  describe('which chains are deleted, and by whom', () => {
    /** Five chains of three entries each, each by a logger of its own. */
    async function five(): Promise<string[]> {
      const made: string[] = [];
      for (let i = 0; i < 5; i++) made.push(await chainOf(3));
      return made;
    }
    /** The rule as stated: the oldest chains, older than `own`, until what is left fits. */
    function expected(chains: Array<{ id: string; bytes: number }>, budget: number, own: string): string[] {
      let total = chains.reduce((n, chain) => n + chain.bytes, 0);
      const out: string[] = [];
      for (const chain of chains) {
        if (total <= budget || !chainOlder(chain.id, own)) break;
        out.push(chain.id);
        total -= chain.bytes;
      }
      return out;
    }
    /** A size limit under which what `five()` made is about half as much again as is kept. */
    const tight = () => {
      const total = reader().listChains().reduce((n, chain) => n + chain.bytes, 0);
      // budget = maxLogSizeBytes * 1.1; no chain here reaches maxLogSizeBytes.
      return { maxLogSizeBytes: Math.round((total * 0.7) / 1.1), maxArchives: 0.1 };
    };

    it('pruneCandidates lists the oldest chains that do not fit, and nothing before this logger has a chain', async () => {
      const made = await five();
      const options = tight();
      const logger = new AuditLogger({ logDir: dir, ...options, selfPrune: false });
      expect(logger.pruneCandidates()).toEqual([]);
      await fill(logger, 1);
      const own = logger.getPosition().chain!;
      const candidates = logger.pruneCandidates();
      expect(candidates).toEqual(expected(logger.listChains(), options.maxLogSizeBytes * 1.1, own));
      expect(candidates.length).toBeGreaterThanOrEqual(1);
      expect(candidates.length).toBeLessThan(5);
      expect(candidates).toEqual(made.slice(0, candidates.length));
      // selfPrune: false and no gate: nothing is deleted.
      expect(ids()).toEqual([...made, own]);
    });

    it('with nothing gating, the logger deletes them itself when its chain begins; what is left verifies and the pruned chain a kept one sealed is named', async () => {
      const made = await five();
      const options = tight();
      const logger = new AuditLogger({ logDir: dir, ...options });
      let pruned = 0;
      logger.onPruned(() => { pruned++; });
      await fill(logger, 1);
      const own = logger.getPosition().chain!;
      const kept = ids();
      const gone = made.filter((id) => !kept.includes(id));
      expect(gone.length).toBeGreaterThanOrEqual(1);
      expect(kept).toEqual([...made.slice(gone.length), own]);
      expect(pruned).toBe(1);
      // The entry that says what was deleted takes room of its own, so the rule is asked about what is on disk now.
      expect(logger.pruneCandidates()).toEqual(expected(logger.listChains(), options.maxLogSizeBytes * 1.1, own));
      const result = await verify();
      expect(result.valid).toBe(true);
      // The oldest kept chain sealed the newest deleted one.
      expect(result.missing).toEqual([gone[gone.length - 1]]);
      // More entries in the same chain delete nothing more: the budget is looked at when a chain begins.
      await fill(logger, 3);
      expect(ids()).toEqual(kept);
      expect(pruned).toBe(1);
    });

    it('with a gate, the gate is told and nothing is deleted until it calls removeChains', async () => {
      const made = await five();
      const logger = new AuditLogger({ logDir: dir, ...tight() });
      const told: string[][] = [];
      let pruned = 0;
      logger.gatePruning((chains) => { told.push(chains); });
      logger.onPruned(() => { pruned++; });
      await fill(logger, 2);
      const own = logger.getPosition().chain!;
      expect(told).toHaveLength(1);
      expect(told[0]).toEqual(made.slice(0, told[0].length));
      expect(told[0].length).toBeGreaterThanOrEqual(1);
      expect(ids()).toEqual([...made, own]);
      expect(pruned).toBe(0);

      logger.removeChains(told[0]);
      expect(ids()).toEqual([...made.slice(told[0].length), own]);
      expect(pruned).toBe(1);
      // Asked again for chains that are gone: nothing happens, and nobody is told.
      logger.removeChains(told[0]);
      expect(pruned).toBe(1);

      // Without the gate the logger is back to deleting itself.
      logger.gatePruning(null);
      expect((await verify()).valid).toBe(true);
    });

    it('a gate that throws does not fail the write, and nothing is deleted', async () => {
      const made = await five();
      const logger = new AuditLogger({ logDir: dir, ...tight() });
      logger.gatePruning(() => { throw new Error('the anchor writer broke'); });
      const [entry] = await fill(logger, 1);
      expect(entry.seq).toBe(1);
      expect(ids()).toEqual([...made, logger.getPosition().chain!]);
    });

    it('a prune listener that throws does not fail the write', async () => {
      await five();
      const logger = new AuditLogger({ logDir: dir, ...tight() });
      logger.onPruned(() => { throw new Error('listener'); });
      const [entry] = await fill(logger, 1);
      expect(entry.seq).toBe(1);
      expect(ids().length).toBeLessThan(6);
      expect((await verify()).valid).toBe(true);
    });

    it('removeChains deletes only chains older than the one this logger writes', async () => {
      const [a, b] = [await chainOf(1), await chainOf(1)];
      const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
      // No chain of its own yet: nothing is older than it.
      logger.removeChains([a, b]);
      expect(ids()).toEqual([a, b]);

      await fill(logger, 1);
      const own = logger.getPosition().chain!;
      const newer = await chainOf(1);
      fs.writeFileSync(path.join(dir, 'outside.jsonl'), 'kept');
      fs.writeFileSync(path.join(dir, 'chains', 'notes.jsonl'), 'kept');
      let pruned = 0;
      logger.onPruned(() => { pruned++; });
      logger.removeChains([own, newer, '../outside', 'notes', '', LEGACY_CHAIN, '2000-01-01T00-00-00-000Z-00000000']);
      expect(ids()).toEqual([a, b, own, newer, 'notes'].sort());
      expect(fs.existsSync(path.join(dir, 'outside.jsonl'))).toBe(true);
      expect(pruned).toBe(0);

      logger.removeChains([b]);
      expect(ids()).toEqual([a, own, newer, 'notes'].sort());
      expect(pruned).toBe(1);
    });

    it('removeChains after the chain ended still goes by that chain', async () => {
      const a = await chainOf(1);
      const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
      await fill(logger, 1);
      const own = logger.endChain()!;
      logger.removeChains([a, own]);
      // What went is written down, and after a chain ended that entry begins the next one.
      expect(ids()).toEqual([own, logger.getPosition().chain!]);
    });

    it('a reader deletes nothing', async () => {
      const a = await chainOf(1);
      await chainOf(1);
      expect(() => reader().removeChains([a])).toThrow('opened for reading only');
      expect(reader().pruneCandidates()).toEqual([]);
      expect(ids()).toHaveLength(2);
    });

    it('a chain file that is full is never deleted to make room for itself: only chains before this logger\'s own go', async () => {
      const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 1 });
      const written = await fill(logger, 4);
      const own = logger.ownChains();
      // Each entry filled its file and the budget is two bytes: only the newest chain is left.
      expect(ids()).toEqual([own[3]]);
      expect(read(own[3])[0].hash).toBe(written[3].hash);
      const result = await verify();
      // The entry written, and the one that says what was deleted.
      expect(result).toMatchObject({ valid: true, entries: 2, missing: [own[2]] });
    });

    it.each([
      ['maxArchives 0', { maxLogSizeBytes: 1, maxArchives: 0 }, 4],
      ['maxArchives a negative number', { maxLogSizeBytes: 1, maxArchives: -1 }, 4],
      ['maxArchives not a number', { maxLogSizeBytes: 1, maxArchives: Number.NaN }, 4],
      ['maxArchives infinity', { maxLogSizeBytes: 1, maxArchives: Number.POSITIVE_INFINITY }, 4],
      ['maxLogSizeBytes 0', { maxLogSizeBytes: 0, maxArchives: 1 }, 1],
      ['maxLogSizeBytes a negative number', { maxLogSizeBytes: -5, maxArchives: 1 }, 1],
      ['maxLogSizeBytes not a number', { maxLogSizeBytes: Number.NaN, maxArchives: 1 }, 1],
    ])('everything is kept: %s', async (_name, options, files) => {
      const before = [await chainOf(2), await chainOf(2)];
      const logger = new AuditLogger({ logDir: dir, ...options });
      const told: string[][] = [];
      logger.gatePruning((chains) => { told.push(chains); });
      await fill(logger, 4);
      expect(logger.pruneCandidates()).toEqual([]);
      expect(told).toEqual([]);
      logger.gatePruning(null);
      logger.endChain();
      await fill(logger, 1);
      expect(ids()).toEqual([...before, ...logger.ownChains()]);
      expect(logger.ownChains()).toHaveLength(files + 1);
      expect(await verify()).toMatchObject({ valid: true, entries: 9, missing: [] });
    });

    it('a directory, a link and a pipe with a chain\'s name are not counted, not listed for deletion and not deleted', async () => {
      fs.mkdirSync(path.join(dir, 'chains'));
      const outside = path.join(dir, 'outside.jsonl');
      fs.writeFileSync(outside, 'x'.repeat(50_000));
      const names = ['2000-01-01T00-00-00-000Z-00000001', '2000-01-01T00-00-00-000Z-00000002', '2000-01-01T00-00-00-000Z-00000003'];
      fs.mkdirSync(chainFile(names[0]));
      fs.symlinkSync(outside, chainFile(names[1]));
      expect(spawnSync('mkfifo', [chainFile(names[2])]).status).toBe(0);
      const real = await chainOf(3);

      const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: 100_000, maxArchives: 0.0001 });
      await fill(logger, 1);
      expect(logger.listChains().map((chain) => chain.id)).toEqual([real, logger.getPosition().chain!]);
      expect(logger.pruneCandidates()).toEqual([]);
      logger.removeChains(names);
      for (const name of names) expect(fs.lstatSync(chainFile(name), { throwIfNoEntry: false })).toBeDefined();
      expect(fs.readFileSync(outside, 'utf-8')).toHaveLength(50_000);
    });
  });

  describe('the log an earlier version wrote', () => {
    /** Entries 1 to 3 in an archive, 4 to 6 in the current file. */
    function earlierLog(): any[] {
      fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
      const first = earlier(3);
      const second = earlier(3, { firstSeq: 4, previous: first[2].hash });
      write(archive('2025-01-01T00-00-00-000Z'), first);
      write(current(), second);
      return [...first, ...second];
    }
    const earlierBytes = () => fs.statSync(current()).size + fs.readdirSync(path.join(dir, 'archive')).reduce((n, name) => n + fs.statSync(path.join(dir, 'archive', name)).size, 0);

    it('is read as one chain, legacy, older than every other', async () => {
      const old = earlierLog();
      const r = reader();
      expect(r.listChains()).toEqual([{ id: LEGACY_CHAIN, bytes: earlierBytes() }]);
      expect(r.headOf(LEGACY_CHAIN)).toEqual({ seq: 6, hash: old[5].hash, from: 1 });
      expect(await r.hashAt(LEGACY_CHAIN, 2)).toBe(old[1].hash);
      expect(await r.hashAt(LEGACY_CHAIN, 5)).toBe(old[4].hash);
      expect(await r.hashAt(LEGACY_CHAIN, 7)).toBeNull();
      expect((await r.getEntries()).map((e) => e.id)).toEqual(old.map((e) => e.id));
      const result = await r.verifyChain();
      expect(result).toMatchObject({ valid: true, errors: [], entries: 6, missing: [] });
      expect(result.chains).toEqual([{ id: LEGACY_CHAIN, entries: 6, firstSeq: 1, lastSeq: 6, lastHash: old[5].hash, seals: {}, cut: false, bytes: earlierBytes(), errors: [] }]);
    });

    it('is never written again: a logger begins a chain of its own at 1, which seals it with where it begins', async () => {
      const old = earlierLog();
      const before = [fs.readFileSync(current(), 'utf-8'), fs.readFileSync(archive('2025-01-01T00-00-00-000Z'), 'utf-8')];
      const logger = new AuditLogger({ logDir: dir });
      const [first, second] = await fill(logger, 2);
      expect(first.seq).toBe(1);
      expect(first.previousHash).toBe(GENESIS);
      expect(first.chain.seals).toEqual({ [LEGACY_CHAIN]: { seq: 6, hash: old[5].hash, from: 1 } });
      expect(second.seq).toBe(2);
      expect([fs.readFileSync(current(), 'utf-8'), fs.readFileSync(archive('2025-01-01T00-00-00-000Z'), 'utf-8')]).toEqual(before);
      expect(fs.readdirSync(dir).sort()).toEqual(['archive', 'chains', 'current.jsonl']);
      expect(logger.sealedByOwn()).toEqual(new Map([[LEGACY_CHAIN, 6]]));
      expect(logger.listChains().map((chain) => chain.id)).toEqual([LEGACY_CHAIN, logger.getPosition().chain!]);
      expect(await verify()).toMatchObject({ valid: true, entries: 8, missing: [] });
      // Entries are listed in the order of their times: the earlier log first.
      expect((await reader().getEntries()).map((e) => e.id)).toEqual([...old.map((e) => e.id), first.id, second.id]);
    });

    it('is sealed once: later chains seal the chains before them, not the legacy log again', async () => {
      earlierLog();
      const a = await chainOf(1);
      const b = await chainOf(1);
      const logger = new AuditLogger({ logDir: dir });
      const [first] = await fill(logger, 1);
      expect(Object.keys(read(a)[0].chain.seals)).toEqual([LEGACY_CHAIN]);
      expect(Object.keys(read(b)[0].chain.seals)).toEqual([a]);
      expect(Object.keys(first.chain.seals)).toEqual([b]);
      // Only what this logger's own first entry says: the chain before it. The legacy log is the first chain's to vouch for.
      expect(logger.sealedByOwn()).toEqual(new Map([[b, 1]]));
    });

    it('a current file whose last line has no line break (a writer killed mid-entry) is cut, not an error: the whole entries count, and the first chain seals the last of them', async () => {
      const old = earlierLog();
      const text = fs.readFileSync(current(), 'utf-8');
      fs.appendFileSync(current(), '{"id":"old-7-0","seq":7,"timestamp":"2020-09-13T12:26:40.006Z","type":"credential_acc');
      const r = reader();
      const result = await r.verifyChain();
      expect(result).toMatchObject({ valid: true, errors: [], entries: 6, missing: [] });
      expect(result.chains).toEqual([{ id: LEGACY_CHAIN, entries: 6, firstSeq: 1, lastSeq: 6, lastHash: old[5].hash, seals: {}, cut: true, bytes: earlierBytes(), errors: [] }]);
      expect(r.headOf(LEGACY_CHAIN)).toEqual({ seq: 6, hash: old[5].hash, from: 1 });
      expect((await r.getEntries()).map((e) => e.id)).toEqual(old.map((e) => e.id));

      const logger = new AuditLogger({ logDir: dir });
      const [first] = await fill(logger, 1);
      expect(first.chain.seals).toEqual({ [LEGACY_CHAIN]: { seq: 6, hash: old[5].hash, from: 1 } });
      // The earlier log is not written, the part of a line included.
      expect(fs.readFileSync(current(), 'utf-8')).toBe(text + '{"id":"old-7-0","seq":7,"timestamp":"2020-09-13T12:26:40.006Z","type":"credential_acc');
      const after = await verify();
      expect(after).toMatchObject({ valid: true, entries: 7 });
      expect(after.chains.map((chain) => chain.cut)).toEqual([true, false]);
      logger.close();
    });

    it('a current file that is nothing but part of a line holds no entry and is no error; the archives before it are the log', async () => {
      const old = earlierLog();
      fs.writeFileSync(current(), '{"id":"old-4-0","seq":4,"times');
      const result = await verify();
      expect(result).toMatchObject({ valid: true, entries: 3 });
      expect(result.chains[0]).toMatchObject({ id: LEGACY_CHAIN, cut: true, lastSeq: 3, lastHash: old[2].hash });
    });

    it('only the current file can end in part of a line: an archive that does was not left by a writer stopped mid-entry, and is an error', async () => {
      earlierLog();
      fs.appendFileSync(archive('2025-01-01T00-00-00-000Z'), '{"id":"torn');
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toBe('Archive audit-2025-01-01T00-00-00-000Z.jsonl entry 3: failed to parse JSON');
      expect(result.chains[0].cut).toBe(false);
    });

    it('a whole line in the current file that is not an entry is still an error, with or without a cut line after it', async () => {
      earlierLog();
      fs.appendFileSync(current(), 'not an entry\n{"id":"torn');
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual(['Entry 3: failed to parse JSON']);
      expect(result.chains[0].cut).toBe(true);
    });

    it.each([
      ['an entry in the current file edited', () => {
        const lines = entriesOfFile(current());
        lines[1].sessionId = 'forged';
        write(current(), lines);
      }, /^Entry 1: hash mismatch/],
      ['an entry in an archive edited', () => {
        const lines = entriesOfFile(archive('2025-01-01T00-00-00-000Z'));
        lines[0].agentId = 'forged';
        write(archive('2025-01-01T00-00-00-000Z'), lines);
      }, /^Archive audit-2025-01-01T00-00-00-000Z\.jsonl entry 0: hash mismatch/],
      ['its last entry removed', () => {
        write(current(), entriesOfFile(current()).slice(0, 2));
      }, /^Chain legacy is not what chain \S+ sealed: at sequence 6 it has no entry$/],
      ['its current file emptied', () => {
        fs.writeFileSync(current(), '');
      }, /^Chain legacy is not what chain \S+ sealed: at sequence 6 it has no entry$/],
      ['its current file deleted, the archive left', () => {
        fs.rmSync(current());
      }, /^Chain legacy is not what chain \S+ sealed: at sequence 6 it has no entry$/],
      ['its archive deleted, so that it begins later', () => {
        fs.rmSync(archive('2025-01-01T00-00-00-000Z'));
      }, /^Chain legacy begins at sequence 4; it began at 1 when chain \S+ sealed it$/],
      ['an entry in the middle removed', () => {
        const lines = entriesOfFile(current());
        write(current(), [lines[0], lines[2]]);
      }, /^Entry 1: sequence gap \(expected 5, got 6\)$/],
      ['rebuilt with other entries, as long as before', () => {
        fs.rmSync(archive('2025-01-01T00-00-00-000Z'));
        write(current(), earlier(6).map((e) => rehash({ ...e, sessionId: 'rebuilt' })).reduce((out: any[], e) => {
          const linked = rehash({ ...e, previousHash: out.length ? out[out.length - 1].hash : GENESIS });
          return [...out, linked];
        }, []));
      }, /^Chain legacy is not what chain \S+ sealed: at sequence 6 it has hash [0-9a-f]{64}, not [0-9a-f]{64}$/],
    ])('once sealed, a change to it is found: %s', async (_name, change, error) => {
      earlierLog();
      await chainOf(1);
      expect((await verify()).valid).toBe(true);
      change();
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => error.test(e))).toBe(true);
    });

    it('deleted whole after it was sealed, it is named as missing, as it is after pruning', async () => {
      earlierLog();
      await chainOf(1);
      fs.rmSync(current());
      fs.rmSync(path.join(dir, 'archive'), { recursive: true });
      expect(await verify()).toMatchObject({ valid: true, missing: [LEGACY_CHAIN] });
    });

    it('is the first to be deleted, and goes whole: its files, and what the earlier version left beside them', async () => {
      earlierLog();
      for (const name of ['current.wal', 'write.lock', 'write.waiting']) fs.writeFileSync(path.join(dir, name), 'left over');
      fs.writeFileSync(path.join(dir, 'archive', 'notes.txt'), 'not an archive');
      fs.mkdirSync(path.join(dir, 'integrity'));
      const a = await chainOf(2);

      const total = reader().listChains().reduce((n, chain) => n + chain.bytes, 0);
      const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: total, maxArchives: 0.01 });
      const told: string[][] = [];
      logger.gatePruning((chains) => { told.push(chains); });
      await fill(logger, 1);
      // Both parts of the earlier log count as one chain: deleting it alone is enough.
      expect(told).toEqual([[LEGACY_CHAIN]]);
      expect(fs.existsSync(current())).toBe(true);

      logger.removeChains([LEGACY_CHAIN]);
      expect(fs.readdirSync(dir).sort()).toEqual(['archive', 'chains', 'integrity']);
      expect(fs.readdirSync(path.join(dir, 'archive'))).toEqual(['notes.txt']);
      expect(logger.listChains().map((chain) => chain.id)).toEqual([a, logger.getPosition().chain!]);
      expect(await verify()).toMatchObject({ valid: true, entries: 4, missing: [LEGACY_CHAIN] });
    });

    it('a logger without a chain of its own does not delete it', async () => {
      earlierLog();
      const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 1 });
      logger.removeChains([LEGACY_CHAIN]);
      expect(fs.existsSync(current())).toBe(true);
      expect(fs.readdirSync(path.join(dir, 'archive'))).toHaveLength(1);
    });

    it('one that begins after sequence 1 (its beginning was pruned by the version that wrote it) is sealed with where it begins', async () => {
      const old = earlier(3, { firstSeq: 41, previous: 'c'.repeat(64) });
      write(current(), old);
      expect(reader().headOf(LEGACY_CHAIN)).toEqual({ seq: 43, hash: old[2].hash, from: 41 });
      const [first] = await fill(new AuditLogger({ logDir: dir }), 1);
      expect(first.chain.seals).toEqual({ [LEGACY_CHAIN]: { seq: 43, hash: old[2].hash, from: 41 } });
      const result = await verify();
      expect(result).toMatchObject({ valid: true, entries: 4 });
      expect(result.chains[0]).toMatchObject({ id: LEGACY_CHAIN, firstSeq: 41, lastSeq: 43 });
    });

    it('entries without a sequence number count by position, and are sealed at that position', async () => {
      const old = earlier(4, { numbered: false });
      write(current(), old);
      const r = reader();
      expect(r.headOf(LEGACY_CHAIN)).toEqual({ seq: 4, hash: old[3].hash, from: 1 });
      expect(await r.hashAt(LEGACY_CHAIN, 3)).toBe(old[2].hash);
      const [first] = await fill(new AuditLogger({ logDir: dir }), 1);
      expect(first.chain.seals).toEqual({ [LEGACY_CHAIN]: { seq: 4, hash: old[3].hash, from: 1 } });
      // The old entries are not rewritten.
      expect(entriesOfFile(current())).toEqual(old);
      expect(await verify()).toMatchObject({ valid: true, entries: 5 });
    });

    it('numbered entries after unnumbered ones go on from the position; an unnumbered one after a numbered one is an error', async () => {
      const unnumbered = earlier(2, { numbered: false });
      const numbered = earlier(2, { firstSeq: 3, previous: unnumbered[1].hash });
      write(current(), [...unnumbered, ...numbered]);
      expect(await verify()).toMatchObject({ valid: true, entries: 4 });
      expect(reader().headOf(LEGACY_CHAIN)).toEqual({ seq: 4, hash: numbered[1].hash, from: 1 });

      const { seq: _seq, ...rest } = numbered[1];
      write(current(), [...unnumbered, numbered[0], rehash(rest)]);
      expect((await verify()).errors).toEqual(['Entry 3: sequence number missing (expected 4)']);
    });

    it('archives written before entries were numbered, each a chain from the beginning: every file is checked, and the log is the newest of them', async () => {
      // Before entries carried a number a rotation began the chain again, so
      // each archive starts from the genesis hash at position 1.
      fs.mkdirSync(path.join(dir, 'archive'));
      const [first, second, newest] = [earlier(2, { numbered: false }), earlier(3, { numbered: false }), earlier(4, { numbered: false })];
      write(archive('2025-01-01T00-00-00-000Z'), first);
      write(archive('2025-06-01T00-00-00-000Z'), second);
      write(current(), newest);
      const r = reader();
      const result = await r.verifyChain();
      expect(result.errors).toEqual([]);
      expect(result.chains[0]).toMatchObject({ id: LEGACY_CHAIN, firstSeq: 1, lastSeq: 4, lastHash: newest[3].hash });
      expect(r.headOf(LEGACY_CHAIN)).toEqual({ seq: 4, hash: newest[3].hash, from: 1 });
      expect(await r.hashAt(LEGACY_CHAIN, 4)).toBe(newest[3].hash);

      const [entry] = await fill(new AuditLogger({ logDir: dir }), 1);
      expect(entry.chain.seals).toEqual({ [LEGACY_CHAIN]: { seq: 4, hash: newest[3].hash, from: 1 } });
      expect((await verify()).valid).toBe(true);

      // An edit inside one of the older files is still found.
      const lines = entriesOfFile(archive('2025-01-01T00-00-00-000Z'));
      lines[1].sessionId = 'forged';
      write(archive('2025-01-01T00-00-00-000Z'), lines);
      expect((await verify()).errors).toEqual([expect.stringMatching(/^Archive audit-2025-01-01T00-00-00-000Z\.jsonl entry 1: hash mismatch/)]);
    });

    it('an archive that does not go on from the one before it, without beginning again at 1, is an error', async () => {
      fs.mkdirSync(path.join(dir, 'archive'));
      const first = earlier(3);
      write(archive('2025-01-01T00-00-00-000Z'), first);
      // Sequence 4 is not there.
      write(current(), earlier(2, { firstSeq: 5, previous: 'd'.repeat(64) }));
      expect((await verify()).errors).toEqual(['The log starts at sequence 5, but Archive audit-2025-01-01T00-00-00-000Z.jsonl ends at sequence 3']);
      // The right number, the wrong link.
      write(current(), earlier(2, { firstSeq: 4, previous: 'd'.repeat(64) }));
      expect((await verify()).errors).toEqual([
        `The log does not link to Archive audit-2025-01-01T00-00-00-000Z.jsonl: previousHash mismatch at sequence 4 (expected ${first[2].hash}, got ${'d'.repeat(64)})`,
      ]);
    });

    it('a first entry at sequence 1 must start from the genesis hash', async () => {
      const other = 'f'.repeat(64);
      write(current(), earlier(2, { previous: other }));
      expect((await verify()).errors).toEqual([`Entry 0: previousHash mismatch (expected ${GENESIS}, got ${other})`]);
    });

    it('a file in the archive directory without an archive\'s name is no part of it', async () => {
      const old = earlierLog();
      fs.writeFileSync(path.join(dir, 'archive', 'audit-zzz.jsonl'), 'not an entry\n');
      fs.writeFileSync(path.join(dir, 'archive', 'audit-9999.jsonl'), 'not an entry\n');
      fs.writeFileSync(path.join(dir, 'archive', 'notes.txt'), 'not an entry\n');
      expect(await verify()).toMatchObject({ valid: true, entries: 6 });
      expect(reader().headOf(LEGACY_CHAIN)).toEqual({ seq: 6, hash: old[5].hash, from: 1 });
    });

    it.each(['a link', 'a pipe', 'a directory'])('%s at current.jsonl is not read as a log, and a write does not wait on it', async (kind) => {
      const outside = path.join(os.tmpdir(), `aq-seq-outside-${process.pid}.jsonl`);
      try {
        write(outside, earlier(3));
        if (kind === 'a link') fs.symlinkSync(outside, current());
        else if (kind === 'a pipe') expect(spawnSync('mkfifo', [current()]).status).toBe(0);
        else fs.mkdirSync(current());
        const r = reader();
        expect(r.listChains()).toEqual([]);
        expect(r.headOf(LEGACY_CHAIN)).toBeNull();
        expect(await r.getEntries()).toEqual([]);
        const started = Date.now();
        const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 1 });
        const [first] = await fill(logger, 2);
        expect(Date.now() - started).toBeLessThan(1500);
        expect(first.chain.seals).toBeUndefined();
        logger.removeChains([LEGACY_CHAIN]);
        expect(fs.lstatSync(current(), { throwIfNoEntry: false })).toBeDefined();
        expect(entriesOfFile(outside)).toHaveLength(3);
      } finally {
        fs.rmSync(outside, { force: true });
      }
    });
  });

  describe('verifyChain: what a chain file must be', () => {
    it.each([
      ['zero', 0],
      ['negative', -3],
      ['a fraction', 1.5],
      ['a string', '2'],
      ['null', null],
    ])('rejects a sequence number that is %s', async (_name, seq) => {
      const id = await chainOf(2);
      const lines = read(id);
      lines[1].seq = seq;
      write(chainFile(id), lines);
      const { valid, errors: found } = await verify();
      expect(valid).toBe(false);
      expect(found[0]).toBe(`Chain ${id} entry 1: invalid sequence number ${JSON.stringify(seq)}`);
    });

    it('an entry without a sequence number after numbered ones is an error', async () => {
      const id = await chainOf(2);
      const lines = read(id);
      const { seq: _seq, ...rest } = lines[1];
      write(chainFile(id), [lines[0], rehash(rest)]);
      expect((await verify()).errors).toEqual([`Chain ${id} entry 1: sequence number missing (expected 2)`]);
    });

    it('reports a line that is JSON but not an entry, and one that is not JSON, and counts both as positions', async () => {
      const id = await chainOf(3);
      const lines = fs.readFileSync(chainFile(id), 'utf-8').trim().split('\n');
      fs.writeFileSync(chainFile(id), ['null', lines[1], '{"cut', ''].join('\n'));
      const result = await verify();
      expect(result.errors).toEqual([`Chain ${id} entry 0: failed to parse JSON`, `Chain ${id} entry 2: failed to parse JSON`]);
      expect(result).toMatchObject({ valid: false, entries: 3 });
      expect(result.chains[0]).toMatchObject({ entries: 3, firstSeq: 1, lastSeq: 3, lastHash: GENESIS, cut: false });
      expect(await reader().hashAt(id, 1)).toBeNull();
      expect(await reader().hashAt(id, 2)).toBe(JSON.parse(lines[1]).hash);
      // The listing leaves out what is not an entry.
      expect(await reader().getEntries()).toHaveLength(1);
    });

    it('a first entry must start from the genesis hash, also when everything after it is linked to it', async () => {
      const id = await chainOf(2);
      const lines = read(id);
      const other = 'f'.repeat(64);
      const first = rehash({ ...lines[0], previousHash: other });
      const second = rehash({ ...lines[1], previousHash: first.hash });
      write(chainFile(id), [first, second]);
      expect((await verify()).errors).toEqual([`Chain ${id} entry 0: previousHash mismatch (expected ${GENESIS}, got ${other})`]);
    });

    it('a chain must begin at sequence 1: one whose beginning was cut off is an error, however well the rest links', async () => {
      const id = await chainOf(4);
      const lines = read(id);
      write(chainFile(id), lines.slice(2));
      const found = (await verify()).errors;
      expect(found).toContain(`Chain ${id} begins at sequence 3, not at 1`);
      expect(found).toContain(`Chain ${id}: its first entry names chain null`);
    });

    it('a first entry names the chain its file is: a copy under another chain\'s name is an error', async () => {
      const id = await chainOf(2);
      const copy = id.replace(/-[0-9a-f]{8}$/, '-0badc0de');
      fs.copyFileSync(chainFile(id), chainFile(copy));
      expect((await verify()).errors).toEqual([`Chain ${copy}: its first entry names chain ${JSON.stringify(id)}`]);
    });

    it('a chain file that cannot be read is an error, and the others are still read', async () => {
      if (process.getuid?.() === 0) return; // root reads any file
      const a = await chainOf(2);
      const b = await chainOf(1);
      fs.chmodSync(chainFile(a), 0o000);
      try {
        const result = await verify();
        expect(result.valid).toBe(false);
        expect(result.errors).toContain(`Chain ${a}: its file cannot be read`);
        expect(result.chains.map((c) => c.entries)).toEqual([0, 1]);
        expect((await reader().getEntries()).map((e) => e.chain?.id)).toEqual([b]);
      } finally {
        fs.chmodSync(chainFile(a), 0o600);
      }
    });
  });

  describe('entry listener', () => {
    it('is called once per entry written, and not at all once removed', async () => {
      const logger = new AuditLogger({ logDir: dir });
      const seen: number[] = [];
      logger.onEntryWritten(() => seen.push(logger.getPosition().lastSeq));
      await fill(logger, 3);
      expect(seen).toEqual([1, 2, 3]);
      logger.onEntryWritten(null);
      await fill(logger, 1);
      expect(seen).toEqual([1, 2, 3]);
    });

    it('hears the entry that filled the file while the chain it is in is still the position', async () => {
      const logger = new AuditLogger({ logDir: dir, maxLogSizeBytes: 1, maxArchives: 0 });
      const seen: Array<{ chain: string | null; lastSeq: number }> = [];
      logger.onEntryWritten(() => seen.push({ chain: logger.getPosition().chain, lastSeq: logger.getPosition().lastSeq }));
      await fill(logger, 2);
      expect(seen).toEqual(logger.ownChains().map((chain) => ({ chain, lastSeq: 1 })));
    });

    it('a listener that throws does not fail the write or lose the entry', async () => {
      const logger = new AuditLogger({ logDir: dir });
      logger.onEntryWritten(() => { throw new Error('listener broke'); });
      const entry = await logger.logCredentialAccess('s', 'agent', access);
      expect(entry!.seq).toBe(1);
      expect(read(logger.getPosition().chain!)).toHaveLength(1);
    });

    it('a disabled logger writes nothing and calls nothing', async () => {
      const logger = new AuditLogger({ logDir: path.join(dir, 'off'), enabled: false });
      let calls = 0;
      logger.onEntryWritten(() => { calls++; });
      expect(await logger.logCredentialAccess('s', 'agent', access)).toBeNull();
      expect(calls).toBe(0);
      expect(logger.getPosition()).toEqual({ chain: null, lastSeq: 0, lastHash: GENESIS });
      expect(fs.existsSync(path.join(dir, 'off'))).toBe(false);
    });
  });
});
