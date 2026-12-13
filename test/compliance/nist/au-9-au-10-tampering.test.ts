/**
 * Compliance test: NIST SP 800-53 AU-9 (protection of audit information) and
 * AU-10 (non-repudiation), from the side of someone trying to defeat them.
 *
 * A real log is written by `AuditLogger` and anchored the way a serving
 * process anchors it, then changed on disk the way a process running as the
 * user could change it. Each row asserts that the change is detected by the
 * check `aquaman audit verify` runs: a new `AuditLogger` opened for reading
 * on the directory, every chain walked, and the log compared with the anchor
 * in the credential store.
 *
 * Three things detect a change. A chain links each entry to the one before
 * it and numbers them from 1, so a change inside a file breaks it. The first
 * entry of a chain seals the last entry of every chain that was on disk when
 * it began, so an older chain that is altered, cut short or taken out from
 * between others no longer agrees with the newer one. The anchor records the
 * last entry of the chains nothing has sealed yet and the chain the log is
 * supposed to begin with (`from`), so a log whose newest chain is shorter,
 * gone or rebuilt, or whose oldest chains are gone, is caught even when every
 * chain is valid on its own terms.
 *
 * What is not yet met is stated as `it.fails` rows titled `open:`: correctly
 * hashed entries and chains that no writer of the log wrote failing the
 * check; entries written after the last anchor or seal; and a change to the
 * log made together with one to the anchor. Each asserts what should hold
 * and turns into a failure the day it does.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AuditLogger, MemoryStore, computeChainedHash } from 'aquaman-core';
import {
  AUDIT_ANCHOR_KEY,
  RESERVED_SERVICE,
  createAuditAnchorWriter,
  readAuditAnchor,
  verifyAuditLog,
  type AuditVerification,
} from 'aquaman-proxy';
import { chainFilesOf } from '../../helpers/audit-log.js';

const GENESIS = '0'.repeat(64);
const ENTRIES = 12;
/** Chain ids nobody wrote: one older than every real chain, one newer. */
const OLDER_ID = '2020-01-01T00-00-00-000Z-0badf00d';
const NEWER_ID = '2099-01-01T00-00-00-000Z-0badf00d';

interface Head { seq: number; hash: string; from?: number }

interface Entry {
  seq?: number;
  data: { service: string; operation: string; success: boolean; error?: string };
  chain?: { id: string; seals?: Record<string, Head> };
  previousHash: string;
  hash: string;
  [k: string]: unknown;
}

/**
 * Re-link entries into a chain that is valid on its own terms, as the logger
 * would have written it: numbered from `firstSeq`, starting from `previous`.
 */
function rechain(entries: Entry[], firstSeq = 1, previous = GENESIS): Entry[] {
  return entries.map((entry, i) => {
    const relinked: Entry = { ...entry, seq: firstSeq + i, previousHash: previous };
    relinked.hash = computeChainedHash(JSON.stringify({ ...relinked, hash: undefined }), previous);
    previous = relinked.hash;
    return relinked;
  });
}

/** Entries as a chain of their own: the first names `id` and seals `seals`, none of the others names a chain. */
function asChain(entries: Entry[], id: string, seals?: Record<string, Head>): Entry[] {
  return rechain(entries.map((entry, i) => {
    // The fields in the order the logger writes them: the chain before the two hashes.
    const { chain: _chain, previousHash, hash, ...rest } = entry;
    return (i === 0 ? { ...rest, chain: { id, ...(seals ? { seals } : {}) }, previousHash, hash } : { ...rest, previousHash, hash }) as Entry;
  }));
}

/** Entries as the version before chains wrote them: no chain named, numbered from `firstSeq`. */
function asLegacy(entries: Entry[], firstSeq = 1, previous = GENESIS): Entry[] {
  return rechain(entries.map((entry) => {
    const { chain: _chain, ...rest } = entry;
    return rest as Entry;
  }), firstSeq, previous);
}

/** The same entries as a release without sequence numbers wrote them. */
function unnumbered(entries: Entry[]): Entry[] {
  let previous = GENESIS;
  return entries.map((entry) => {
    const { seq: _seq, chain: _chain, ...rest } = entry;
    const legacy = { ...rest, previousHash: previous } as Entry;
    legacy.hash = computeChainedHash(JSON.stringify({ ...legacy, hash: undefined }), previous);
    previous = legacy.hash;
    return legacy;
  });
}

const write = (file: string, entries: Entry[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
};

const read = (file: string): Entry[] =>
  fs.readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry);

const chainFile = (logDir: string, id: string) => path.join(logDir, 'chains', `${id}.jsonl`);
const idOf = (file: string) => path.basename(file, '.jsonl');
const idsOnDisk = (logDir: string) => chainFilesOf(logDir).map(idOf);
const headOf = (entries: Entry[]): Head => ({ seq: entries[entries.length - 1].seq!, hash: entries[entries.length - 1].hash });

interface Scene {
  root: string;
  logDir: string;
  /** The chain the first process wrote. */
  id: string;
  /** That chain's file. */
  file: string;
  /** What the file held when the anchor was written. */
  entries: Entry[];
  /** The credential store that holds the anchor. */
  store: MemoryStore;
}

interface Attack {
  name: string;
  tamper(scene: Scene): void | Promise<void>;
  /** What `audit verify` must report about the anchor; absent when the chain alone catches it. */
  anchor?: AuditVerification['anchor']['status'];
}

/** Changes inside a chain's file. The chain catches each one, with or without an anchor. */
const CHAIN_ATTACKS: Attack[] = [
  {
    name: 'alter an entry (a failed read rewritten as a success)',
    tamper({ file, entries }) {
      const forged = entries.map((e) => ({ ...e }));
      forged[4] = { ...forged[4], data: { ...forged[4].data, success: true, error: undefined } };
      write(file, forged);
    },
  },
  {
    name: 'alter an entry (a different service named)',
    tamper({ file, entries }) {
      const forged = entries.map((e) => ({ ...e }));
      forged[7] = { ...forged[7], data: { ...forged[7].data, service: 'something-else' } };
      write(file, forged);
    },
  },
  {
    name: 'alter a sequence number',
    tamper({ file, entries }) {
      const forged = entries.map((e) => ({ ...e }));
      forged[9] = { ...forged[9], seq: 99 };
      write(file, forged);
    },
  },
  {
    name: 'insert an entry in the middle',
    tamper({ file, entries }) {
      const forged = [...entries];
      forged.splice(5, 0, { ...entries[5], id: 'inserted' });
      write(file, forged);
    },
  },
  {
    name: 'append a forged entry that does not link to the last one',
    tamper({ file, entries }) {
      write(file, [...entries, { ...entries[1], id: 'appended' }]);
    },
  },
  {
    name: 'delete an entry in the middle',
    tamper({ file, entries }) {
      write(file, entries.filter((_, i) => i !== 6));
    },
  },
  {
    name: 'delete an entry in the middle and re-link the hashes around the gap (the sequence numbers no longer run on)',
    tamper({ file, entries }) {
      const kept = entries.filter((_, i) => i !== 6);
      let previous = GENESIS;
      write(file, kept.map((entry) => {
        const relinked: Entry = { ...entry, previousHash: previous };
        relinked.hash = computeChainedHash(JSON.stringify({ ...relinked, hash: undefined }), previous);
        previous = relinked.hash;
        return relinked;
      }));
    },
  },
  {
    name: 'delete the first entry',
    tamper({ file, entries }) {
      write(file, entries.slice(1));
    },
  },
  {
    name: 'delete the first four entries and rebuild the rest as a chain that names itself and starts at sequence 5',
    tamper({ file, entries, id }) {
      const kept = entries.slice(4).map((e, i) => (i === 0 ? { ...e, chain: { id } } : e));
      write(file, rechain(kept, 5));
    },
  },
  {
    name: 'delete the first four entries and rebuild the rest from sequence 1, without the entry that names the chain',
    tamper({ file, entries }) {
      write(file, rechain(entries.slice(4)));
    },
  },
  {
    name: 'swap two entries',
    tamper({ file, entries }) {
      const forged = [...entries];
      [forged[2], forged[3]] = [forged[3], forged[2]];
      write(file, forged);
    },
  },
  {
    name: 'replace a line with text that is not an entry',
    tamper({ file, entries }) {
      const lines = entries.map((e) => JSON.stringify(e));
      lines[8] = 'not json';
      fs.writeFileSync(file, lines.join('\n') + '\n');
    },
  },
  {
    name: 'cut a line in the middle of the file short (a torn line that is not the last)',
    tamper({ file, entries }) {
      const lines = entries.map((e) => JSON.stringify(e));
      lines[8] = lines[8].slice(0, 40);
      fs.writeFileSync(file, lines.join('\n') + '\n');
    },
  },
  {
    name: 'strip the sequence number from one entry and recompute its hash',
    tamper({ file, entries }) {
      const forged = entries.map((e) => ({ ...e }));
      const { seq: _seq, ...rest } = forged[11];
      const stripped = rest as Entry;
      stripped.hash = computeChainedHash(JSON.stringify({ ...stripped, hash: undefined }), stripped.previousHash);
      forged[11] = stripped;
      write(file, forged);
    },
  },
  {
    name: 'give the file another chain\'s name (its first entry names the chain it was written as)',
    tamper({ logDir, file }) {
      fs.renameSync(file, chainFile(logDir, NEWER_ID));
    },
  },
  {
    name: 'rebuild the chain under a first entry that names another chain',
    tamper({ file, entries }) {
      write(file, asChain(entries, NEWER_ID));
    },
  },
  {
    name: 'rebuild the chain from a first entry that links to something before it',
    tamper({ file, entries }) {
      write(file, rechain(entries, 1, 'ab'.repeat(32)));
    },
  },
];

