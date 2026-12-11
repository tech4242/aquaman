/**
 * The audit anchor: reading and writing the record, comparing the log with
 * it, the writer a serving process runs (debounce, idle, failure, shutdown,
 * forward only, several writers on one record), and what `audit verify` and
 * `audit accept` do with it.
 *
 * The record holds one line per chain that nothing has sealed yet. The store
 * is a MemoryStore behind a counter, so each test can say exactly how many
 * times the backend was written to.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogger, MemoryStore, computeChainedHash, type CredentialStore } from 'aquaman-core';
import {
  AUDIT_ANCHOR_KEY,
  AuditAnchorFormatError,
  DEFAULT_ANCHOR_INTERVAL_SECONDS,
  RESERVED_SERVICE,
  acceptAuditLog,
  compareLogWithAnchor,
  createAuditAnchorWriter,
  readAuditAnchor,
  resolveAnchorInterval,
  startAuditAnchor,
  verifyAuditLog,
  writeAuditAnchor,
  type AuditAnchor,
} from 'aquaman-proxy';
import { CountingStore } from '../helpers/counting-store.js';
import { chainFilesOf, entriesOfFile } from '../helpers/audit-log.js';

const access = { service: 'github', operation: 'use' as const, success: true };
const INTERVAL = 60;
const HASH = 'ab'.repeat(32);
const AT = '2026-11-18T10:00:00.000Z';
/** Chain ids that are on no disk. */
const GONE = '2026-01-01T00-00-00-000Z-0badc0de';
const LATER = '2099-01-01T00-00-00-000Z-0badc0de';