/**
 * Changes that leave every chain valid on its own terms. Nothing in the log
 * shows them; the anchor does.
 */
const ANCHOR_ATTACKS: Attack[] = [
  {
    name: 'truncate the tail (the last four entries removed)',
    anchor: 'truncated',
    tamper({ file, entries }) {
      write(file, entries.slice(0, -4));
    },
  },
  {
    name: 'cut the last entry in the middle of its line (made to look like a writer that stopped there)',
    anchor: 'truncated',
    tamper({ file }) {
      const text = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, text.slice(0, text.length - 60));
    },
  },
  {
    name: 'empty the file',
    anchor: 'truncated',
    tamper({ file }) {
      fs.writeFileSync(file, '');
    },
  },
  {
    name: 'delete the file',
    anchor: 'missing',
    tamper({ file }) {
      fs.rmSync(file);
    },
  },
  {
    name: 'delete the whole audit directory',
    anchor: 'missing',
    tamper({ logDir }) {
      fs.rmSync(logDir, { recursive: true });
    },
  },
  {
    name: 'remove every read, turn failures into successes, and rebuild the chain',
    anchor: 'truncated',
    tamper({ file, entries, id }) {
      const kept = entries
        .filter((e) => e.data.operation !== 'read')
        .map((e) => ({ ...e, data: { service: e.data.service, operation: e.data.operation, success: true } }));
      write(file, asChain(kept, id));
    },
  },
  {
    name: 'rewrite one entry and rebuild the chain at the same length',
    anchor: 'rebuilt',
    tamper({ file, entries }) {
      const forged = entries.map((e) => ({ ...e }));
      forged[4] = { ...forged[4], data: { service: forged[4].data.service, operation: 'use', success: true } };
      write(file, rechain(forged));
    },
  },
  {
    name: 'rebuild the chain and pad it with invented entries past the anchored sequence',
    anchor: 'rebuilt',
    tamper({ file, entries, id }) {
      const kept = entries.filter((e) => e.data.operation !== 'read');
      const padding = Array.from({ length: 8 }, (_, i) => ({ ...entries[1], id: `invented-${i}` }));
      write(file, asChain([...kept, ...padding], id));
    },
  },
  {
    name: 'put back an older copy of the file (roll the chain back, leave the anchor)',
    anchor: 'truncated',
    tamper({ file, entries }) {
      // The first eight entries are exactly what the file held four entries ago.
      write(file, entries.slice(0, 8));
    },
  },
  {
    name: 'start the chain again from sequence 1 with one invented entry',
    anchor: 'truncated',
    tamper({ file, entries, id }) {
      write(file, asChain([{ ...entries[1], id: 'fresh' }], id));
    },
  },
  {
    name: 'delete the chain and put a chain of invented entries, under an id of its own, in its place',
    anchor: 'missing',
    tamper({ logDir, file, entries }) {
      fs.rmSync(file);
      write(chainFile(logDir, NEWER_ID), asChain(entries.map((e) => ({ ...e, data: { ...e.data, success: true, error: undefined } })), NEWER_ID));
    },
  },
  {
    // What pruning leaves: a newer chain whose first entry seals one that is
    // no longer there. Nothing was pruned here, and the anchor says so.
    name: 'delete the chain and add a newer one that seals its last entry (made to look like pruning)',
    anchor: 'missing',
    tamper({ logDir, file, entries, id }) {
      fs.rmSync(file);
      write(chainFile(logDir, NEWER_ID), asChain([{ ...entries[1], id: 'after' }], NEWER_ID, { [id]: headOf(entries) }));
    },
  },
  {
    name: 'cut the chain short and add a newer one that seals it where it now ends',
    anchor: 'truncated',
    tamper({ logDir, file, entries, id }) {
      const kept = entries.slice(0, 8);
      write(file, kept);
      write(chainFile(logDir, NEWER_ID), asChain([{ ...entries[1], id: 'after' }], NEWER_ID, { [id]: headOf(kept) }));
    },
  },
  {
    name: 'replace the file by a link to a copy of it kept elsewhere (a link is not read)',
    anchor: 'missing',
    tamper({ root, file }) {
      const copy = path.join(root, 'elsewhere.jsonl');
      fs.renameSync(file, copy);
      fs.symlinkSync(copy, file);
    },
  },
  {
    name: 'replace the file by a directory of the same name',
    anchor: 'missing',
    tamper({ file }) {
      fs.rmSync(file);
      fs.mkdirSync(file);
    },
  },
];