describe('audit anchor', () => {
  let dir: string;
  let logger: AuditLogger;
  let inner: MemoryStore;
  let store: CountingStore;
  let reports: string[];
  let opened: AuditLogger[];

  const fill = async (count: number, to: AuditLogger = logger) => {
    for (let i = 0; i < count; i++) await to.logCredentialAccess('s', 'agent', access);
  };
  /** Another logger on the same directory: another process, or the same one started again. */
  const another = (options: Partial<ConstructorParameters<typeof AuditLogger>[0]> = {}) => {
    const l = new AuditLogger({ logDir: dir, ...options });
    opened.push(l);
    return l;
  };
  const chainOf = (l: AuditLogger = logger): string => l.getPosition().chain!;
  const fileOf = (chain: string) => path.join(dir, 'chains', `${chain}.jsonl`);
  const headOf = (l: AuditLogger = logger) => ({ seq: l.getPosition().lastSeq, hash: l.getPosition().lastHash });
  const stored = async (): Promise<AuditAnchor | null> => {
    const raw = await inner.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
    return raw === null ? null : JSON.parse(raw);
  };
  const raw = () => inner.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
  const writer = (overrides: { store?: CredentialStore; logger?: AuditLogger; intervalSeconds?: number } = {}) =>
    createAuditAnchorWriter({
      logger: overrides.logger ?? logger,
      store: overrides.store ?? store,
      intervalSeconds: overrides.intervalSeconds ?? INTERVAL,
      report: (line) => reports.push(line),
    });
  /** Let the interval pass, and everything the timer started settle. */
  const pass = (seconds = INTERVAL) => vi.advanceTimersByTimeAsync(seconds * 1000);
  const verify = (opts: { anchoring?: boolean; chainOnly?: boolean; openStore?: () => Promise<CredentialStore> } = {}) =>
    verifyAuditLog({ logger: another({ readOnly: true }), openStore: opts.openStore ?? (async () => store), anchoring: opts.anchoring ?? true, chainOnly: opts.chainOnly });
  /** Change what an entry says and leave its hash: what editing the file does. */
  const alter = (file: string) => fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('"github"', '"gitlab"'));

  beforeEach(async () => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-anchor-'));
    opened = [];
    logger = another();
    await logger.initialize();
    inner = new MemoryStore();
    store = new CountingStore(inner);
    reports = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const l of opened) l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('resolveAnchorInterval', () => {
    it.each([
      ['unset', {}, DEFAULT_ANCHOR_INTERVAL_SECONDS],
      ['unset, keychain', { credentials: { backend: 'keychain' } }, DEFAULT_ANCHOR_INTERVAL_SECONDS],
      ['unset, 1password (a write can prompt)', { credentials: { backend: '1password' } }, 900],
      ['unset, bitwarden', { credentials: { backend: 'bitwarden' } }, 900],
      ['unset, keeper', { credentials: { backend: 'keeper' } }, 900],
      ['set, 1password', { audit: { anchorIntervalSeconds: 30 }, credentials: { backend: '1password' } }, 30],
      ['no audit section', { audit: undefined }, 60],
      ['a number', { audit: { anchorIntervalSeconds: 5 } }, 5],
      ['a fraction', { audit: { anchorIntervalSeconds: 0.5 } }, 0.5],
      ['zero (off)', { audit: { anchorIntervalSeconds: 0 } }, 0],
      ['negative (off)', { audit: { anchorIntervalSeconds: -10 } }, 0],
      ['a string', { audit: { anchorIntervalSeconds: '30' } }, 60],
      ['not a number', { audit: { anchorIntervalSeconds: Number.NaN } }, 60],
      ['infinity', { audit: { anchorIntervalSeconds: Number.POSITIVE_INFINITY } }, 60],
    ])('%s', (_name, config, expected) => {
      expect(resolveAnchorInterval(config as any)).toBe(expected);
    });
  });

  describe('the stored value', () => {
    it('is written through the store under the reserved service, and read back', async () => {
      vi.setSystemTime(new Date(AT));
      const written = await writeAuditAnchor(store, { chains: { [GONE]: { seq: 7, hash: HASH } } });
      expect(written).toEqual({ v: 2, chains: { [GONE]: { seq: 7, hash: HASH } }, at: AT });
      expect('from' in written).toBe(false);
      expect(store.sets).toBe(1);
      expect(await inner.list()).toEqual([{ service: 'aquaman_internal', key: 'audit_anchor' }]);
      expect(await readAuditAnchor(store)).toEqual(written);
    });

    it('holds a line per chain, and nothing of a line but its sequence, hash and (for the earlier log) beginning', async () => {
      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify({
        v: 2, at: AT, extra: 'x',
        chains: { [GONE]: { seq: 7, hash: HASH, note: 'x' }, legacy: { seq: 3, hash: HASH, from: 2 } },
      }));
      expect(await readAuditAnchor(store)).toEqual({ v: 2, at: AT, chains: { [GONE]: { seq: 7, hash: HASH }, legacy: { seq: 3, hash: HASH, from: 2 } } });
    });

    it('is null when there is none', async () => {
      expect(await readAuditAnchor(store)).toBeNull();
    });

    it.each([
      ['not JSON', 'nope'],
      ['JSON null', 'null'],
      ['a string', '"anchor"'],
      ['an empty object', '{}'],
      ['another version', JSON.stringify({ v: 3, chains: {}, at: AT })],
      ['version 2 with the fields of version 1', JSON.stringify({ v: 2, seq: 1, hash: HASH, at: AT })],
      ['chains that are a list', JSON.stringify({ v: 2, chains: [{ seq: 1, hash: HASH }], at: AT })],
      ['chains that are null', JSON.stringify({ v: 2, chains: null, at: AT })],
      ['a line that is null', JSON.stringify({ v: 2, chains: { [GONE]: null }, at: AT })],
      ['a sequence of 0', JSON.stringify({ v: 2, chains: { [GONE]: { seq: 0, hash: HASH } }, at: AT })],
      ['a sequence that is a string', JSON.stringify({ v: 2, chains: { [GONE]: { seq: '4', hash: HASH } }, at: AT })],
      ['a sequence that is a fraction', JSON.stringify({ v: 2, chains: { [GONE]: { seq: 1.5, hash: HASH } }, at: AT })],
      ['a short hash', JSON.stringify({ v: 2, chains: { [GONE]: { seq: 4, hash: 'abcd' } }, at: AT })],
      ['a hash in capitals', JSON.stringify({ v: 2, chains: { [GONE]: { seq: 4, hash: HASH.toUpperCase() } }, at: AT })],
      ['a hash that is not a string', JSON.stringify({ v: 2, chains: { [GONE]: { seq: 4, hash: 5 } }, at: AT })],
      ['one good line and one bad one', JSON.stringify({ v: 2, chains: { [GONE]: { seq: 4, hash: HASH }, [LATER]: { seq: 4 } }, at: AT })],
      ['a line whose beginning is 0', JSON.stringify({ v: 2, chains: { legacy: { seq: 4, hash: HASH, from: 0 } }, at: AT })],
      ['no time', JSON.stringify({ v: 2, chains: {} })],
      ['a time that is a number', JSON.stringify({ v: 2, chains: {}, at: 5 })],
      ['a `from` that is a number', JSON.stringify({ v: 2, chains: {}, from: 4, at: AT })],
      ['a `from` that is null', JSON.stringify({ v: 2, chains: {}, from: null, at: AT })],
      ['version 1 with a sequence of 0', JSON.stringify({ v: 1, seq: 0, hash: HASH, at: AT })],
      ['version 1 with a short hash', JSON.stringify({ v: 1, seq: 4, hash: 'abcd', at: AT })],
      ['version 1 without a time', JSON.stringify({ v: 1, seq: 4, hash: HASH })],
    ])('a value that is %s is refused as not an anchor', async (_name, value) => {
      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, value);
      await expect(readAuditAnchor(store)).rejects.toBeInstanceOf(AuditAnchorFormatError);
      await expect(readAuditAnchor(store)).rejects.toThrow('the value stored at aquaman_internal/audit_anchor is not an audit anchor');
    });

    it('a store that fails is not mistaken for a missing anchor', async () => {
      const broken = { ...inner, get: async () => { throw new Error('vault is locked'); } } as unknown as CredentialStore;
      await expect(readAuditAnchor(broken)).rejects.toThrow('vault is locked');
    });
  });

  describe('compareLogWithAnchor', () => {
    const anchor = (chains: AuditAnchor['chains'], from?: string): AuditAnchor => ({ v: 2, chains, at: AT, ...(from === undefined ? {} : { from }) });
    const at = async (seq: number, l: AuditLogger = logger) => ({ seq, hash: (await l.hashAt(chainOf(l), seq)) ?? 'cd'.repeat(32) });

    it('matches when the anchored chain holds the anchored entry; read from the ends of the files, entries after it are not counted', async () => {
      await fill(5);
      expect(await compareLogWithAnchor(logger, anchor({ [chainOf()]: await at(3) }))).toEqual({
        state: 'matches', unanchored: 0, message: 'the anchor matches the log',
      });
    });

    it('with the whole log read, counts the entries nothing vouches for yet', async () => {
      await fill(5);
      expect(await compareLogWithAnchor(logger, anchor({ [chainOf()]: await at(3) }), await logger.verifyChain())).toEqual({
        state: 'matches', unanchored: 2, message: 'the anchor matches the log (1 chain anchored)',
      });
    });

    it('a chain that an anchored chain sealed is vouched for up to the seal, and no further', async () => {
      await fill(2);
      const b = another();
      await fill(3, b);
      await fill(2);
      // The first chain has 4 entries, sealed at 2. The second has 3, anchored at 1.
      const result = await compareLogWithAnchor(logger, anchor({ [chainOf(b)]: await at(1, b) }), await logger.verifyChain());
      expect(result).toMatchObject({ state: 'matches', unanchored: 4 });
      const both = await compareLogWithAnchor(logger, anchor({ [chainOf(b)]: headOf(b), [chainOf()]: headOf() }), await logger.verifyChain());
      expect(both).toEqual({ state: 'matches', unanchored: 0, message: 'the anchor matches the log (2 chains anchored)' });
    });

    it('names a chain that ends before its anchored entry as truncated', async () => {
      await fill(2);
      const result = await compareLogWithAnchor(logger, anchor({ [chainOf()]: { seq: 6, hash: HASH } }));
      expect(result.state).toBe('truncated');
      expect(result.message).toBe(`chain ${chainOf()} is truncated: it ends at sequence 2, and the anchor (written ${AT}) records an entry at sequence 6`);
    });

    it('names a chain whose file was emptied as truncated', async () => {
      await fill(2);
      fs.writeFileSync(fileOf(chainOf()), '');
      for (const read of [undefined, await logger.verifyChain()]) {
        const result = await compareLogWithAnchor(logger, anchor({ [chainOf()]: { seq: 2, hash: HASH } }), read);
        expect(result.state).toBe('truncated');
        expect(result.message).toContain('it ends at sequence 0');
      }
    });

    it('names an anchored chain that is not on disk as missing, with or without other chains there', async () => {
      const empty = await compareLogWithAnchor(logger, anchor({ [GONE]: { seq: 6, hash: HASH } }));
      expect(empty.state).toBe('missing');
      expect(empty.message).toBe(`chain ${GONE} is missing, and the anchor (written ${AT}) records an entry at sequence 6 of it`);
      await fill(3);
      for (const read of [undefined, await logger.verifyChain()]) {
        expect((await compareLogWithAnchor(logger, anchor({ [chainOf()]: headOf(), [LATER]: { seq: 1, hash: HASH } }), read)).state).toBe('missing');
      }
    });

    it('a file with the chain\'s name that is not a plain file is a chain that is missing', async () => {
      await fill(2);
      const head = headOf();
      const file = fileOf(chainOf());
      const aside = path.join(dir, 'aside.jsonl');
      fs.renameSync(file, aside);
      fs.symlinkSync(aside, file);
      expect((await compareLogWithAnchor(logger, anchor({ [chainOf()]: head }))).state).toBe('missing');
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      expect((await compareLogWithAnchor(logger, anchor({ [chainOf()]: head }))).state).toBe('missing');
    });

    it('names a different entry at the anchored sequence as rebuilt, at the end of the chain and before it', async () => {
      await fill(4);
      for (const seq of [4, 2]) {
        for (const read of [undefined, await logger.verifyChain()]) {
          const result = await compareLogWithAnchor(logger, anchor({ [chainOf()]: { seq, hash: 'ef'.repeat(32) } }), read);
          expect(result.state).toBe('rebuilt');
          expect(result.message).toBe(`chain ${chainOf()} was rebuilt: its entry at sequence ${seq} is not the one the anchor (written ${AT}) records`);
        }
      }
    });

    it('a line for a chain older than `from` is not looked for: that chain was pruned', async () => {
      await fill(2);
      const lines = { [GONE]: { seq: 6, hash: HASH }, [chainOf()]: headOf() };
      expect((await compareLogWithAnchor(logger, anchor(lines, chainOf()))).state).toBe('matches');
      expect((await compareLogWithAnchor(logger, anchor(lines, chainOf()), await logger.verifyChain())).state).toBe('matches');
      // Not older than `from`: it should be there.
      expect((await compareLogWithAnchor(logger, anchor(lines, GONE))).state).toBe('missing');
      expect((await compareLogWithAnchor(logger, anchor(lines))).state).toBe('missing');
    });

    it('a sealed chain that is gone is a missing head unless the anchor says the log begins after it', async () => {
      await fill(2);
      const first = chainOf();
      const b = another();
      await fill(1, b);
      const c = another();
      await fill(1, c);
      const lines = { [chainOf(c)]: headOf(c) };
      fs.unlinkSync(fileOf(first));
      const read = await logger.verifyChain();
      expect(read).toMatchObject({ valid: true, missing: [first] });

      expect(await compareLogWithAnchor(logger, anchor(lines), read)).toEqual({
        state: 'head_missing', unanchored: 0,
        message: `chain ${first} is missing: a later chain sealed it, and the anchor (written ${AT}) says the log begins with its first chain`,
      });
      expect((await compareLogWithAnchor(logger, anchor(lines, first), read)).message)
        .toBe(`chain ${first} is missing: a later chain sealed it, and the anchor (written ${AT}) says the log begins at chain ${first}`);
      expect((await compareLogWithAnchor(logger, anchor(lines, chainOf(b)), read)).state).toBe('matches');
      // From the ends of the files alone a sealed chain is not looked for.
      expect((await compareLogWithAnchor(logger, anchor(lines))).state).toBe('matches');

      // The middle chain gone as well: the only seal that named the first went with it.
      fs.unlinkSync(fileOf(chainOf(b)));
      const next = await logger.verifyChain();
      expect(next.missing).toEqual([chainOf(b)]);
      expect((await compareLogWithAnchor(logger, anchor(lines, first), next)).message).toContain(`chain ${chainOf(b)} is missing: a later chain sealed it`);
      expect((await compareLogWithAnchor(logger, anchor(lines, chainOf(c)), next)).state).toBe('matches');
    });

    it('names every sealed chain that is gone', async () => {
      const b = another();
      await fill(1);
      await fill(1, b);
      // The first chain goes on past what the second sealed, so the third seals both.
      await fill(1);
      const c = another();
      await fill(1, c);
      fs.unlinkSync(fileOf(chainOf()));
      fs.unlinkSync(fileOf(chainOf(b)));
      const result = await compareLogWithAnchor(logger, anchor({ [chainOf(c)]: headOf(c) }, chainOf(b)), await logger.verifyChain());
      expect(result.state).toBe('head_missing');
      // The first is older than where the anchor has the log begin; the second is not.
      expect(result.message).toContain(`chain ${chainOf(b)} is missing: a later chain sealed it`);
      const both = await compareLogWithAnchor(logger, anchor({ [chainOf(c)]: headOf(c) }), await logger.verifyChain());
      expect(both.message).toBe(`2 chains (chain ${chainOf()}, chain ${chainOf(b)}) are missing: a later chain sealed them, and the anchor (written ${AT}) says the log begins with its first chain`);
    });
  });

  describe('the writer', () => {
    it('an idle process reads the anchor once and writes nothing, however long it runs', async () => {
      await fill(3);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() }, from: chainOf() });
      // The process that wrote those entries is gone; this one has written nothing yet.
      const w = writer({ logger: another() });
      await w.ready;
      await pass(INTERVAL * 100);
      expect(store.gets).toBe(1);
      expect(store.sets).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await w.stop();
      expect(store.sets).toBe(0);
      expect(reports).toEqual([]);
      expect(chainFilesOf(dir)).toHaveLength(1);
    });

    it('a process with nothing logged and nothing anchored writes nothing and creates nothing', async () => {
      const w = writer();
      await w.ready;
      await pass(INTERVAL * 3);
      await w.stop();
      expect(store.sets).toBe(0);
      expect(await stored()).toBeNull();
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    it('a burst of entries causes one write per interval, not one per entry', async () => {
      const w = writer();
      await w.ready;
      await fill(50);
      expect(store.sets).toBe(0);
      await pass(INTERVAL - 1);
      expect(store.sets).toBe(0);
      await pass(1);
      expect(store.sets).toBe(1);
      expect(await stored()).toMatchObject({ v: 2, chains: { [chainOf()]: { seq: 50, hash: logger.getPosition().lastHash } }, from: chainOf() });

      // Entries spread over the next interval: still one write, at its end.
      for (let i = 0; i < 20; i++) {
        await fill(1);
        await pass(2);
      }
      expect(store.sets).toBe(1);
      await pass(INTERVAL);
      expect(store.sets).toBe(2);
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf() });
      expect(logger.getPosition().lastSeq).toBe(70);

      // Then quiet: no timer left, no further write.
      await pass(INTERVAL * 10);
      expect(store.sets).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
      await w.stop();
    });

    it('a process that began writing before its writer was made is anchored after one interval', async () => {
      await fill(4);
      const w = writer();
      await w.ready;
      expect(store.sets).toBe(0);
      await pass();
      expect(store.sets).toBe(1);
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf() });
      await w.stop();
    });

    it('entries a killed process left unanchored are vouched for once the next process writes: its chain seals them and is anchored', async () => {
      await fill(2);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() }, from: chainOf() });
      await fill(3);
      const old = chainOf();

      const next = another();
      const w = writer({ logger: next });
      await w.ready;
      await pass();
      // Nothing of its own to anchor yet.
      expect(store.sets).toBe(0);
      await fill(1, next);
      await pass();
      expect(store.sets).toBe(1);
      // The earlier chain's line is gone from the record: the new chain's first entry holds its end.
      expect(await stored()).toMatchObject({ chains: { [chainOf(next)]: headOf(next) }, from: old });
      expect(Object.keys((await stored())!.chains)).toEqual([chainOf(next)]);
      expect(entriesOfFile(fileOf(chainOf(next)))[0].chain.seals).toEqual({ [old]: headOf() });
      expect(await verify()).toMatchObject({ valid: true, anchor: { status: 'matches', unanchored: 0 } });
      // What the seal holds is checked: the earlier chain cut back to its old anchor now fails.
      fs.writeFileSync(fileOf(old), fs.readFileSync(fileOf(old), 'utf-8').split('\n').slice(0, 2).join('\n') + '\n');
      expect((await verify()).valid).toBe(false);
      await w.stop();
    });

    it.fails('open: entries written after the last anchor and not yet sealed are reported when they are cut off', async () => {
      await fill(2);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() }, from: chainOf() });
      await fill(3);
      // The process is killed before its next anchor; the three entries are cut off.
      const file = fileOf(chainOf());
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').split('\n').slice(0, 2).join('\n') + '\n');
      expect((await verify()).valid).toBe(false);
    });

    it('writes once more on shutdown when the log has grown, and not when it has not', async () => {
      const w = writer();
      await w.ready;
      await fill(3);
      await w.stop();
      expect(store.sets).toBe(1);
      expect((await stored())!.chains[chainOf()]).toEqual(headOf());
      expect(vi.getTimerCount()).toBe(0);

      // After stop the logger is no longer listened to.
      await fill(2);
      await pass(INTERVAL * 2);
      expect(store.sets).toBe(1);
      await w.stop();
      expect(store.sets).toBe(1);
    });

    it('flush writes now and leaves the writer running', async () => {
      const w = writer();
      await fill(2);
      await w.flush();
      expect((await stored())!.chains[chainOf()].seq).toBe(2);
      await fill(1);
      await pass();
      expect((await stored())!.chains[chainOf()].seq).toBe(3);
      expect(store.sets).toBe(2);
      await w.stop();
    });

    it('a write that fails is reported, does not throw, and is tried again at the next interval', async () => {
      const w = writer();
      await w.ready;
      let failing = true;
      vi.spyOn(inner, 'set').mockImplementation(async function (this: MemoryStore, ...args: Parameters<MemoryStore['set']>) {
        if (failing) throw new Error('op: not signed in');
        return MemoryStore.prototype.set.apply(inner, args);
      });
      await fill(3);
      await pass();
      expect(store.sets).toBe(1);
      expect(reports).toEqual([
        'AUDIT FAILURE: could not write the audit anchor to the credential store: op: not signed in. ' +
        'Requests are still served and logged; entries since the last anchor are not anchored yet. It is tried again in 60 seconds. Run: aquaman doctor',
      ]);
      expect(await stored()).toBeNull();

      // Still failing: one more attempt per interval, nothing in between.
      await pass(INTERVAL - 1);
      expect(store.sets).toBe(1);
      await pass(1);
      expect(store.sets).toBe(2);
      expect(reports).toHaveLength(2);

      failing = false;
      await pass();
      expect(store.sets).toBe(3);
      expect((await stored())!.chains[chainOf()].seq).toBe(3);
      await pass(INTERVAL * 5);
      expect(store.sets).toBe(3);
      expect(reports).toHaveLength(2);
      await w.stop();
    });

    it('a store that throws something that is not an Error is reported the same way', async () => {
      const w = writer();
      await w.ready;
      vi.spyOn(inner, 'set').mockRejectedValue('backend said no');
      await fill(1);
      await w.stop();
      expect(reports[0]).toContain('could not write the audit anchor to the credential store: backend said no.');
    });

    it('a failing shutdown write is reported and stop still resolves', async () => {
      const w = writer();
      await w.ready;
      vi.spyOn(inner, 'set').mockRejectedValue(new Error('disk full'));
      await fill(1);
      await expect(w.stop()).resolves.toBeUndefined();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatch(/^AUDIT FAILURE: could not write the audit anchor/);
    });

    it('an anchor that cannot be read at start is reported, retried, and nothing is written before it has been read', async () => {
      await fill(2);
      const anchor = await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 9, hash: HASH } } });
      let locked = true;
      vi.spyOn(inner, 'get').mockImplementation(async function (...args: Parameters<MemoryStore['get']>) {
        if (locked) throw new Error('backend is down');
        return MemoryStore.prototype.get.apply(inner, args);
      });
      const w = writer();
      await w.ready;
      expect(reports).toEqual([
        'AUDIT FAILURE: could not read the audit anchor from the credential store: backend is down. Requests are still served and logged. It is tried again in 60 seconds. Run: aquaman doctor',
      ]);

      // An entry arrives; the write needs the anchor first, and the store still cannot be read.
      await fill(1);
      await pass();
      expect(store.sets).toBe(0);
      expect(reports).toHaveLength(2);

      // Readable again: the stored anchor is ahead of the chain, so it is left alone.
      locked = false;
      await fill(1);
      await pass();
      expect(store.sets).toBe(0);
      expect(w.isPaused()).toBe(true);
      expect(JSON.parse((await MemoryStore.prototype.get.call(inner, RESERVED_SERVICE, AUDIT_ANCHOR_KEY))!)).toEqual(anchor);
      expect(reports[2]).toMatch(/^AUDIT FAILURE: the audit log is behind its anchor/);
      await w.stop();
    });

    it.each([
      ['truncated', async () => { await fill(3); return chainOf(); }, (chain: string) => `the audit log is behind its anchor: chain ${chain} is truncated: it ends at sequence 3`],
      ['missing: the anchored chain was deleted', async () => { await fill(3); fs.unlinkSync(fileOf(chainOf())); return chainOf(); }, (chain: string) => `the audit log is behind its anchor: chain ${chain} is missing`],
      ['missing: the whole audit directory was emptied', async () => { await fill(3); fs.rmSync(path.join(dir, 'chains'), { recursive: true }); return chainOf(); }, (chain: string) => `the audit log is behind its anchor: chain ${chain} is missing`],
    ])('a log that is behind its anchor at start (%s) is reported, served, and not anchored over', async (_name, prepare, lead) => {
      const chain = await prepare();
      const anchor = await writeAuditAnchor(inner, { chains: { [chain]: { seq: 8, hash: HASH } }, from: chain });
      const next = another();
      const w = writer({ logger: next });
      await w.ready;
      expect(w.isPaused()).toBe(true);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain(`AUDIT FAILURE: ${lead(chain)}`);
      expect(reports[0]).toContain('Requests are still served and logged. The anchor is left as it is, no new one is written and no old chains are deleted until then. Run: aquaman audit verify.');
      expect(reports[0]).toContain('stop the proxy and run: aquaman audit accept');

      // It keeps logging, in a chain of its own, and the anchor does not move.
      await fill(10, next);
      await pass(INTERVAL * 3);
      await w.stop();
      expect(store.sets).toBe(0);
      expect(await stored()).toEqual(anchor);
      expect(reports).toHaveLength(1);
      expect(next.getPosition().lastSeq).toBe(10);
      expect((await verify()).valid).toBe(false);
    });

    it('a chain that holds a different entry at the anchored sequence is reported as not matching, and not anchored', async () => {
      await fill(5);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 4, hash: HASH } } });
      const w = writer();
      await w.ready;
      expect(w.isPaused()).toBe(true);
      expect(reports[0]).toContain(`AUDIT FAILURE: the audit log does not match its anchor: chain ${chainOf()} was rebuilt`);
      await fill(1);
      await w.stop();
      expect(store.sets).toBe(0);
    });

    it('a stored value that is not an anchor is reported and not overwritten', async () => {
      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, 'tampered');
      const w = writer();
      await w.ready;
      expect(w.isPaused()).toBe(true);
      expect(reports).toEqual([
        'AUDIT FAILURE: the value stored at aquaman_internal/audit_anchor is not an audit anchor, so the audit log cannot be checked against it. No new anchor is written. Run: aquaman audit verify',
      ]);
      await fill(2);
      await w.stop();
      expect(await raw()).toBe('tampered');
    });

    it('never replaces its chain\'s line with one for an earlier sequence, even when its own log reads lower', async () => {
      await fill(3);
      const w = writer();
      await w.flush();
      const before = await raw();
      expect((await stored())!.chains[chainOf()].seq).toBe(3);
      // The position stands in for a chain that went backwards under the writer.
      vi.spyOn(logger, 'getPosition').mockReturnValue({ chain: logger.getPosition().chain, lastSeq: 1, lastHash: HASH });
      await fill(1);
      await pass();
      await w.stop();
      expect(await raw()).toBe(before);
      expect(store.sets).toBe(1);
    });

    it('an entry that arrives while a write is in progress is anchored too, and no later than the next interval', async () => {
      const w = writer();
      await w.ready;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const realSet = MemoryStore.prototype.set;
      const spy = vi.spyOn(inner, 'set').mockImplementationOnce(async (...args) => {
        await gate;
        return realSet.apply(inner, args);
      });
      await fill(1);
      await pass();
      expect(spy).toHaveBeenCalledTimes(1);
      await fill(1);
      release();
      await pass();
      expect((await stored())!.chains[chainOf()].seq).toBe(2);
      expect(store.sets).toBe(2);
      await w.stop();
      expect(store.sets).toBe(2);
    });

    it('an interval of 0 turns it off: nothing is read, written or listened to', async () => {
      const w = writer({ intervalSeconds: 0 });
      await w.ready;
      await fill(3);
      await pass(600);
      await w.flush();
      await w.stop();
      expect(w.isPaused()).toBe(false);
      expect(store.gets).toBe(0);
      expect(store.sets).toBe(0);
    });

    it('a failure in the comparison itself is reported and does not reject', async () => {
      await fill(2);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() } });
      vi.spyOn(logger, 'headOf').mockImplementation(() => { throw new Error('EIO'); });
      const w = writer();
      await expect(w.ready).resolves.toBeUndefined();
      expect(reports).toEqual(['AUDIT FAILURE: the audit log could not be compared with its anchor: EIO. It is tried again in 60 seconds. Run: aquaman doctor']);
      await w.stop();
    });

    it('a failure inside a scheduled write is reported and does not reject', async () => {
      const w = writer();
      await w.ready;
      vi.spyOn(logger, 'getPosition').mockImplementation(() => { throw 'position unavailable'; });
      await fill(1);
      await expect(w.flush()).resolves.toBeUndefined();
      expect(reports).toEqual(['AUDIT FAILURE: the audit anchor could not be updated: position unavailable. It is tried again in 60 seconds. Run: aquaman doctor']);
      await w.stop();
    });

    it('the chain file is flushed to the disk before the anchor is written, whole, so the anchor never says more of a chain than a power cut leaves', async () => {
      const events: string[] = [];
      const flushing = another({ flush: (fd) => { events.push(`flush ${fs.fstatSync(fd).size}`); } });
      const watching = {
        get: (s: string, k: string) => inner.get(s, k),
        set: async (s: string, k: string, v: string) => { events.push(`set ${JSON.parse(v).chains[chainOf(flushing)].seq}`); await inner.set(s, k, v); },
      } as unknown as CredentialStore;
      const w = writer({ logger: flushing, store: watching });
      await w.ready;
      // Entries that are not durable: nothing flushes them when they are written.
      await fill(3, flushing);
      expect(events).toEqual([]);
      await w.flush();
      expect(events).toEqual([`flush ${fs.statSync(fileOf(chainOf(flushing))).size}`, 'set 3']);

      // Nothing new: no flush and no write.
      await w.flush();
      expect(events).toHaveLength(2);
      await fill(2, flushing);
      await pass();
      expect(events.slice(2)).toEqual([`flush ${fs.statSync(fileOf(chainOf(flushing))).size}`, 'set 5']);
      await w.stop();
      expect(reports).toEqual([]);
    });

    it('when the chain file cannot be flushed the anchor is not written, the failure is reported, and it is tried again', async () => {
      let fails = true;
      const flushing = another({ flush: () => { if (fails) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); } });
      const w = writer({ logger: flushing });
      await w.ready;
      await fill(2, flushing);
      await w.flush();
      expect(store.sets).toBe(0);
      expect(await stored()).toBeNull();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatch(/^AUDIT FAILURE: could not write the audit anchor to the credential store: EIO: i\/o error, fsync\. .*entries since the last anchor are not anchored yet/);
      fails = false;
      await pass();
      expect((await stored())!.chains).toEqual({ [chainOf(flushing)]: headOf(flushing) });
      await w.stop();
    });

    it('a chain that ended is flushed when its file is closed, before the next chain seals it', async () => {
      const synced: Array<{ file: boolean; size: number }> = [];
      const fsyncSync = nodeFs.fsyncSync;
      const l = another({ flush: () => {} });
      await fill(2, l);
      const size = fs.statSync(fileOf(chainOf(l))).size;
      vi.spyOn(nodeFs, 'fsyncSync').mockImplementation(((fd: number) => {
        synced.push({ file: fs.fstatSync(fd).isFile(), size: fs.fstatSync(fd).size });
        return fsyncSync(fd);
      }) as any);
      syncBuiltinESMExports();
      try {
        l.endChain();
        expect(synced).toEqual([{ file: true, size }]);
        // Closed already: nothing more.
        l.close();
        l.flushChain();
        expect(synced).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
        syncBuiltinESMExports();
      }
    });

    it('prints to stderr when no reporter is given', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, 'tampered');
      const w = createAuditAnchorWriter({ logger, store, intervalSeconds: INTERVAL });
      await w.ready;
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toMatch(/^AUDIT FAILURE: /);
      await w.stop();
    });
  });

  describe('several writers, one record', () => {
    /** A store in which something else writes the record right after this writer did, a given number of times. */
    const raced = (times: number, other: () => Promise<void>): CredentialStore => {
      let left = times;
      return {
        get: (s: string, k: string) => store.get(s, k),
        set: async (s: string, k: string, v: string) => {
          await store.set(s, k, v);
          if (left-- > 0) await other();
        },
        delete: (s: string, k: string) => store.delete(s, k),
        list: (s?: string) => store.list(s),
        exists: (s: string, k: string) => store.exists(s, k),
      } as CredentialStore;
    };

    it('two processes on one audit directory each keep their own chain\'s line across interleaved writes', async () => {
      const logB = another();
      const a = writer();
      const b = writer({ logger: logB });
      await Promise.all([a.ready, b.ready]);
      await fill(2);
      await fill(1, logB);
      await fill(1);
      const [chainA, chainB] = [chainOf(), chainOf(logB)];
      expect(chainA).not.toBe(chainB);
      expect(chainFilesOf(dir)).toHaveLength(2);

      await a.flush();
      expect((await stored())!.chains).toEqual({ [chainA]: headOf() });
      await b.flush();
      expect((await stored())!.chains).toEqual({ [chainA]: headOf(), [chainB]: headOf(logB) });

      await fill(1);
      await a.flush();
      await fill(2, logB);
      await b.flush();
      await fill(1);
      await pass();
      expect((await stored())!.chains).toEqual({ [chainA]: { seq: 5, hash: logger.getPosition().lastHash }, [chainB]: { seq: 3, hash: logB.getPosition().lastHash } });
      expect((await stored())!.from).toBe(chainA);
      expect(await verify()).toMatchObject({ valid: true, chain: { entries: 8 }, anchor: { status: 'matches', chains: 2, unanchored: 0 } });

      await a.stop();
      await b.stop();
      expect(reports).toEqual([]);
      // Either chain cut back by one entry is behind its line.
      for (const chain of [chainA, chainB]) {
        const text = fs.readFileSync(fileOf(chain), 'utf-8');
        fs.writeFileSync(fileOf(chain), text.split('\n').slice(0, -2).join('\n') + '\n');
        expect((await verify()).anchor.status).toBe('truncated');
        fs.writeFileSync(fileOf(chain), text);
      }
    });

    it('a line another writer\'s write dropped is put back by the look after the write', async () => {
      const logB = another();
      await fill(2);
      const a = writer();
      await a.flush();
      await fill(1, logB);
      await fill(1);
      // A read the record before B wrote and writes after it: B's line is not in what A stores.
      const withoutB = async () => { await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() }, from: chainOf() }); };
      const b = writer({ logger: logB, store: raced(1, withoutB) });
      await b.ready;
      store.resetCounts();
      await b.flush();
      expect(store.sets).toBe(2);
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf(), [chainOf(logB)]: headOf(logB) });
      expect(reports).toEqual([]);
      // Nothing left to do: the next write is skipped.
      await b.stop();
      expect(store.sets).toBe(2);
      await a.stop();
    });

    it('a line that keeps being dropped is written three times at most per write, and again at the next interval', async () => {
      const logB = another();
      await fill(1);
      await fill(1, logB);
      await fill(1);
      let racing = true;
      const withoutB = async () => { if (racing) await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() }, from: chainOf() }); };
      const b = writer({ logger: logB, store: raced(Number.POSITIVE_INFINITY, withoutB) });
      await b.ready;
      await b.flush();
      expect(store.sets).toBe(3);
      expect((await stored())!.chains[chainOf(logB)]).toBeUndefined();
      expect(reports).toEqual([]);

      await pass(INTERVAL - 1);
      expect(store.sets).toBe(3);
      racing = false;
      await pass(1);
      expect(store.sets).toBe(4);
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf(), [chainOf(logB)]: headOf(logB) });
      await pass(INTERVAL * 5);
      expect(store.sets).toBe(4);
      await b.stop();
    });

    it('a chain sealed by the writer\'s own new chain is removed from the record; what that chain sealed in turn is not this writer\'s to remove; one with entries past the seal stays', async () => {
      // Two earlier processes: one stopped, one still writing.
      const stopped = another();
      const running = another();
      await fill(2, stopped);
      await fill(2, running);
      await writeAuditAnchor(inner, { chains: { [chainOf(stopped)]: headOf(stopped), [chainOf(running)]: headOf(running) }, from: chainOf(stopped) });

      const w = writer();
      await w.ready;
      await fill(1);
      // Its first entry seals the running chain, which had sealed the stopped one.
      expect(entriesOfFile(fileOf(chainOf()))[0].chain.seals).toEqual({ [chainOf(running)]: headOf(running) });
      expect(entriesOfFile(fileOf(chainOf(running)))[0].chain.seals).toEqual({ [chainOf(stopped)]: headOf(stopped) });
      await w.flush();
      // The running chain's line goes: this writer wrote the seal itself. The stopped chain's seal is in a file
      // another process wrote, which is no ground for removing a line, so that line stays.
      expect((await stored())!.chains).toEqual({ [chainOf(stopped)]: headOf(stopped), [chainOf()]: headOf() });

      // The running one goes on and anchors past the seal; this writer's next write leaves that line alone.
      await fill(1, running);
      const r = writer({ logger: running });
      await r.flush();
      // The running process wrote the seal of the stopped chain itself, so its write takes that line out.
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf(), [chainOf(running)]: { seq: 3, hash: running.getPosition().lastHash } });
      await fill(1);
      await w.flush();
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf(), [chainOf(running)]: { seq: 3, hash: running.getPosition().lastHash } });
      expect((await stored())!.from).toBe(chainOf(stopped));
      expect(await verify()).toMatchObject({ valid: true, anchor: { status: 'matches', unanchored: 0 } });
      await w.stop();
      await r.stop();
    });

    it.each([
      ['the first line of the writer\'s own chain rewritten in place', 'rewritten'],
      ['a planted chain that the writer\'s next chain seals', 'planted'],
    ])('a seal the writer did not write removes no line: %s to "seal" another writer\'s anchored chain at a huge sequence', async (_name, how) => {
      // Another process's chain, anchored at its last entry and not sealed by anything of this writer's.
      const victim = another();
      await fill(3, victim);
      const v = writer({ logger: victim });
      await v.stop();
      const line = { [chainOf(victim)]: headOf(victim) };
      expect((await stored())!.chains).toEqual(line);

      // The daemon, writing beside it. Its first entry seals the victim's chain at 3, so its write takes that line out.
      const w = writer();
      await w.ready;
      await fill(2);
      await w.flush();
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf() });

      // Software that can write to the audit directory, hashing as a logger would.
      const rehash = (entry: any): any => {
        const out = { ...entry };
        out.hash = computeChainedHash(JSON.stringify({ ...out, hash: undefined }), out.previousHash);
        return out;
      };
      const forgedSeal = { [chainOf(victim)]: { seq: 1_000_000_000, hash: HASH } };
      if (how === 'rewritten') {
        const lines = entriesOfFile(fileOf(chainOf()));
        lines[0] = rehash({ ...lines[0], chain: { id: chainOf(), seals: forgedSeal } });
        // Written into the same file, so the writer still holds it open.
        fs.writeFileSync(fileOf(chainOf()), lines.map((e) => JSON.stringify(e) + '\n').join(''));
      } else {
        const planted = chainOf().replace(/-[0-9a-f]{8}$/, '-ffffffff');
        const first = rehash({ ...entriesOfFile(fileOf(chainOf()))[0], chain: { id: planted, seals: forgedSeal } });
        fs.writeFileSync(fileOf(planted), JSON.stringify(first) + '\n');
        logger.endChain();
      }

      await fill(1);
      if (how === 'planted') expect(Object.keys(entriesOfFile(fileOf(chainOf()))[0].chain.seals).some((id) => id.endsWith('-ffffffff'))).toBe(true);
      await w.flush();

      // The victim goes on past what the daemon sealed, and anchors its two new entries.
      await fill(2, victim);
      const v2 = writer({ logger: victim });
      await v2.stop();
      const victimLine = { seq: 5, hash: victim.getPosition().lastHash };
      expect((await stored())!.chains[chainOf(victim)]).toEqual(victimLine);

      // The daemon's next writes: the only seal of the victim it wrote is at 3, whatever the files now claim.
      await fill(1);
      await w.flush();
      await fill(1);
      await pass();
      await w.stop();
      const anchor = (await stored())!;
      expect(anchor.chains[chainOf(victim)]).toEqual(victimLine);
      expect(anchor.chains[chainOf()]).toEqual(headOf());
      // So cutting the victim's chain back is still seen.
      const file = fileOf(chainOf(victim));
      const text = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, text.split('\n').slice(0, 4).join('\n') + '\n');
      expect(await verify()).toMatchObject({ valid: false, anchor: { status: 'truncated' } });
    });

    it('a chain sealed by another writer\'s chain, not its own, is left in the record', async () => {
      await fill(2);
      const other = another();
      await fill(1, other);
      // The record holds a third party's line for the first chain; the writer's own chain did not seal it.
      await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() }, from: chainOf() });
      const w = writer({ logger: other });
      await w.ready;
      vi.spyOn(other, 'sealedByOwn').mockReturnValue(new Map());
      await fill(1, other);
      await w.stop();
      expect((await stored())!.chains).toEqual({ [chainOf()]: headOf(), [chainOf(other)]: headOf(other) });
    });

    it('a line in the record for a chain that is not on disk and not older than `from` pauses anchoring at start and is not anchored over', async () => {
      await fill(2);
      const anchor = await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf(), [LATER]: { seq: 4, hash: HASH } }, from: chainOf() });
      const next = another();
      const w = writer({ logger: next });
      await w.ready;
      expect(w.isPaused()).toBe(true);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain(`AUDIT FAILURE: the audit log is behind its anchor: chain ${LATER} is missing, and the anchor (written ${anchor.at}) records an entry at sequence 4 of it`);
      await fill(3, next);
      await w.stop();
      expect(store.sets).toBe(0);
      expect(await stored()).toEqual(anchor);
    });

    it('a line in the record for a chain older than `from` is ignored at start and dropped at the next write', async () => {
      await fill(2);
      await writeAuditAnchor(inner, { chains: { [GONE]: { seq: 4, hash: HASH }, [chainOf()]: headOf() }, from: chainOf() });
      const next = another();
      const w = writer({ logger: next });
      await w.ready;
      expect(w.isPaused()).toBe(false);
      expect(reports).toEqual([]);
      await fill(1, next);
      await w.stop();
      expect(await stored()).toMatchObject({ chains: { [chainOf(next)]: headOf(next) }, from: chainOf() });
      expect(Object.keys((await stored())!.chains)).toEqual([chainOf(next)]);
    });

    it.fails('open: a chain cut back together with its anchor is reported', async () => {
      await fill(4);
      const w = writer();
      await w.flush();
      await w.stop();
      const file = fileOf(chainOf());
      const lines = fs.readFileSync(file, 'utf-8').split('\n');
      fs.writeFileSync(file, lines.slice(0, 2).join('\n') + '\n');
      await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 2, hash: JSON.parse(lines[1]).hash } }, from: chainOf() });
      expect((await verify()).valid).toBe(false);
    });
  });

  describe('startAuditAnchor', () => {
    it('anchors at the configured interval', async () => {
      const w = startAuditAnchor({ audit: { enabled: true, anchorIntervalSeconds: 5 } }, logger, store);
      await w.ready;
      await fill(1);
      await pass(4);
      expect(store.sets).toBe(0);
      await pass(1);
      expect(store.sets).toBe(1);
      await w.stop();
    });

    it('uses 60 seconds when the interval is not set', async () => {
      const w = startAuditAnchor({ audit: { enabled: true } }, logger, store);
      await w.ready;
      await fill(1);
      await pass(59);
      expect(store.sets).toBe(0);
      await pass(1);
      expect(store.sets).toBe(1);
      await w.stop();
    });

    it.each([
      ['audit logging is off', { audit: { enabled: false } }],
      ['the interval is 0', { audit: { enabled: true, anchorIntervalSeconds: 0 } }],
    ])('does nothing when %s', async (_name, config) => {
      const w = startAuditAnchor(config, logger, store);
      await w.ready;
      await fill(2);
      await pass(600);
      await w.stop();
      expect(store.gets).toBe(0);
      expect(store.sets).toBe(0);
    });
  });

  describe('verifyAuditLog', () => {
    it('valid: the anchor matches, with the number of entries not yet anchored', async () => {
      await fill(3);
      const anchor = await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() } });
      await fill(2);
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.fix).toBeUndefined();
      expect(result.chain).toMatchObject({ valid: true, entries: 5, missing: [] });
      expect(result.anchor).toEqual({
        status: 'matches',
        at: anchor.at,
        chains: 1,
        unanchored: 2,
        message: `the anchor matches the log (1 chain anchored) (written ${anchor.at}); 2 entries since, not yet anchored`,
      });
      await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 4, hash: (await logger.hashAt(chainOf(), 4))! } }, from: chainOf() });
      const second = await verify();
      expect(second.anchor.message).toContain('1 entry since, not yet anchored');
      expect(second.anchor.from).toBe(chainOf());
    });

    it('invalid: a matching anchor does not excuse a broken chain', async () => {
      await fill(3);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() } });
      alter(fileOf(chainOf()));
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.chain.valid).toBe(false);
      expect(result.anchor.status).toBe('matches');
    });

    it.each([
      ['truncated', 2, () => chainOf(), 'is truncated'],
      ['missing', 0, () => GONE, `chain ${GONE} is missing`],
    ])('invalid: %s', async (status, entries, chain, text) => {
      await fill(entries);
      await writeAuditAnchor(inner, { chains: { [chain()]: { seq: 6, hash: HASH } } });
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.chain.valid).toBe(true);
      expect(result.anchor.status).toBe(status);
      expect(result.anchor.chains).toBe(1);
      expect(result.anchor.unanchored).toBeUndefined();
      expect(result.anchor.message).toContain(text);
      expect(result.fix).toContain('stop the proxy and run: aquaman audit accept');
    });

    it('invalid: rebuilt', async () => {
      await fill(3);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 2, hash: HASH } } });
      expect(await verify()).toMatchObject({ valid: false, anchor: { status: 'rebuilt', chains: 1 } });
    });

    it('invalid: every chain rebuilt from scratch under new names, each valid on its own terms', async () => {
      await fill(3);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: headOf() }, from: chainOf() });
      fs.rmSync(path.join(dir, 'chains'), { recursive: true });
      await fill(3, another());
      const result = await verify();
      expect(result.chain.valid).toBe(true);
      expect(result).toMatchObject({ valid: false, anchor: { status: 'missing' } });
    });

    it('passes with "not anchored yet" when the store holds no anchor, with or without entries', async () => {
      const empty = await verify();
      expect(empty.valid).toBe(true);
      expect(empty.anchor.status).toBe('not_anchored');
      await fill(2);
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.anchor).toEqual({
        status: 'not_anchored',
        message: 'not anchored yet: the credential store holds no anchor for this log. The process that writes the log stores one after it starts',
      });
    });

    it('says anchoring is off when it is and there is no anchor, and still compares when there is one', async () => {
      await fill(2);
      const off = await verify({ anchoring: false });
      expect(off.valid).toBe(true);
      expect(off.anchor.status).toBe('off');
      expect(off.anchor.message).toContain('anchoring is off');

      await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 5, hash: HASH } } });
      expect((await verify({ anchoring: false })).anchor.status).toBe('truncated');
    });

    it.each([
      ['the store cannot be opened', async () => { throw new Error('AQUAMAN_ENCRYPTION_PASSWORD is not set'); }, 'AQUAMAN_ENCRYPTION_PASSWORD is not set'],
      ['the store cannot be read', async () => ({ get: async () => { throw 'bw: vault is locked'; } }) as unknown as CredentialStore, 'bw: vault is locked'],
    ])('fails with the reason and the fix when %s', async (_name, openStore, text) => {
      await fill(2);
      const result = await verify({ openStore });
      expect(result.valid).toBe(false);
      expect(result.chain.valid).toBe(true);
      expect(result.anchor).toEqual({ status: 'unreadable', message: `the credential store could not be read, so the anchor was not checked: ${text}` });
      expect(result.fix).toContain('aquaman audit verify --chain-only');
      expect(result.fix).toContain('aquaman doctor');
    });

    it('fails when the stored value is not an anchor', async () => {
      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, '{}');
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('malformed');
      expect(result.fix).toContain('aquaman audit accept');
    });

    it('--chain-only never opens the store, and says the anchor was not checked', async () => {
      await fill(2);
      await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 9, hash: HASH } } });
      store.resetCounts();
      const openStore = vi.fn(async () => store);
      const result = await verify({ chainOnly: true, openStore });
      expect(openStore).not.toHaveBeenCalled();
      expect(store.gets).toBe(0);
      expect(result.valid).toBe(true);
      expect(result.anchor.status).toBe('not_checked');
      expect(result.anchor.message).toContain('the anchor was not checked (--chain-only)');
    });

    it('reading creates nothing in an audit directory that does not exist', async () => {
      const nowhere = path.join(dir, 'nowhere');
      const result = await verifyAuditLog({ logger: new AuditLogger({ logDir: nowhere, readOnly: true }), openStore: async () => store, anchoring: true });
      expect(result).toMatchObject({ valid: true, chain: { entries: 0, chains: [] } });
      expect(fs.existsSync(nowhere)).toBe(false);
    });
  });

  describe('acceptAuditLog', () => {
    it('records the reset in a chain of its own, which seals what is on disk, and sets the anchor to that chain', async () => {
      await fill(2);
      const old = chainOf();
      const anchor = await writeAuditAnchor(inner, { chains: { [old]: { seq: 40, hash: HASH } } });
      const accepting = another({ selfPrune: false });
      const result = await acceptAuditLog({ logger: accepting, store });
      const chain = chainOf(accepting);
      expect(result).toEqual({ accepted: true, hadAnchor: true, chain });
      expect(chain).not.toBe(old);

      const entries = await logger.getEntries();
      expect(entries).toHaveLength(3);
      expect(entries[2]).toMatchObject({
        seq: 1,
        type: 'credential_access',
        chain: { id: chain, seals: { [old]: headOf() } },
        data: { service: 'aquaman_internal', operation: 'rotate', success: true, note: `audit anchor reset by a person: it held 1 chain(s), written ${anchor.at}; the log holds 2 entries in 1 chain(s)` },
      });
      expect(await stored()).toMatchObject({ v: 2, chains: { [chain]: { seq: 1, hash: entries[2].hash } }, from: old });
      expect(Object.keys((await stored())!.chains)).toEqual([chain]);
      expect(await verify()).toMatchObject({ valid: true, anchor: { status: 'matches', unanchored: 0 } });
    });

    it('starts a log when there is none, and replaces a stored value that is not an anchor', async () => {
      await inner.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, 'tampered');
      const result = await acceptAuditLog({ logger, store });
      expect(result).toEqual({ accepted: true, hadAnchor: false, chain: chainOf() });
      expect((await logger.getEntries())[0].data).toMatchObject({ note: 'audit anchor reset by a person: it held nothing that could be read; the log holds 0 entries in 0 chain(s)' });
      expect(await stored()).toMatchObject({ chains: { [chainOf()]: headOf() }, from: chainOf() });
    });

    it('refuses a broken chain, writes nothing, and says how to start a new log', async () => {
      await fill(3);
      const anchor = await writeAuditAnchor(inner, { chains: { [chainOf()]: { seq: 9, hash: HASH } } });
      const file = fileOf(chainOf());
      alter(file);
      const before = fs.readFileSync(file, 'utf-8');
      store.resetCounts();
      const result = await acceptAuditLog({ logger: another(), store });
      expect(result.accepted).toBe(false);
      expect(result).toMatchObject({
        reason: expect.stringMatching(/^the chain itself is broken \(Chain \S+ entry 0: hash mismatch.*\), and accepting an anchor does not repair it$/),
        fix: expect.stringContaining('mv ~/.aquaman/audit ~/.aquaman/audit.broken'),
      });
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      expect(chainFilesOf(dir)).toEqual([file]);
      expect(store.sets).toBe(0);
      expect(await stored()).toEqual(anchor);
    });

    it('a store that cannot be read stops it before anything is written', async () => {
      await fill(1);
      vi.spyOn(inner, 'get').mockRejectedValue(new Error('vault is locked'));
      await expect(acceptAuditLog({ logger: another(), store })).rejects.toThrow('vault is locked');
      expect(await logger.getEntries()).toHaveLength(1);
      expect(chainFilesOf(dir)).toHaveLength(1);
      expect(store.sets).toBe(0);
    });

    it('does not move the anchor when the reset cannot be recorded', async () => {
      const disabled = new AuditLogger({ logDir: path.join(dir, 'off'), enabled: false });
      const result = await acceptAuditLog({ logger: disabled, store });
      expect(result).toEqual({
        accepted: false,
        reason: 'the reset could not be recorded in the audit log',
        fix: 'Check that the audit directory is writable. Run: aquaman doctor',
      });
      expect(store.sets).toBe(0);
    });
  });
});