describe('NIST AU-9 / AU-10: tampering with the audit log', () => {
  let scene: Scene;

  /** Entries the way the proxies write them. */
  async function log(logger: AuditLogger, count: number, from = 0): Promise<void> {
    for (let i = from; i < from + count; i++) {
      await logger.logCredentialAccess('system', 'system', {
        service: i % 2 ? 'github' : 'anthropic',
        operation: i % 3 === 0 ? 'read' : 'use',
        success: i !== 4,
        error: i === 4 ? 'Policy denied: DELETE /v1/x' : undefined,
      });
    }
  }

  /** What a serving process does at shutdown, or once per interval: anchor the log where it ends. */
  async function anchor(logger: AuditLogger, store = scene.store): Promise<void> {
    const writer = createAuditAnchorWriter({ logger, store, intervalSeconds: 60, report: () => {} });
    await writer.ready;
    await writer.stop();
  }

  /** A second process: its own chain of `count` entries, which seals what is on disk; anchored unless `store` is null. */
  async function another(count: number, from: number, store: MemoryStore | null = scene.store, logDir = scene.logDir): Promise<{ logger: AuditLogger; id: string; file: string }> {
    const logger = new AuditLogger({ logDir });
    await logger.initialize();
    await log(logger, count, from);
    if (store) await anchor(logger, store);
    const id = logger.getPosition().chain!;
    logger.close();
    return { logger, id, file: chainFile(logDir, id) };
  }

  beforeEach(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-au9-'));
    const logDir = path.join(root, 'audit');
    const store = new MemoryStore();
    scene = { root, logDir, id: '', file: '', entries: [], store };
    const logger = new AuditLogger({ logDir });
    await logger.initialize();
    await log(logger, ENTRIES);
    await anchor(logger);
    logger.close();
    scene.id = logger.getPosition().chain!;
    scene.file = chainFile(logDir, scene.id);
    scene.entries = read(scene.file);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(scene.root, { recursive: true, force: true });
  });

  /** What `aquaman audit verify` does: a fresh logger opened for reading on the directory, and the anchor from the store. */
  async function verify(store = scene.store, logDir = scene.logDir): Promise<AuditVerification> {
    const logger = new AuditLogger({ logDir, readOnly: true });
    await logger.initialize();
    return verifyAuditLog({ logger, openStore: async () => store, anchoring: true });
  }

  it('the untouched log verifies against its anchor, and holds every entry that was written', async () => {
    expect(idsOnDisk(scene.logDir)).toEqual([scene.id]);
    expect(scene.entries).toHaveLength(ENTRIES);
    expect(scene.entries.map((e) => e.seq)).toEqual(Array.from({ length: ENTRIES }, (_, i) => i + 1));
    expect(scene.entries[0].chain).toEqual({ id: scene.id });
    expect(scene.entries.slice(1).every((e) => e.chain === undefined)).toBe(true);
    const result = await verify();
    expect(result.valid).toBe(true);
    expect(result.chain).toMatchObject({ valid: true, errors: [], entries: ENTRIES, missing: [] });
    expect(result.chain.chains).toEqual([
      expect.objectContaining({ id: scene.id, entries: ENTRIES, firstSeq: 1, lastSeq: ENTRIES, lastHash: scene.entries[ENTRIES - 1].hash, seals: {}, cut: false, errors: [] }),
    ]);
    expect(result.anchor).toMatchObject({ status: 'matches', chains: 1, unanchored: 0 });
    const stored = await readAuditAnchor(scene.store);
    expect(stored).toMatchObject({ v: 2, chains: { [scene.id]: headOf(scene.entries) } });
    // Nothing was pruned: the anchor does not say the log begins after its first chain.
    expect([undefined, scene.id]).toContain(stored!.from);
  });

  it('the rebuilt-chain helpers produce what the logger would: re-linking the untouched chain changes nothing', () => {
    expect(rechain(scene.entries)).toEqual(scene.entries);
    expect(asChain(scene.entries, scene.id)).toEqual(scene.entries);
  });

  describe('changes inside a chain break it', () => {
    for (const attack of CHAIN_ATTACKS) {
      it(`detected: ${attack.name}`, async () => {
        await attack.tamper(scene);
        const result = await verify();
        expect(result.valid).toBe(false);
        expect(result.chain.valid).toBe(false);
        expect(result.chain.errors.length).toBeGreaterThan(0);
        // The chain says so on its own, with no anchor to consult.
        expect((await verify(new MemoryStore())).valid).toBe(false);
      });
    }
  });

  describe('changes that leave valid chains are caught by the anchor', () => {
    for (const attack of ANCHOR_ATTACKS) {
      it(`detected: ${attack.name}`, async () => {
        await attack.tamper(scene);
        const result = await verify();
        expect(result.valid).toBe(false);
        expect(result.anchor.status).toBe(attack.anchor);
        expect(result.anchor.message).toContain(`chain ${scene.id}`);
        expect(result.fix).toContain('aquaman audit accept');
      });

      it(`the same change with no anchor to compare against passes, which is why the anchor exists: ${attack.name}`, async () => {
        await attack.tamper(scene);
        const result = await verify(new MemoryStore());
        expect(result.chain.valid).toBe(true);
        expect(result.anchor.status).toBe('not_anchored');
        expect(result.valid).toBe(true);
      });
    }

    it('detected: an anchor for a sequence beyond the end of an otherwise untouched chain', async () => {
      await scene.store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify({ v: 2, chains: { [scene.id]: { seq: ENTRIES + 5, hash: 'ab'.repeat(32) } }, at: new Date().toISOString() }));
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('truncated');
      expect(result.anchor.message).toContain(`ends at sequence ${ENTRIES}, and the anchor`);
    });

    it('detected: an old copy put back with entries appended to it afterwards (the anchored entry is no longer there)', async () => {
      // Roll back to eight entries, then carry on from there past the anchored sequence.
      const kept = scene.entries.slice(0, 8);
      write(scene.file, [...kept, ...rechain(scene.entries.slice(2, 8).map((e, i) => ({ ...e, id: `later-${i}` })), 9, kept[7].hash)]);
      const result = await verify();
      expect(result.chain.valid).toBe(true);
      expect(result.chain.chains[0].lastSeq).toBe(14);
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('rebuilt');
    });

    for (const [what, value] of [
      ['a value with no chains', '{"v":2,"at":"2026-01-01T00:00:00.000Z"}'],
      ['chains as a list', '{"v":2,"chains":[],"at":"2026-01-01T00:00:00.000Z"}'],
      ['a sequence written as text', `{"v":2,"chains":{"${OLDER_ID}":{"seq":"12","hash":"${'ab'.repeat(32)}"}},"at":"2026-01-01T00:00:00.000Z"}`],
      ['a hash that is not one', `{"v":2,"chains":{"${OLDER_ID}":{"seq":12,"hash":"yes"}},"at":"2026-01-01T00:00:00.000Z"}`],
      ['an earlier version\'s anchor without its sequence', '{"v":1,"hash":"' + 'ab'.repeat(32) + '","at":"2026-01-01T00:00:00.000Z"}'],
      ['a version nobody wrote', '{"v":3,"chains":{},"at":"2026-01-01T00:00:00.000Z"}'],
      ['text that is not JSON', 'anchored, honest'],
    ] as const) {
      it(`detected: the anchor replaced with something that is not an anchor (${what})`, async () => {
        await scene.store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, value);
        const result = await verify();
        expect(result.valid).toBe(false);
        expect(result.anchor.status).toBe('malformed');
      });
    }

    it('a credential store that cannot be read fails the check: the chains alone do not show a log cut short', async () => {
      write(scene.file, scene.entries.slice(0, -4));
      const logger = new AuditLogger({ logDir: scene.logDir, readOnly: true });
      const result = await verifyAuditLog({ logger, openStore: async () => { throw new Error('the vault is locked'); }, anchoring: true });
      expect(result.chain.valid).toBe(true);
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('unreadable');
    });
  });

  describe('several writers', () => {
    it('two loggers that write at the same time never share a file, each numbers its own entries from 1, and the log verifies', async () => {
      const a = new AuditLogger({ logDir: scene.logDir });
      const b = new AuditLogger({ logDir: scene.logDir });
      await Promise.all(Array.from({ length: 40 }, (_, i) => log(i % 2 ? a : b, 1, i)));
      const [idA, idB] = [a.getPosition().chain!, b.getPosition().chain!];
      expect(idA).not.toBe(idB);
      expect(idsOnDisk(scene.logDir).sort()).toEqual([scene.id, idA, idB].sort());
      for (const id of [idA, idB]) {
        const entries = read(chainFile(scene.logDir, id));
        expect(entries.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect(entries[0].chain!.id).toBe(id);
      }
      await anchor(a);
      await anchor(b);
      a.close();
      b.close();
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain.entries).toBe(ENTRIES + 40);
      expect(result.anchor).toMatchObject({ status: 'matches', unanchored: 0 });
      // Each was cut short in turn: the anchor holds a line for both.
      for (const id of [idA, idB]) {
        const file = chainFile(scene.logDir, id);
        const whole = read(file);
        write(file, whole.slice(0, -1));
        expect((await verify()).anchor.status).toBe('truncated');
        write(file, whole);
        expect((await verify()).valid).toBe(true);
      }
    });

    it('the anchor of one writer does not drop the line of another: both newest chains stay anchored whoever writes last', async () => {
      const a = new AuditLogger({ logDir: scene.logDir });
      const b = new AuditLogger({ logDir: scene.logDir });
      await log(a, 3, 20);
      await log(b, 3, 30);
      const writerA = createAuditAnchorWriter({ logger: a, store: scene.store, intervalSeconds: 3600, report: () => {} });
      const writerB = createAuditAnchorWriter({ logger: b, store: scene.store, intervalSeconds: 3600, report: () => {} });
      await Promise.all([writerA.ready, writerB.ready]);
      await Promise.all([writerA.flush(), writerB.flush()]);
      await log(a, 2, 40);
      await log(b, 2, 50);
      await Promise.all([writerB.stop(), writerA.stop()]);
      const stored = await readAuditAnchor(scene.store);
      expect(stored!.chains[a.getPosition().chain!]).toMatchObject({ seq: 5 });
      expect(stored!.chains[b.getPosition().chain!]).toMatchObject({ seq: 5 });
      // The first process's chain is sealed by both and needs no line of its own.
      expect(Object.keys(stored!.chains)).toHaveLength(2);
      expect((await verify()).anchor).toMatchObject({ status: 'matches', unanchored: 0 });
      a.close();
      b.close();
    });

    it('chain ids stay in the order the chains began when the clock goes back', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2019-06-01T00:00:00.000Z'));
      const { id: second } = await another(2, 20, null);
      const { id: third } = await another(2, 30, null);
      expect(scene.id < second).toBe(true);
      expect(second < third).toBe(true);
      expect(idsOnDisk(scene.logDir)).toEqual([scene.id, second, third]);
      vi.useRealTimers();
      const result = await verify();
      expect(result.valid).toBe(true);
      // Each seals the one before it, which is only so when it is read as the later one.
      expect(Object.keys(read(chainFile(scene.logDir, third))[0].chain!.seals!)).toEqual([second]);
    });

    it('a file named for the last moment an id can hold does not take the chains begun after it out of the log: an entry is acknowledged only if a reader will read it', async () => {
      // Any program running as the user can make an empty file with this name. No id can be ordered after it.
      const last = chainFile(scene.logDir, '9999-12-31T23-59-59-999Z-00000000');
      fs.writeFileSync(last, '');
      const logger = new AuditLogger({ logDir: scene.logDir });
      let acknowledged = 0;
      const refusals: string[] = [];
      for (let i = 0; i < 3; i++) {
        await log(logger, 1, 20 + i).then(() => { acknowledged++; }, (err: Error) => { refusals.push(err.message); });
      }
      logger.close();
      const result = await verify(new MemoryStore());
      expect(result.chain.entries).toBe(ENTRIES + acknowledged);
      // Nothing is written where no reader lists it.
      expect(fs.readdirSync(path.join(scene.logDir, 'chains')).sort()).toEqual([...idsOnDisk(scene.logDir).map((id) => `${id}.jsonl`)].sort());
      // A write that is refused says which file is in the way and what to do.
      for (const refusal of refusals) {
        expect(refusal).toContain(last);
        expect(refusal).toContain('aquaman audit verify');
      }
      expect(acknowledged + refusals.length).toBe(3);

      // With the file gone the log goes on.
      fs.rmSync(last);
      const after = new AuditLogger({ logDir: scene.logDir });
      await log(after, 2, 30);
      after.close();
      expect((await verify(new MemoryStore())).chain.entries).toBe(ENTRIES + acknowledged + 2);
    });

    it('a file dated far ahead of the clock does not stop the log: chains begun after it are ordered after it and read', async () => {
      write(chainFile(scene.logDir, NEWER_ID), asChain([{ ...scene.entries[1], id: 'ahead' }], NEWER_ID));
      const second = await another(2, 20, null);
      const third = await another(2, 30, null);
      expect(NEWER_ID < second.id).toBe(true);
      expect(second.id < third.id).toBe(true);
      const result = await verify(new MemoryStore());
      expect(result.valid).toBe(true);
      expect(result.chain.entries).toBe(ENTRIES + 5);
      expect(result.chain.chains.map((c) => c.id)).toEqual([scene.id, NEWER_ID, second.id, third.id]);
    });
  });

  describe('a chain sealed by a later one', () => {
    /** The first process's chain, then a second process's chain of six entries that seals it. `store: null`: no anchor is written for the second. */
    async function sealed(store: MemoryStore | null = scene.store) {
      const second = await another(6, 20, store);
      return { ...second, entries: read(second.file) };
    }

    it('the later chain\'s first entry holds the last entry of the earlier one, and the anchor then holds only the later chain', async () => {
      const second = await sealed();
      expect(second.entries[0].chain).toEqual({ id: second.id, seals: { [scene.id]: headOf(scene.entries) } });
      expect(second.entries[0].previousHash).toBe(GENESIS);
      expect(second.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      const stored = await readAuditAnchor(scene.store);
      expect(stored!.chains).toEqual({ [second.id]: headOf(second.entries) });
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain).toMatchObject({ entries: ENTRIES + 6, missing: [] });
      expect(result.anchor).toMatchObject({ status: 'matches', chains: 1, unanchored: 0 });
    });

    it('a third chain seals the second and not the first again: a chain is sealed once at its last entry', async () => {
      const second = await sealed();
      const third = await another(2, 40);
      expect(read(third.file)[0].chain!.seals).toEqual({ [second.id]: headOf(second.entries) });
      expect((await verify()).valid).toBe(true);
    });

    // Each of these leaves the earlier chain valid on its own terms, and none
    // needs the anchor: the later chain is what shows it.
    const SEALED_ATTACKS: Array<{ name: string; tamper(s: Scene): void; error: RegExp }> = [
      {
        name: 'the sealed chain cut short',
        tamper: ({ file, entries }) => write(file, entries.slice(0, -4)),
        error: /is not what chain .* sealed: at sequence 12 it has no entry/,
      },
      {
        name: 'the sealed chain emptied',
        tamper: ({ file }) => fs.writeFileSync(file, ''),
        error: /is not what chain .* sealed: at sequence 12 it has no entry/,
      },
      {
        name: 'one entry of the sealed chain rewritten and the chain rebuilt at the same length',
        tamper: ({ file, entries }) => {
          const forged = entries.map((e) => ({ ...e }));
          forged[4] = { ...forged[4], data: { service: forged[4].data.service, operation: 'use', success: true } };
          write(file, rechain(forged));
        },
        error: /is not what chain .* sealed: at sequence 12 it has hash/,
      },
      {
        name: 'the reads removed from the sealed chain and the chain rebuilt and padded past the sealed sequence',
        tamper: ({ file, entries, id }) => {
          const kept = entries.filter((e) => e.data.operation !== 'read');
          write(file, asChain([...kept, ...Array.from({ length: 8 }, (_, i) => ({ ...entries[1], id: `invented-${i}` }))], id));
        },
        error: /is not what chain .* sealed: at sequence 12 it has hash/,
      },
      {
        name: 'the sealed chain replaced by a link to a copy of it',
        tamper: ({ root, file, logDir }) => {
          // An older chain is still there, so the gap cannot pass for pruning.
          write(chainFile(logDir, OLDER_ID), asChain([{ ...read(file)[1], id: 'older' }], OLDER_ID));
          const copy = path.join(root, 'elsewhere.jsonl');
          fs.renameSync(file, copy);
          fs.symlinkSync(copy, file);
        },
        error: /seals chain .*, which is missing while older chains are still there/,
      },
    ];
    for (const attack of SEALED_ATTACKS) {
      it(`detected by the seal alone, with no anchor: ${attack.name}`, async () => {
        await sealed(null);
        attack.tamper(scene);
        const result = await verify(new MemoryStore());
        expect(result.valid).toBe(false);
        expect(result.chain.errors.join('\n')).toMatch(attack.error);
        // And with the anchor of the first process still in the store.
        expect((await verify()).valid).toBe(false);
      });
    }

    it('the oldest chain deleted: named as missing when nothing says where the log begins, and a failure when the anchor says nothing was pruned', async () => {
      const second = await sealed();
      fs.rmSync(scene.file);
      // Without an anchor this is what pruning leaves, and the report names the chain.
      const bare = await verify(new MemoryStore());
      expect(bare.chain).toMatchObject({ valid: true, missing: [scene.id] });
      expect(bare.valid).toBe(true);
      // The anchor holds the second chain and does not say the log begins after the first: nothing was pruned.
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.chain.valid).toBe(true);
      expect(result.anchor.status).toBe('head_missing');
      expect(result.anchor.message).toMatch(new RegExp(`^chain ${scene.id} is missing: a later chain sealed it, and the anchor \\(written .*\\) says the log begins (with its first chain|at chain ${scene.id})$`));
      expect(result.fix).toContain('aquaman audit accept');
      expect(Object.keys((await readAuditAnchor(scene.store))!.chains)).toEqual([second.id]);
    });

    it('detected, with or without an anchor: a chain in the middle deleted (a hole is not what pruning leaves)', async () => {
      const second = await sealed();
      const third = await another(3, 40);
      expect((await verify()).valid).toBe(true);
      fs.rmSync(second.file);
      for (const store of [scene.store, new MemoryStore()]) {
        const result = await verify(store);
        expect(result.valid).toBe(false);
        expect(result.chain.errors).toEqual([`Chain ${third.id} seals chain ${second.id}, which is missing while older chains are still there`]);
      }
    });

    it('detected, with or without an anchor: the oldest chain deleted and an invented older one put in its place', async () => {
      await sealed();
      fs.rmSync(scene.file);
      write(chainFile(scene.logDir, OLDER_ID), asChain(scene.entries.filter((e) => e.data.operation !== 'read'), OLDER_ID));
      for (const store of [scene.store, new MemoryStore()]) {
        const result = await verify(store);
        expect(result.valid).toBe(false);
        expect(result.chain.valid).toBe(false);
      }
    });

    it('detected: the sealed chain and the chain that seals it both rebuilt, so that they agree with each other (the anchor holds the later one)', async () => {
      const second = await sealed();
      const first = asChain(scene.entries.filter((e) => e.data.operation !== 'read'), scene.id);
      write(scene.file, first);
      write(second.file, asChain(second.entries, second.id, { [scene.id]: headOf(first) }));
      const result = await verify();
      expect(result.chain.valid).toBe(true);
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('rebuilt');
    });

    it('detected: the seal taken out of the later chain so that the earlier one can be cut short', async () => {
      const second = await sealed();
      write(second.file, asChain(second.entries, second.id));
      write(scene.file, scene.entries.slice(0, 8));
      const result = await verify();
      expect(result.chain.valid).toBe(true);
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('rebuilt');
    });

    it('detected: the newest chain, which nothing seals, cut short or deleted (the anchor holds it)', async () => {
      const second = await sealed();
      write(second.file, second.entries.slice(0, 3));
      expect((await verify()).anchor.status).toBe('truncated');
      fs.rmSync(second.file);
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('missing');
    });

    it('a process that starts after a sealed chain was deleted does not cover it up: its own chain and anchor are written, and the check still fails', async () => {
      await sealed();
      fs.rmSync(scene.file);
      const restarted = new AuditLogger({ logDir: scene.logDir });
      const writer = createAuditAnchorWriter({ logger: restarted, store: scene.store, intervalSeconds: 60, report: () => {} });
      await writer.ready;
      await log(restarted, 3, 60);
      await writer.stop();
      restarted.close();
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('head_missing');
      expect(result.anchor.message).toContain(`chain ${scene.id} is missing`);
    });

    it('a running process does not cover up a sealed chain deleted under it: the anchor it writes next does not say the log begins later', async () => {
      const running = new AuditLogger({ logDir: scene.logDir });
      const writer = createAuditAnchorWriter({ logger: running, store: scene.store, intervalSeconds: 3600, report: () => {} });
      await writer.ready;
      await log(running, 3, 60);
      await writer.flush();
      expect((await verify()).valid).toBe(true);
      fs.rmSync(scene.file);
      expect((await verify()).anchor.status).toBe('head_missing');
      // Nothing was pruned: only pruning moves where the anchor says the log begins.
      await log(running, 1, 70);
      await writer.flush();
      await writer.stop();
      running.close();
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('head_missing');
    });
  });

  describe('a writer whose file is changed under it', () => {
    it('a chain file removed under its writer: the next entry begins a new chain, said once on stderr and not as an audit failure, and the anchor shows the chain is gone', async () => {
      const logger = new AuditLogger({ logDir: scene.logDir });
      await log(logger, 3, 20);
      await anchor(logger);
      const first = logger.getPosition().chain!;
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      fs.rmSync(chainFile(scene.logDir, first));

      await log(logger, 2, 30);
      const second = logger.getPosition().chain!;
      expect(second).not.toBe(first);
      expect(first < second).toBe(true);
      expect(read(chainFile(scene.logDir, second)).map((e) => e.seq)).toEqual([1, 2]);
      const said = errors.mock.calls.map((c) => String(c[0]));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`chain ${first}`);
      expect(said[0]).toContain('aquaman audit verify');
      expect(said[0]).not.toContain('AUDIT FAILURE');
      logger.close();

      // The entries that went with the file were anchored, so their loss is reported.
      const result = await verify();
      expect(result.chain.valid).toBe(true);
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('missing');
      expect(result.anchor.message).toContain(`chain ${first} is missing`);
    });

    it.each([
      ['moved out of the audit directory', (file: string, away: string) => fs.renameSync(file, away)],
      ['given a second name elsewhere and removed from the directory (ln, then rm)', (file: string, away: string) => { fs.linkSync(file, away); fs.rmSync(file); }],
    ])('a chain file %s under its writer: no entry goes where no reader looks; the writer begins a new chain, and the anchor shows the chain is gone', async (_name, move) => {
      const logger = new AuditLogger({ logDir: scene.logDir });
      await log(logger, 3, 20);
      await anchor(logger);
      const first = logger.getPosition().chain!;
      const away = path.join(scene.root, 'moved-away.jsonl');
      const text = fs.readFileSync(chainFile(scene.logDir, first), 'utf-8');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      move(chainFile(scene.logDir, first), away);

      await log(logger, 2, 30);
      const second = logger.getPosition().chain!;
      expect(second).not.toBe(first);
      // The file the writer held open has a name and a link count of one all along; nothing was added to it.
      expect(fs.readFileSync(away, 'utf-8')).toBe(text);
      expect(read(chainFile(scene.logDir, second)).map((e) => e.seq)).toEqual([1, 2]);
      const said = errors.mock.calls.map((c) => String(c[0]));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`chain ${first}`);
      expect(said[0]).not.toContain('AUDIT FAILURE');
      logger.close();

      const result = await verify();
      expect(result.chain.valid).toBe(true);
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('missing');
      expect(result.anchor.message).toContain(`chain ${first} is missing`);
    });

    it('a chain file cut short under its writer: the entry it adds next no longer links, and the chain is reported broken', async () => {
      const logger = new AuditLogger({ logDir: scene.logDir });
      await log(logger, 6, 20);
      const file = chainFile(scene.logDir, logger.getPosition().chain!);
      write(file, read(file).slice(0, 3));
      await log(logger, 1, 30);
      logger.close();
      const result = await verify(new MemoryStore());
      expect(result.chain.valid).toBe(false);
      expect(result.chain.errors.join('\n')).toMatch(/entry 3: sequence gap \(expected 4, got 7\)/);
    });

    it('a chain file replaced by another file of the same name under its writer: the writer does not write into the replacement', async () => {
      const logger = new AuditLogger({ logDir: scene.logDir });
      await log(logger, 3, 20);
      const id = logger.getPosition().chain!;
      const file = chainFile(scene.logDir, id);
      const forged = asChain([{ ...scene.entries[1], id: 'forged' }], id);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fs.rmSync(file);
      write(file, forged);
      await log(logger, 2, 30);
      logger.close();
      expect(read(file)).toEqual(forged);
      expect(logger.getPosition().chain).not.toBe(id);
      expect(read(chainFile(scene.logDir, logger.getPosition().chain!))).toHaveLength(2);
    });
  });

  describe('only plain files are chains', () => {
    const id = NEWER_ID;

    it('a link with a chain\'s name is not read, whatever it points at, and a new chain neither seals nor follows it', async () => {
      const target = path.join(scene.root, 'forged.jsonl');
      write(target, asChain([{ ...scene.entries[1], id: 'forged' }], id));
      fs.symlinkSync(target, chainFile(scene.logDir, id));
      const before = fs.readFileSync(target, 'utf-8');

      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain.chains.map((c) => c.id)).toEqual([scene.id]);

      const second = await another(2, 20);
      expect(read(second.file)[0].chain!.seals).toEqual({ [scene.id]: headOf(scene.entries) });
      expect(fs.readFileSync(target, 'utf-8')).toBe(before);
      expect(fs.lstatSync(chainFile(scene.logDir, id)).isSymbolicLink()).toBe(true);
      expect((await verify()).valid).toBe(true);
    });

    it('a pipe with a chain\'s name holds up neither a reader nor a writer', async () => {
      execFileSync('mkfifo', [chainFile(scene.logDir, id)]);
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain.chains.map((c) => c.id)).toEqual([scene.id]);
      const second = await another(2, 20);
      expect(Object.keys(read(second.file)[0].chain!.seals!)).toEqual([scene.id]);
      expect((await verify()).valid).toBe(true);
    });

    it('a directory with a chain\'s name is not a chain', async () => {
      fs.mkdirSync(chainFile(scene.logDir, id));
      expect((await verify()).chain.chains.map((c) => c.id)).toEqual([scene.id]);
      const second = await another(2, 20);
      expect(Object.keys(read(second.file)[0].chain!.seals!)).toEqual([scene.id]);
      expect((await verify()).valid).toBe(true);
    });

    it('a file in the chains directory without a chain\'s name is not read, not sealed and not counted', async () => {
      write(path.join(scene.logDir, 'chains', 'notes.jsonl'), [{ ...scene.entries[1], id: 'stray' }]);
      write(path.join(scene.logDir, 'chains', `${OLDER_ID}.jsonl.bak`), [{ ...scene.entries[1], id: 'stray' }]);
      write(path.join(scene.logDir, 'chains', '2020-13-45T99-99-99-999Z-zzzzzzzz.jsonl'), [{ ...scene.entries[1], id: 'stray' }]);
      const second = await another(2, 20);
      expect(Object.keys(read(second.file)[0].chain!.seals!)).toEqual([scene.id]);
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain.chains.map((c) => c.id)).toEqual([scene.id, second.id]);
    });

    it('a reader creates nothing and changes nothing: not in a log, and not where there is none', async () => {
      const snapshot = (dir: string) => fs.existsSync(dir)
        ? fs.readdirSync(dir, { recursive: true }).map(String).sort().map((name) => {
          const s = fs.statSync(path.join(dir, name));
          return `${name}:${s.size}:${s.mtimeMs}`;
        })
        : null;
      // A torn last line is there for a reader to leave alone.
      fs.appendFileSync(scene.file, '{"id":"torn');
      const before = snapshot(scene.logDir);
      const reader = new AuditLogger({ logDir: scene.logDir, readOnly: true });
      await reader.initialize();
      await reader.verifyChain();
      await reader.getEntries();
      await reader.tail(5);
      await verify();
      await expect(reader.logCredentialAccess('system', 'system', { service: 'github', operation: 'read', success: true })).rejects.toThrow(/reading only/);
      expect(() => reader.removeChains([scene.id])).toThrow(/reading only/);
      expect(snapshot(scene.logDir)).toEqual(before);

      const nowhere = path.join(scene.root, 'never-written');
      const result = await verify(new MemoryStore(), nowhere);
      expect(result).toMatchObject({ valid: true, chain: { entries: 0, chains: [] } });
      expect(fs.existsSync(nowhere)).toBe(false);
    });
  });

  describe('a torn last line', () => {
    it('part of an entry at the end of a file, as a writer that stopped there leaves it, is not counted and is not an error', async () => {
      fs.appendFileSync(scene.file, JSON.stringify(scene.entries[1]).slice(0, 80));
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain.entries).toBe(ENTRIES);
      expect(result.chain.chains[0]).toMatchObject({ cut: true, lastSeq: ENTRIES, entries: ENTRIES });
    });

    it('a later chain seals the last whole entry of a file that ends in part of one', async () => {
      fs.appendFileSync(scene.file, JSON.stringify(scene.entries[1]).slice(0, 80));
      const second = await another(2, 20);
      expect(read(second.file)[0].chain!.seals).toEqual({ [scene.id]: headOf(scene.entries) });
      expect((await verify()).valid).toBe(true);
    });

    it('detected: a whole forged line that does not link, added without its line break', async () => {
      fs.appendFileSync(scene.file, JSON.stringify({ ...scene.entries[1], id: 'no-newline' }));
      // Without the line break it is part of a line and is not an entry of the log at all.
      const result = await verify();
      expect(result.chain.entries).toBe(ENTRIES);
      expect((await new AuditLogger({ logDir: scene.logDir, readOnly: true }).getEntries()).some((e) => e.id === 'no-newline')).toBe(false);
      fs.appendFileSync(scene.file, '\n');
      expect((await verify()).chain.valid).toBe(false);
    });
  });

  describe('retention', () => {
    // Every entry fills its file, so every entry is a chain of its own; what is kept is a few of them.
    const FULL = 200;
    const KEPT = 8;
    const bytesOnDisk = () => chainFilesOf(scene.logDir).reduce((n, file) => n + fs.statSync(file).size, 0);
    /**
     * The entries in which the newest chain says what was deleted. They were written after that chain began,
     * which is when the size of the log was last looked at, so they are not part of what was measured then.
     */
    const notedSince = () => {
      const newest = chainFilesOf(scene.logDir).pop();
      if (!newest) return 0;
      return fs.readFileSync(newest, 'utf-8').split('\n')
        .filter((line) => line !== '' && (JSON.parse(line) as { data?: { pruned?: unknown } }).data?.pruned !== undefined)
        .reduce((n, line) => n + Buffer.byteLength(line) + 1, 0);
    };

    /** A logger that keeps `FULL * (KEPT + 1)` bytes, with an anchor writer beside it as in a serving process. */
    async function pruning(store = scene.store, kept = KEPT): Promise<{ logger: AuditLogger; writer: ReturnType<typeof createAuditAnchorWriter>; reports: string[] }> {
      const logger = new AuditLogger({ logDir: scene.logDir, maxArchives: kept, maxLogSizeBytes: FULL });
      await logger.initialize();
      const reports: string[] = [];
      const writer = createAuditAnchorWriter({ logger, store, intervalSeconds: 3600, report: (l) => reports.push(l) });
      await writer.ready;
      return { logger, writer, reports };
    }

    it('a full file ends its chain: the next entry begins another, which seals it', async () => {
      const logger = new AuditLogger({ logDir: scene.logDir, maxLogSizeBytes: FULL, maxArchives: 0 });
      await log(logger, 4, 50);
      logger.close();
      const ids = idsOnDisk(scene.logDir);
      expect(ids).toHaveLength(5);
      expect(logger.ownChains()).toEqual(ids.slice(1));
      for (const [i, id] of ids.entries()) {
        if (i === 0) continue;
        const entries = read(chainFile(scene.logDir, id));
        expect(entries).toHaveLength(1);
        expect(Object.keys(entries[0].chain!.seals!)).toEqual([ids[i - 1]]);
      }
      // `maxArchives: 0` keeps everything.
      expect((await verify(new MemoryStore())).chain).toMatchObject({ valid: true, entries: ENTRIES + 4, missing: [] });
    });

    it('pruned chains are named, not hidden: the anchor records the chain the log begins with now, and the report lists what a seal names and the disk no longer has', async () => {
      const { logger, writer } = await pruning();
      await log(logger, 8, 50);
      await writer.stop();
      logger.close();
      const ids = idsOnDisk(scene.logDir);
      expect(ids.length).toBeGreaterThanOrEqual(2);
      expect(ids).not.toContain(scene.id);
      expect(bytesOnDisk() - notedSince()).toBeLessThanOrEqual(FULL * (KEPT + 1));
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain.missing).toHaveLength(1);
      expect(result.chain.missing[0] < ids[0]).toBe(true);
      expect(result.anchor).toMatchObject({ status: 'matches', from: ids[0], unanchored: 0 });
      // What is kept is everything from some chain on: never a chain with a gap before it.
      expect(logger.ownChains().slice(-ids.length)).toEqual(ids);
    });

    it('the anchor follows pruning at once, not at the next interval: a process killed right after it pruned leaves a log that verifies', async () => {
      // An hour between anchor writes, and the process is never stopped cleanly.
      const { logger } = await pruning();
      await log(logger, 8, 50);
      for (let i = 0; i < 200 && fs.existsSync(scene.file); i++) await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
      const stored = await readAuditAnchor(scene.store);
      expect(stored!.from).toBe(idsOnDisk(scene.logDir)[0]);
      expect((await verify()).valid).toBe(true);
      logger.close();
    });

    it('no chain is deleted before the anchor says the log begins after it', async () => {
      const store = new MemoryStore();
      const set = store.set.bind(store);
      let early = '';
      const everOnDisk = new Set<string>([scene.id]);
      store.set = async (service, key, value) => {
        // What is on disk as an anchor is written must be everything the anchor before it promised.
        const held = await readAuditAnchor(store).catch(() => null);
        const ids = idsOnDisk(scene.logDir);
        ids.forEach((id) => everOnDisk.add(id));
        const gone = [...everOnDisk].filter((id) => !ids.includes(id) && !(held?.from !== undefined && id < held.from));
        if (gone.length > 0) early = `gone before the anchor said so: ${gone.join(', ')}`;
        return set(service, key, value);
      };
      const { logger, writer } = await pruning(store);
      for (let i = 0; i < 10; i++) {
        await log(logger, 1, 50 + i);
        await writer.flush();
      }
      await writer.stop();
      logger.close();
      expect(early).toBe('');
      expect((await readAuditAnchor(store))!.from).toBe(idsOnDisk(scene.logDir)[0]);
      expect((await verify(store)).valid).toBe(true);
    });

    it('detected: after pruning, the oldest chain that was kept deleted', async () => {
      const { logger, writer } = await pruning();
      await log(logger, 8, 50);
      await writer.stop();
      logger.close();
      const oldest = idsOnDisk(scene.logDir)[0];
      fs.rmSync(chainFile(scene.logDir, oldest));
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.anchor).toMatchObject({ status: 'head_missing', from: oldest });
      expect(result.anchor.message).toContain(`chain ${oldest} is missing: a later chain sealed it`);
      expect(result.anchor.message).toContain(`says the log begins at chain ${oldest}`);
    });

    it('detected: after pruning, a chain between the kept ones deleted', async () => {
      const { logger, writer } = await pruning();
      await log(logger, 8, 50);
      await writer.stop();
      logger.close();
      const ids = idsOnDisk(scene.logDir);
      expect(ids.length).toBeGreaterThanOrEqual(3);
      fs.rmSync(chainFile(scene.logDir, ids[1]));
      const result = await verify();
      expect(result.valid).toBe(false);
      expect(result.chain.errors).toEqual([`Chain ${ids[2]} seals chain ${ids[1]}, which is missing while older chains are still there`]);
    });

    it('detected: a chain deleted between the anchor write and the pruning that follows it', async () => {
      // The store stands in for the moment between the two: as it takes the
      // anchor that lets the old chains go, a chain that is to be kept goes too.
      const store = new MemoryStore();
      await store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, (await scene.store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY))!);
      const set = store.set.bind(store);
      let removed = '';
      store.set = async (service, key, value) => {
        const from = (JSON.parse(value) as { from?: string }).from;
        const kept = from === undefined ? [] : idsOnDisk(scene.logDir).filter((id) => id >= from);
        if (removed === '' && kept.length >= 3) {
          removed = kept[1];
          fs.rmSync(chainFile(scene.logDir, removed));
        }
        return set(service, key, value);
      };
      // Room for three chains that each also hold the entry saying what was deleted.
      const { logger, writer } = await pruning(store, KEPT * 3);
      for (let i = 0; i < 10 && removed === ''; i++) {
        await log(logger, 1, 50 + i);
        await writer.flush();
      }
      logger.close();
      expect(removed).not.toBe('');
      const result = await verify(store);
      expect(result.valid).toBe(false);
      expect(result.chain.errors.join('\n')).toContain(`seals chain ${removed}, which is missing while older chains are still there`);
    });

    it('a process that stops before the anchor could be written has pruned nothing, and the log verifies', async () => {
      const { logger, writer } = await pruning();
      scene.store.set = async () => { throw new Error('the process was killed here'); };
      await log(logger, 8, 50);
      await writer.flush();
      logger.close();
      // Far more than is kept, and all of it is still there.
      expect(idsOnDisk(scene.logDir)).toEqual([scene.id, ...logger.ownChains()]);
      expect(bytesOnDisk()).toBeGreaterThan(FULL * (KEPT + 1));
      const result = await verify();
      expect(result.valid).toBe(true);
      expect(result.chain.missing).toEqual([]);
      expect(result.anchor).toMatchObject({ status: 'matches', chains: 1, unanchored: 8 });
      expect([undefined, scene.id]).toContain(result.anchor.from);
    });

    it('a process that stops after the anchor was written and before the files are deleted leaves a log that verifies, and the next process prunes', async () => {
      const { logger, writer } = await pruning();
      // The anchor is written with the new beginning; the deletion that follows never happens.
      logger.removeChains = () => { throw new Error('the process was killed here'); };
      await log(logger, 8, 50);
      await writer.flush();
      logger.close();
      const from = (await readAuditAnchor(scene.store))!.from!;
      expect(from > scene.id).toBe(true);
      expect(idsOnDisk(scene.logDir)).toEqual([scene.id, ...logger.ownChains()]);
      const stopped = await verify();
      expect(stopped.valid).toBe(true);
      expect(stopped.chain.missing).toEqual([]);

      const next = await pruning();
      expect(next.writer.isPaused()).toBe(false);
      await log(next.logger, 1, 70);
      await next.writer.stop();
      next.logger.close();
      const ids = idsOnDisk(scene.logDir);
      expect(ids).not.toContain(scene.id);
      expect(bytesOnDisk() - notedSince()).toBeLessThanOrEqual(FULL * (KEPT + 1));
      const after = await verify();
      expect(after.valid).toBe(true);
      expect(after.anchor).toMatchObject({ status: 'matches', from: ids[0], unanchored: 0 });
      expect(ids[0] >= from).toBe(true);
    });

    it('a command that writes one entry (`selfPrune: false`) deletes nothing, however much the log holds', async () => {
      const logger = new AuditLogger({ logDir: scene.logDir, maxArchives: 1, maxLogSizeBytes: FULL, selfPrune: false });
      await log(logger, 5, 50);
      logger.close();
      expect(idsOnDisk(scene.logDir)).toEqual([scene.id, ...logger.ownChains()]);
      expect((await verify()).valid).toBe(true);
    });

    it('a logger deletes only chains older than its own: one another process began later is not a candidate and is not removed when named', async () => {
      const mine = new AuditLogger({ logDir: scene.logDir, maxArchives: 1, maxLogSizeBytes: 100_000 });
      await log(mine, 1, 50);
      const later = await another(3, 60, null);
      // Far over what it keeps (`FULL` would be), and the only chain it may delete is the one before its own.
      const small = new AuditLogger({ logDir: scene.logDir, maxArchives: 1, maxLogSizeBytes: 100_000 });
      expect(small.pruneCandidates()).toEqual([]);
      (mine as unknown as { maxLogSizeBytes: number }).maxLogSizeBytes = 1;
      expect(mine.pruneCandidates()).toEqual([scene.id]);
      mine.removeChains([scene.id, later.id, mine.getPosition().chain!, NEWER_ID, '../../audit', 'legacy']);
      mine.close();
      expect(idsOnDisk(scene.logDir)).toEqual([mine.getPosition().chain, later.id]);
      // A logger that has written nothing has no chain of its own and deletes nothing.
      small.removeChains([later.id]);
      expect(idsOnDisk(scene.logDir)).toContain(later.id);
    });
  });

  describe('a process that starts on a log that does not match its anchor', () => {
    for (const [name, tamper, lead] of [
      ['cut short', (s: Scene) => write(s.file, s.entries.slice(0, -4)), /^AUDIT FAILURE: the audit log is behind its anchor: chain .* is truncated: it ends at sequence 8/],
      ['deleted', (s: Scene) => fs.rmSync(s.file), /^AUDIT FAILURE: the audit log is behind its anchor: chain .* is missing/],
      ['rebuilt', (s: Scene) => write(s.file, rechain(s.entries.map((e) => ({ ...e, data: { ...e.data, success: true, error: undefined } })))), /^AUDIT FAILURE: the audit log does not match its anchor: chain .* was rebuilt/],
    ] as const) {
      it(`the anchored chain ${name}: it is reported once, the anchor is left alone, and requests are still logged`, async () => {
        const anchored = await scene.store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
        tamper(scene);

        const restarted = new AuditLogger({ logDir: scene.logDir });
        await restarted.initialize();
        const reports: string[] = [];
        const writer = createAuditAnchorWriter({ logger: restarted, store: scene.store, intervalSeconds: 60, report: (l) => reports.push(l) });
        await writer.ready;
        await log(restarted, 3, 96);
        await writer.stop();
        restarted.close();

        expect(writer.isPaused()).toBe(true);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatch(lead);
        expect(reports[0]).toContain('aquaman audit accept');
        // Nor is anything pruned on the word of a record the log does not match.
        expect(reports[0]).toContain('The anchor is left as it is, no new one is written and no old chains are deleted until then.');
        expect(await scene.store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY)).toBe(anchored);
        expect(read(chainFile(scene.logDir, restarted.getPosition().chain!))).toHaveLength(3);
        expect((await verify()).valid).toBe(false);
      });
    }
  });

  describe('the log an earlier version wrote', () => {
    let logDir: string;
    let store: MemoryStore;
    let archive: string;
    let current: string;
    let legacy: Entry[];

    /** Twelve entries as that version left them: six in an archive, six in `current.jsonl`. */
    beforeEach(() => {
      logDir = path.join(scene.root, 'legacy-audit');
      store = new MemoryStore();
      archive = path.join(logDir, 'archive', 'audit-2026-01-01T00-00-00-000Z.jsonl');
      current = path.join(logDir, 'current.jsonl');
      legacy = asLegacy(scene.entries);
      write(archive, legacy.slice(0, 6));
      write(current, legacy.slice(6));
    });

    const v1 = (fields: Record<string, unknown> = {}) =>
      store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify({ v: 1, seq: ENTRIES, hash: legacy[ENTRIES - 1].hash, at: '2026-01-02T00:00:00.000Z', from: 1, ...fields }));

    it('is read as one chain, and the anchor that version stored is its anchor', async () => {
      await v1();
      expect(await readAuditAnchor(store)).toEqual({ v: 2, chains: { legacy: { seq: ENTRIES, hash: legacy[ENTRIES - 1].hash, from: 1 } }, at: '2026-01-02T00:00:00.000Z' });
      const result = await verify(store, logDir);
      expect(result.valid).toBe(true);
      expect(result.chain.chains).toEqual([expect.objectContaining({ id: 'legacy', entries: ENTRIES, firstSeq: 1, lastSeq: ENTRIES, lastHash: legacy[ENTRIES - 1].hash })]);
      expect(result.anchor).toMatchObject({ status: 'matches', chains: 1, unanchored: 0 });
      expect(fs.existsSync(path.join(logDir, 'chains'))).toBe(false);
    });

    it('is never written again: the first new chain seals it with where it begins and ends, and no later chain seals it a second time', async () => {
      await v1();
      const before = [fs.readFileSync(archive, 'utf-8'), fs.readFileSync(current, 'utf-8')];
      const first = await another(3, 20, store, logDir);
      expect(read(first.file)[0].chain).toEqual({ id: first.id, seals: { legacy: { seq: ENTRIES, hash: legacy[ENTRIES - 1].hash, from: 1 } } });
      expect(read(first.file).map((e) => e.seq)).toEqual([1, 2, 3]);
      const second = await another(2, 30, store, logDir);
      expect(Object.keys(read(second.file)[0].chain!.seals!)).toEqual([first.id]);
      expect([fs.readFileSync(archive, 'utf-8'), fs.readFileSync(current, 'utf-8')]).toEqual(before);
      // The anchor moved from the old log to the chain that seals it.
      expect(Object.keys((await readAuditAnchor(store))!.chains)).toEqual([second.id]);
      const result = await verify(store, logDir);
      expect(result.valid).toBe(true);
      expect(result.chain.entries).toBe(ENTRIES + 5);
      expect(result.chain.chains.map((c) => c.id)).toEqual(['legacy', first.id, second.id]);
    });

    const LEGACY_ATTACKS: Array<{ name: string; tamper(): void; anchor: AuditVerification['anchor']['status'] | 'chain'; sealed: RegExp }> = [
      {
        name: 'its tail cut off',
        tamper: () => write(current, legacy.slice(6, 9)),
        anchor: 'truncated',
        sealed: /Chain legacy is not what chain .* sealed: at sequence 12 it has no entry/,
      },
      {
        name: 'its current file deleted',
        tamper: () => fs.rmSync(current),
        anchor: 'truncated',
        sealed: /Chain legacy is not what chain .* sealed: at sequence 12 it has no entry/,
      },
      {
        name: 'all of it deleted',
        tamper: () => { fs.rmSync(current); fs.rmSync(path.join(logDir, 'archive'), { recursive: true }); },
        anchor: 'missing',
        sealed: /^$/,
      },
      {
        name: 'its archive deleted (the head of the log removed, as pruning by that version left it)',
        tamper: () => fs.rmSync(archive),
        anchor: 'head_missing',
        sealed: /Chain legacy begins at sequence 7; it began at 1 when chain .* sealed it/,
      },
      {
        name: 'rebuilt from its first entry at the same length',
        tamper: () => {
          const forged = asLegacy(legacy.map((e) => ({ ...e, data: { ...e.data, success: true, error: undefined } })));
          write(archive, forged.slice(0, 6));
          write(current, forged.slice(6));
        },
        anchor: 'rebuilt',
        sealed: /Chain legacy is not what chain .* sealed: at sequence 12 it has hash/,
      },
      {
        name: 'an entry altered inside its archive',
        tamper: () => {
          const forged = legacy.slice(0, 6).map((e) => ({ ...e }));
          forged[3] = { ...forged[3], data: { ...forged[3].data, service: 'something-else' } };
          write(archive, forged);
        },
        anchor: 'chain',
        sealed: /Archive audit-.*\.jsonl entry 3: hash mismatch/,
      },
      {
        name: 'its archive cut short, so that the current file no longer follows it',
        tamper: () => write(archive, legacy.slice(0, 4)),
        anchor: 'chain',
        sealed: /The log starts at sequence 7, but Archive audit-.*\.jsonl ends at sequence 4/,
      },
      {
        name: 'its archive replaced by a rebuilt one of the same length',
        tamper: () => write(archive, asLegacy(legacy.slice(0, 6).map((e) => ({ ...e, data: { ...e.data, success: true, error: undefined } })))),
        anchor: 'chain',
        sealed: /The log does not link to Archive audit-.*\.jsonl: previousHash mismatch at sequence 7/,
      },
    ];
    for (const attack of LEGACY_ATTACKS) {
      it(`detected against the anchor that version stored: ${attack.name}`, async () => {
        await v1();
        attack.tamper();
        const result = await verify(store, logDir);
        expect(result.valid).toBe(false);
        if (attack.anchor === 'chain') expect(result.chain.errors.join('\n')).toMatch(attack.sealed);
        else expect(result.anchor.status).toBe(attack.anchor);
      });

      it(`detected once a new chain sealed it: ${attack.name}`, async () => {
        const first = await another(3, 20, store, logDir);
        attack.tamper();
        const result = await verify(store, logDir);
        expect(result.valid).toBe(false);
        if (attack.sealed.source === '^$') {
          // Gone whole, it is what pruning leaves; the anchor says nothing was pruned.
          expect(result.chain).toMatchObject({ valid: true, missing: ['legacy'] });
          expect(result.anchor.status).toBe('head_missing');
          expect(result.anchor.message).toContain('the log from before chains is missing');
        } else {
          expect(result.chain.errors.join('\n')).toMatch(attack.sealed);
        }
        expect(Object.keys((await readAuditAnchor(store))!.chains)).toEqual([first.id]);
      });
    }

    it('an anchor that version stored without `from` is one for a whole log: the head removed is detected', async () => {
      await store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify({ v: 1, seq: ENTRIES, hash: legacy[ENTRIES - 1].hash, at: '2026-01-02T00:00:00.000Z' }));
      expect((await verify(store, logDir)).valid).toBe(true);
      fs.rmSync(archive);
      const result = await verify(store, logDir);
      expect(result.valid).toBe(false);
      expect(result.anchor.status).toBe('head_missing');
      expect(result.anchor.message).toMatch(/^entries 1 to 6 of the log from before chains are missing/);
    });

    it('a log that version had pruned itself (its anchor says it begins at 7) verifies, and is sealed with that beginning', async () => {
      fs.rmSync(archive);
      await v1({ from: 7 });
      expect((await verify(store, logDir)).valid).toBe(true);
      const first = await another(1, 20, store, logDir);
      expect(read(first.file)[0].chain!.seals).toEqual({ legacy: { seq: ENTRIES, hash: legacy[ENTRIES - 1].hash, from: 7 } });
      expect((await verify(store, logDir)).valid).toBe(true);
    });

    it('a process that starts on an old log whose head was removed reports it and leaves the anchor alone', async () => {
      await v1();
      const anchored = await store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
      fs.rmSync(archive);
      const restarted = new AuditLogger({ logDir });
      const reports: string[] = [];
      const writer = createAuditAnchorWriter({ logger: restarted, store, intervalSeconds: 60, report: (l) => reports.push(l) });
      await writer.ready;
      await log(restarted, 3, 96);
      await writer.stop();
      restarted.close();
      expect(writer.isPaused()).toBe(true);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatch(/^AUDIT FAILURE: the audit log does not match its anchor: entries 1 to 6 of the log from before chains are missing: they were on disk when the anchor was written/);
      expect(await store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY)).toBe(anchored);
      expect((await verify(store, logDir)).valid).toBe(false);
    });

    it('a log from before sequence numbers verifies, is sealed by its line count, and the same attacks are then caught', async () => {
      const old = unnumbered(scene.entries);
      expect(old.every((e) => e.seq === undefined && e.chain === undefined)).toBe(true);
      fs.rmSync(archive);
      write(current, old);

      const before = await verify(store, logDir);
      expect(before.valid).toBe(true);
      expect(before.chain.chains[0]).toMatchObject({ id: 'legacy', entries: ENTRIES, firstSeq: 1, lastSeq: ENTRIES });
      expect(before.anchor.status).toBe('not_anchored');

      const first = await another(3, 70, store, logDir);
      expect(read(first.file)[0].chain!.seals).toEqual({ legacy: { seq: ENTRIES, hash: old[ENTRIES - 1].hash, from: 1 } });
      expect(read(current)).toEqual(old);
      expect((await verify(store, logDir)).valid).toBe(true);

      write(current, old.slice(0, 10));
      expect((await verify(store, logDir)).chain.errors.join('\n')).toMatch(/Chain legacy is not what chain .* sealed/);
    });

    it('detected: an unnumbered entry removed from the middle, and one appended after numbered entries', async () => {
      fs.rmSync(archive);
      write(current, unnumbered(scene.entries).filter((_, i) => i !== 5));
      expect((await verify(new MemoryStore(), logDir)).chain.valid).toBe(false);

      write(current, [...legacy, unnumbered(scene.entries)[0]]);
      const result = await verify(new MemoryStore(), logDir);
      expect(result.chain.errors).toContain('Entry 12: sequence number missing (expected 13)');
    });

    it('a link at the old log\'s name, and a file in its archive that does not have an archive\'s name, are not read', async () => {
      const elsewhere = path.join(scene.root, 'old-current.jsonl');
      fs.renameSync(current, elsewhere);
      fs.symlinkSync(elsewhere, current);
      write(path.join(logDir, 'archive', 'audit-notes.jsonl'), [{ ...legacy[0], id: 'stray' }]);
      const result = await verify(new MemoryStore(), logDir);
      expect(result.chain.chains).toEqual([expect.objectContaining({ id: 'legacy', entries: 6, lastSeq: 6 })]);
      await v1();
      expect((await verify(store, logDir)).anchor.status).toBe('truncated');
    });

    it('is pruned first and whole, with what that version left beside it, and only after the anchor says the log begins with a chain', async () => {
      await v1();
      for (const name of ['current.wal', 'write.lock', 'write.waiting']) fs.writeFileSync(path.join(logDir, name), '');
      fs.writeFileSync(path.join(logDir, 'archive', 'notes.txt'), 'not the log');
      const set = store.set.bind(store);
      let early = false;
      store.set = async (service, key, value) => {
        if (!fs.existsSync(current) && (await readAuditAnchor(store))?.from === undefined) early = true;
        return set(service, key, value);
      };
      // Twelve old entries are far more than is kept.
      const logger = new AuditLogger({ logDir, maxArchives: 2, maxLogSizeBytes: 600 });
      const writer = createAuditAnchorWriter({ logger, store, intervalSeconds: 3600, report: () => {} });
      await writer.ready;
      await log(logger, 1, 50);
      await writer.stop();
      logger.close();

      expect(early).toBe(false);
      const first = logger.ownChains()[0];
      expect(fs.readdirSync(logDir).sort()).toEqual(['archive', 'chains']);
      // Only the log's own files went.
      expect(fs.readdirSync(path.join(logDir, 'archive'))).toEqual(['notes.txt']);
      // The chain's second entry says what was deleted with the earlier log.
      expect(await readAuditAnchor(store)).toMatchObject({ v: 2, from: first, chains: { [first]: { seq: 2 } } });
      const result = await verify(store, logDir);
      expect(result.valid).toBe(true);
      expect(result.chain.missing).toEqual(['legacy']);
      expect(result.anchor).toMatchObject({ status: 'matches', from: first });
    });
  });

  describe('not yet met', () => {
    // Expects the newest entries to be held by the anchor before the next
    // interval's write.
    it.fails('open: the entries written since the last anchor are reported when they are cut off', async () => {
      const logger = new AuditLogger({ logDir: scene.logDir });
      const writer = createAuditAnchorWriter({ logger, store: scene.store, intervalSeconds: 3600, report: () => {} });
      await writer.ready;
      await log(logger, 2, 80);
      await writer.flush();
      await log(logger, 3, 90);
      const file = chainFile(scene.logDir, logger.getPosition().chain!);
      expect((await verify()).anchor).toMatchObject({ status: 'matches', unanchored: 3 });
      write(file, read(file).slice(0, 2));
      expect((await verify()).valid).toBe(false);
    });

    // A seal holds a chain's last entry as of the moment the later chain
    // began. Expects what the chain's own writer adds after that to be held
    // before that writer's next anchor.
    it.fails('open: entries a writer added after another chain sealed its chain are reported when they are cut off before its next anchor', async () => {
      const store = new MemoryStore();
      const running = new AuditLogger({ logDir: scene.logDir });
      await log(running, 4, 80);
      await another(2, 85, null);
      await log(running, 3, 90);
      const file = chainFile(scene.logDir, running.getPosition().chain!);
      expect((await verify(store)).valid).toBe(true);
      write(file, read(file).slice(0, 4));
      expect((await verify(store)).valid).toBe(false);
    });

    // Expects an entry to be tied to the writer of its chain, not only to the
    // entry before it.
    it.fails('open: correctly hashed entries appended to an anchored chain outside its writer fail verification', async () => {
      const forged = rechain([{ ...scene.entries[1], id: 'forged-1' }, { ...scene.entries[2], id: 'forged-2' }], ENTRIES + 1, scene.entries[ENTRIES - 1].hash);
      write(scene.file, [...scene.entries, ...forged]);
      expect((await verify()).valid).toBe(false);
    });

    // The same, for a whole chain: expects a chain nothing sealed or anchored
    // to be told from one a writer of the log wrote.
    it.fails('open: a chain file no logger wrote, put beside the real ones, fails verification', async () => {
      write(chainFile(scene.logDir, NEWER_ID), asChain(scene.entries.slice(0, 5).map((e, i) => ({ ...e, id: `forged-${i}` })), NEWER_ID, { [scene.id]: headOf(scene.entries) }));
      expect((await verify()).valid).toBe(false);
    });

    // Expects chains that have no anchor yet to be held by more than each other.
    it.fails('open: with no anchor yet, a sealed chain and the chain that seals it, both rebuilt so that they agree, fail verification', async () => {
      const second = await another(6, 20, null);
      const first = asChain(scene.entries.filter((e) => e.data.operation !== 'read'), scene.id);
      write(scene.file, first);
      write(second.file, asChain(read(second.file), second.id, { [scene.id]: headOf(first) }));
      expect((await verify(new MemoryStore())).valid).toBe(false);
    });

    // Expects the check to hold when the stored anchor was changed together
    // with the log.
    it.fails('open: a chain truncated together with its anchor moved back is reported', async () => {
      const kept = scene.entries.slice(0, 8);
      write(scene.file, kept);
      await scene.store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify({ v: 2, chains: { [scene.id]: headOf(kept) }, at: new Date().toISOString() }));
      expect((await verify()).valid).toBe(false);
    });

    // The same, with the anchor removed instead of moved.
    it.fails('open: a chain rebuilt together with its anchor deleted is reported', async () => {
      write(scene.file, asChain(scene.entries.filter((e) => e.data.operation !== 'read'), scene.id));
      await scene.store.delete(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
      expect((await verify()).valid).toBe(false);
    });

    // The same, on the other end of the log.
    it.fails('open: the oldest chain deleted together with the anchor\'s `from` raised is reported', async () => {
      const second = await another(6, 20);
      fs.rmSync(scene.file);
      expect((await verify()).anchor.status).toBe('head_missing');
      const stored = JSON.parse((await scene.store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY))!);
      await scene.store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify({ ...stored, from: second.id }));
      expect((await verify()).valid).toBe(false);
    });

    /**
     * The daemon starts again on a log far smaller than what it keeps and
     * serves a request, its anchor writer beside it. `plant`: before that,
     * one empty file is put in the audit directory under a chain's name,
     * 64 MB long, that uses no disk.
     */
    async function restartedDaemon(plant: boolean): Promise<{ before: string[]; onDisk: string[]; reports: string[]; paused: boolean; result: AuditVerification }> {
      const second = await another(6, 20);
      const before = [scene.id, second.id];
      if (plant) {
        const planted = chainFile(scene.logDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-00000000`);
        fs.closeSync(fs.openSync(planted, 'w', 0o600));
        fs.truncateSync(planted, 64 * 1024 * 1024);
      }
      const logger = new AuditLogger({ logDir: scene.logDir, maxLogSizeBytes: 1_000_000, maxArchives: 1 });
      const reports: string[] = [];
      const writer = createAuditAnchorWriter({ logger, store: scene.store, intervalSeconds: 3600, report: (l) => reports.push(l) });
      await writer.ready;
      await log(logger, 1, 50);
      // The write that moves the log's beginning, then the one that deletes (the next interval, or shutdown).
      await writer.flush();
      await writer.stop();
      logger.close();
      return { before, onDisk: idsOnDisk(scene.logDir), reports, paused: writer.isPaused(), result: await verify() };
    }

    it('a daemon that keeps far more than the log holds prunes nothing when it starts again', async () => {
      const { before, onDisk, reports, paused, result } = await restartedDaemon(false);
      expect(onDisk.slice(0, 2)).toEqual(before);
      expect(onDisk).toHaveLength(3);
      expect(reports).toEqual([]);
      expect(paused).toBe(false);
      expect(result).toMatchObject({ valid: true, chain: { missing: [] }, anchor: { status: 'matches', unanchored: 0 } });
    });

    // Retention counts the bytes of files with a chain's name and deletes the
    // oldest chains when they are over what is kept. Expects a file no logger
    // wrote not to count, or the deletion it causes to show in the check.
    it.fails('open: a large (sparse) file under a chain\'s name does not make the daemon\'s next chain prune the real older chains, or their loss is reported', async () => {
      const { before, onDisk, reports, paused, result } = await restartedDaemon(true);
      // A run that went wrong some other way must not pass for the expected failure: returning here fails this row.
      if (reports.length > 0 || paused) return;
      // Either the chains written before are still there, or their loss is reported.
      const kept = before.every((id) => onDisk.includes(id));
      expect(kept || !result.valid).toBe(true);
    });
  });
});
