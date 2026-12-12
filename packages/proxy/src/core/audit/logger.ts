/**
 * Hash-chained audit log, one chain per writing process.
 *
 * A process that writes entries keeps a file of its own under `chains/` in
 * the audit directory and is the only writer of it, so nothing is shared
 * between writers: no lock, no write-ahead file, no reading of what another
 * process wrote. Each entry carries a sequence number, from 1 in its chain,
 * and the hash of the entry before it, and its own SHA-256 hash covers both.
 * A file that is full ends its chain; the next entry begins another.
 *
 * The first entry of a chain names the chain and seals what was on disk
 * when it began: for every chain that no other chain had sealed at its last
 * entry, the sequence and hash of that entry. So the newest chains vouch for
 * the older ones, and the anchor in the credential store (`audit-anchor.ts`)
 * needs to hold the last entry only of chains nothing has sealed yet.
 *
 * The hash is unkeyed, so a chain alone does not show that its end was
 * removed or that it was rebuilt. That is what seals and the anchor are for.
 *
 * A reader never changes anything, and reads every chain. The log an earlier
 * version wrote (`current.jsonl` and `archive/`) is read as one more chain,
 * `legacy`, and never written again.
 *
 * Note: Credential redaction is handled by OpenClaw's built-in redaction.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { computeChainedHash, generateId } from '../utils/hash.js';
import { expandPath } from '../utils/config.js';
import type {
  AuditEntry,
  ToolCall,
  ToolResult,
  CredentialAccess,
  PrunedSummary,
  PrunedUse
} from '../types.js';
import { RESERVED_SERVICE } from '../credentials/reserved.js';

const GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

const SENSITIVE_KEY_PATTERNS = [
  'key', 'token', 'secret', 'password', 'credential',
  'authorization', 'api_key', 'apikey', 'access_token',
  'refresh_token', 'client_secret',
];

/**
 * Redact sensitive values from a params/result object.
 * Shallow redaction only — replaces top-level keys matching sensitive patterns.
 */
export function redactSensitiveParams(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_KEY_PATTERNS.some(p => lower.includes(p))) {
      result[key] = '[REDACTED]';
    } else {
      result[key] = value;
    }
  }
  return result;
}

// The audit directory is one that other software running as the user can
// write to. Every name in it is opened as a plain file and nothing else: a
// link is not followed, and a pipe or a device under the name fails the open
// and is never waited on, which would hold the whole process.
const PLAIN_ONLY = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function openPlain(file: string, flags: number): number {
  const fd = fs.openSync(file, flags | PLAIN_ONLY, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} is not a plain file`);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  return fd;
}

/** One write call may take only part of the text (a nearly full disk). */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf-8');
  for (let done = 0; done < bytes.length;) done += fs.writeSync(fd, bytes, done);
}

interface FilePart {
  text: string;
  ino: number;
  /** The size of the file when it was read. */
  size: number;
  /** When the file last changed, as the file system has it. */
  ctimeMs: number;
}

function readFrom(file: string, offset: number): FilePart | null {
  let fd: number;
  try {
    fd = openPlain(file, fs.constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const { ino, size, ctimeMs } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.max(0, size - offset));
    const got = fs.readSync(fd, buffer, 0, buffer.length, offset);
    return { text: buffer.toString('utf-8', 0, got), ino, size, ctimeMs };
  } catch {
    return null; // a directory under that name, or a file that cannot be read
  } finally {
    fs.closeSync(fd);
  }
}

function entryEndingAt(file: string, size: number): AuditEntry | null {
  if (size <= 0) return null;
  let fd: number;
  try {
    fd = openPlain(file, fs.constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    if (fs.fstatSync(fd).size < size) return null;
    // Most entries are a few hundred bytes and none is more than a few
    // kilobytes (its path and the paths it also names are cut), so a little
    // is read, and more only when the line turns out longer.
    for (let want = 1024; ; want *= 4) {
      const from = Math.max(0, size - want);
      const buffer = Buffer.alloc(size - from);
      if (fs.readSync(fd, buffer, 0, buffer.length, from) !== buffer.length) return null;
      if (buffer[buffer.length - 1] !== 0x0a) return null;
      const before = buffer.lastIndexOf(0x0a, buffer.length - 2);
      if (before === -1 && from > 0) {
        if (want >= 256 * 1024) return null;
        continue;
      }
      return JSON.parse(buffer.toString('utf-8', before + 1, buffer.length - 1)) as AuditEntry | null;
    }
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The first line of `file` that is not empty, reading no more of the file than that line; undefined when there is none. */
function firstLineOf(file: string): string | undefined {
  let fd: number;
  try {
    fd = openPlain(file, fs.constants.O_RDONLY);
  } catch {
    return undefined;
  }
  try {
    const { size } = fs.fstatSync(fd);
    for (let want = 4096; ; want *= 8) {
      const buffer = Buffer.alloc(Math.min(size, want));
      const got = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const lines = buffer.toString('utf-8', 0, got).split('\n');
      // The last piece may be a line cut by the read.
      if (got < size) lines.pop();
      const first = lines.map((line) => line.trim()).find((line) => line !== '');
      if (first !== undefined || got >= size) return first;
    }
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}


/** The log an earlier version wrote, as a chain. It is older than every other. */
export const LEGACY_CHAIN = 'legacy';
const CHAINS_DIR = 'chains';
/** A chain's file: the time its chain began, eight random hex digits. */
const CHAIN_FILE = /^((\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[0-9a-f]{8})\.jsonl$/;
/** An archive of the legacy log. */
const ARCHIVE_NAME = /^audit-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:_\d+)*\.jsonl$/;
const DEFAULT_MAX_LOG_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_ARCHIVES = 10;

/** The last entry of a chain as another chain or the anchor records it. `from`: for the legacy chain, the sequence it began at. */
export interface ChainHead {
  seq: number;
  hash: string;
  from?: number;
}

export interface AuditLoggerOptions {
  logDir: string;
  enabled?: boolean;
  /** The size at which a chain's file is full and the next entry begins another chain. Default: 10 MB. 0: never. */
  maxLogSizeBytes?: number;
  /**
   * How much log is kept: `maxLogSizeBytes` times this plus one, over all
   * chains. Past that the oldest chains are deleted whole. Default: 10.
   * 0: everything is kept.
   *
   * Note: the audit log records request metadata (service, method, path
   * with query stripped, outcome) and the SHA-256 hash chain, not
   * credential values. Operators should still protect `~/.aquaman/audit/`
   * under their normal local-data retention policy.
   */
  maxArchives?: number;
  /** Open the log for reading only: nothing is created and every write is refused. */
  readOnly?: boolean;
  /**
   * Whether this logger deletes old chains itself when nothing gates the
   * deletion (`gatePruning`). False for a command that writes one entry: a
   * log that has an anchor is pruned only by the process that keeps it.
   */
  selfPrune?: boolean;
  /** How a durable entry is flushed to the disk. Defaults to `fs.fsyncSync`; a test passes its own to see or fail the flush. */
  flush?: (fd: number) => void;
}

/** One chain as it was read. */
export interface ChainReport {
  id: string;
  entries: number;
  /** Sequence of its first entry: 1, or later for a legacy log whose beginning was pruned. Null when it has no entry. */
  firstSeq: number | null;
  lastSeq: number;
  lastHash: string;
  /** What its first entry seals. */
  seals: Record<string, ChainHead>;
  /** Its file ends in part of a line: the writer stopped in the middle of an entry, which is not counted. */
  cut: boolean;
  bytes: number;
  errors: string[];
}

/** Result of reading every chain. */
export interface ChainVerification {
  valid: boolean;
  errors: string[];
  /** Entries in all chains. */
  entries: number;
  chains: ChainReport[];
  /** Chains that a seal names and that are not on disk, all of them older than every chain that is. */
  missing: string[];
}

interface ChainLine {
  /** The parsed entry, or `null` for a line that is not an entry. */
  entry: AuditEntry | null;
  /** The sequence this line holds: its `seq`, or its position for an entry written without one. */
  seq: number;
}

interface ChainData extends ChainReport {
  lines: ChainLine[];
  files: string[];
}

const stampOf = (time: number): string => new Date(time).toISOString().replace(/[:.]/g, '-');

/**
 * The time a chain id names, or null for a text that is no chain id. Digits
 * that are no time (a 31st of February, a 25th hour) are no id: such a name
 * could not be put in order with the ids made from the clock.
 */
function chainTime(id: string): number | null {
  const m = CHAIN_FILE.exec(`${id}.jsonl`);
  if (!m) return null;
  const time = Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7], +m[8]);
  return stampOf(time) === id.slice(0, id.lastIndexOf('-')) ? time : null;
}

/** Whether chain `a` is older than chain `b`. Ids begin with the time; the legacy chain is older than all. */
export function chainOlder(a: string, b: string): boolean {
  if (a === LEGACY_CHAIN || b === LEGACY_CHAIN) return a === LEGACY_CHAIN && b !== LEGACY_CHAIN;
  return a < b;
}

function sealsOf(entry: AuditEntry | null | undefined): Record<string, ChainHead> {
  const seals: Record<string, ChainHead> = {};
  const given = entry?.chain?.seals;
  if (given === null || typeof given !== 'object') return seals;
  for (const [id, head] of Object.entries(given as Record<string, unknown>)) {
    const h = head as ChainHead | null;
    if (h && Number.isSafeInteger(h.seq) && h.seq >= 1 && typeof h.hash === 'string') {
      seals[id] = { seq: h.seq, hash: h.hash, ...(Number.isSafeInteger(h.from) ? { from: h.from } : {}) };
    }
  }
  return seals;
}

/** Check lines that follow one another in one file: sequence, link and hash of each. */
function checkLines(texts: string[], label: string): { lines: ChainLine[]; errors: string[] } {
  const lines: ChainLine[] = [];
  const errors: string[] = [];
  let previousHash: string | null = null;
  let previousSeq = 0;
  let numbered = false;

  for (const [i, text] of texts.entries()) {
    const expectedSeq = previousSeq + 1;
    let entry: AuditEntry;
    try {
      entry = JSON.parse(text) as AuditEntry;
      if (entry === null || typeof entry !== 'object') throw new Error('not an entry');
    } catch {
      errors.push(`${label}${i}: failed to parse JSON`);
      lines.push({ entry: null, seq: expectedSeq });
      previousSeq = expectedSeq;
      continue;
    }

    let seq = expectedSeq;
    if (entry.seq === undefined) {
      if (numbered) errors.push(`${label}${i}: sequence number missing (expected ${expectedSeq})`);
    } else if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) {
      errors.push(`${label}${i}: invalid sequence number ${JSON.stringify(entry.seq)}`);
    } else {
      if (i > 0 && entry.seq !== expectedSeq) {
        errors.push(`${label}${i}: sequence gap (expected ${expectedSeq}, got ${entry.seq})`);
      }
      seq = entry.seq;
      numbered = true;
    }

    if (previousHash !== null && entry.previousHash !== previousHash) {
      errors.push(`${label}${i}: previousHash mismatch (expected ${previousHash}, got ${entry.previousHash})`);
    }
    const expectedHash = computeChainedHash(JSON.stringify({ ...entry, hash: undefined }), entry.previousHash);
    if (entry.hash !== expectedHash) {
      errors.push(`${label}${i}: hash mismatch (expected ${expectedHash}, got ${entry.hash})`);
    }

    lines.push({ entry, seq });
    previousHash = entry.hash;
    previousSeq = seq;
  }
  return { lines, errors };
}

const plainFile = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;

/** The chain files in the audit directory, oldest first. Only plain files with a chain's name. */
function chainFiles(logDir: string): Array<{ id: string; file: string }> {
  const dir = path.join(logDir, CHAINS_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => ({ id: CHAIN_FILE.exec(name)?.[1] ?? '', file: path.join(dir, name) }))
    .filter((chain) => chainTime(chain.id) !== null && plainFile(chain.file))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The files of the legacy log, oldest first: its archives, then its current file. */
function legacyFiles(logDir: string): string[] {
  const archiveDir = path.join(logDir, 'archive');
  let names: string[] = [];
  try {
    names = fs.readdirSync(archiveDir);
  } catch { /* no archives */ }
  const files = names.filter((name) => ARCHIVE_NAME.test(name)).sort().map((name) => path.join(archiveDir, name));
  files.push(path.join(logDir, 'current.jsonl'));
  return files.filter(plainFile);
}

function readChain(id: string, file: string): ChainData {
  const part = readFrom(file, 0);
  const text = part?.text ?? '';
  const whole = text.slice(0, text.lastIndexOf('\n') + 1);
  const { lines, errors } = checkLines(whole.split('\n').filter((line) => line.trim() !== ''), `Chain ${id} entry `);
  if (part === null) errors.push(`Chain ${id}: its file cannot be read`);
  const first = lines[0];
  if (first?.entry) {
    if (first.seq !== 1) errors.push(`Chain ${id} begins at sequence ${first.seq}, not at 1`);
    if (first.entry.previousHash !== GENESIS_HASH) errors.push(`Chain ${id} entry 0: previousHash mismatch (expected ${GENESIS_HASH}, got ${first.entry.previousHash})`);
    if (first.entry.chain?.id !== id) errors.push(`Chain ${id}: its first entry names chain ${JSON.stringify(first.entry.chain?.id ?? null)}`);
  }
  const last = lines[lines.length - 1];
  return {
    id, lines, errors, files: [file],
    entries: lines.length,
    firstSeq: first ? first.seq : null,
    lastSeq: last ? last.seq : 0,
    lastHash: last?.entry?.hash ?? GENESIS_HASH,
    seals: sealsOf(first?.entry),
    cut: text.length > whole.length,
    bytes: part?.size ?? 0,
  };
}

function readLegacy(logDir: string): ChainData | null {
  const files = legacyFiles(logDir);
  const lines: ChainLine[] = [];
  const errors: string[] = [];
  let bytes = 0;
  let before: { line: ChainLine; name: string } | null = null;
  let cut = false;
  for (const file of files) {
    const part = readFrom(file, 0);
    bytes += part?.size ?? 0;
    const isCurrent = path.basename(file) === 'current.jsonl';
    const name = isCurrent ? 'The log' : `Archive ${path.basename(file)}`;
    // A last line without a line break is what a writer stopped mid-entry left; it is not counted, as in a chain.
    const text = part?.text ?? '';
    const whole = isCurrent ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
    if (whole.length < text.length) cut = true;
    const read = checkLines(whole.trim().split('\n').filter((line) => line.length > 0), isCurrent ? 'Entry ' : `${name} entry `);
    errors.push(...read.errors);
    if (read.lines.length === 0) continue;
    const first = read.lines[0];
    if (before) {
      if (first.seq === 1) {
        // Before entries carried a number a full file began the chain again.
        // The log is what follows from here; the files before it were checked each for itself.
        lines.length = 0;
      } else if (before.line.seq !== first.seq - 1) {
        errors.push(`${name} starts at sequence ${first.seq}, but ${before.name} ends at sequence ${before.line.seq}`);
      } else if (before.line.entry && first.entry && before.line.entry.hash !== first.entry.previousHash) {
        errors.push(`${name} does not link to ${before.name}: previousHash mismatch at sequence ${first.seq} (expected ${before.line.entry.hash}, got ${first.entry.previousHash})`);
      }
    }
    // Sequences are those of the whole log, not of the file.
    lines.push(...read.lines);
    before = { line: read.lines[read.lines.length - 1], name };
  }
  if (files.length === 0) return null;
  const first = lines[0];
  if (first?.entry && first.seq === 1 && first.entry.previousHash !== GENESIS_HASH) {
    errors.push(`Entry 0: previousHash mismatch (expected ${GENESIS_HASH}, got ${first.entry.previousHash})`);
  }
  const last = lines[lines.length - 1];
  return {
    id: LEGACY_CHAIN, lines, errors, files,
    entries: lines.length,
    firstSeq: first ? first.seq : null,
    lastSeq: last ? last.seq : 0,
    lastHash: last?.entry?.hash ?? GENESIS_HASH,
    seals: {},
    cut,
    bytes,
  };
}

/** How many callers, and how many services of one caller, are counted by name; the rest are counted together. */
const PRUNED_CALLERS_MAX = 16;
const PRUNED_SERVICES_MAX = 64;
const PRUNED_OTHER = '(other)';

/**
 * What the given chains hold, counted per caller and service. An entry of
 * this kind found in them is added in, so that what an earlier deletion
 * wrote down is not lost with the chain it was written into. The number of
 * names is bounded: a caller that makes up service names fills its own list
 * and no one else's.
 */
function summariseChains(logDir: string, ids: string[], known: ReadonlyMap<string, number> = new Map()): { summary: PrunedSummary; news: boolean } {
  const byCaller = new Map<string, Map<string, PrunedUse>>();
  let entries = 0;
  const use = (callerName: string, serviceName: string): PrunedUse => {
    const caller = byCaller.has(callerName) || byCaller.size < PRUNED_CALLERS_MAX ? callerName : PRUNED_OTHER;
    let services = byCaller.get(caller);
    if (!services) byCaller.set(caller, services = new Map());
    const service = services.has(serviceName) || services.size < PRUNED_SERVICES_MAX ? serviceName : PRUNED_OTHER;
    let counted = services.get(service);
    if (!counted) services.set(service, counted = { caller, service, requests: 0, ok: 0, first: '', last: '' });
    return counted;
  };
  const span = (counted: PrunedUse, first: string, last: string): void => {
    if (first !== '' && (counted.first === '' || first < counted.first)) counted.first = first;
    if (last > counted.last) counted.last = last;
  };
  const text = (value: unknown, fallback: string): string => (typeof value === 'string' && value !== '' ? value.slice(0, 128) : fallback);
  const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);

  const read = ids.map((id) => {
    try {
      const chain = id === LEGACY_CHAIN ? readLegacy(logDir) : readChain(id, path.join(logDir, CHAINS_DIR, `${id}.jsonl`));
      // A file that holds something of which nothing came back could not be read.
      const unread = id !== LEGACY_CHAIN && chain !== null && chain.bytes === 0 && fs.statSync(path.join(logDir, CHAINS_DIR, `${id}.jsonl`)).size > 0;
      return { id, chain: unread ? null : chain };
    } catch {
      return { id, chain: null };
    }
  });
  // An entry of this kind says how far it counted each chain it names. A
  // chain whose file outlived such an entry is counted from there on, never
  // from its beginning again and never left out: what was added to it since
  // (also an entry of this kind, carrying others) is still read.
  const reached = new Map(known);
  const seqOf = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);
  for (const { chain } of read) {
    for (const { entry } of chain?.lines ?? []) {
      const earlier = entry?.type === 'credential_access' ? (entry.data as CredentialAccess).pruned : undefined;
      if (!earlier?.upTo || typeof earlier.upTo !== 'object') continue;
      for (const [id, seq] of Object.entries(earlier.upTo)) reached.set(id, Math.max(seqOf(seq), reached.get(id) ?? 0));
    }
  }
  const upTo: Record<string, number> = {};
  let news = false;
  for (const { id, chain } of read) {
    const from = reached.get(id) ?? 0;
    // A chain nothing has counted yet, or one that cannot be read now, is
    // written down whatever could be counted of it.
    if (!reached.has(id) || !chain) news = true;
    let last = from;
    // The sequence is the line's place in its chain, which an entry written without a number has too.
    for (const { entry, seq } of chain?.lines ?? []) {
      if (!entry) continue;
      if (seq <= from) continue;
      last = Math.max(last, seq);
      news = true;
      const data = entry.data as CredentialAccess;
      if (entry.type !== 'credential_access') {
        entries++;
        continue;
      }
      if (!data.pruned) entries++;
      if (data.pruned) {
        // What an earlier deletion wrote down: carried on, its own entries counted with the rest.
        entries += count(data.pruned.entries);
        for (const earlier of Array.isArray(data.pruned.uses) ? data.pruned.uses : []) {
          const counted = use(text(earlier?.caller, '-'), text(earlier?.service, '-'));
          counted.requests += count(earlier?.requests);
          counted.ok += count(earlier?.ok);
          span(counted, text(earlier?.first, ''), text(earlier?.last, ''));
        }
        continue;
      }
      const at = new Date(entry.timestamp as unknown as string);
      const when = Number.isNaN(at.getTime()) ? '' : at.toISOString();
      const counted = use(text(data.caller, '-'), text(data.service, '-'));
      // A forwarded request has two entries: the first says it was sent, the second how it ended.
      if (data.phase !== 'outcome') counted.requests++;
      if (data.phase !== 'intent' && data.success === true) counted.ok++;
      span(counted, when, when);
    }
    if (chain) upTo[id] = last;
  }
  return { summary: { chains: ids, entries, uses: [...byCaller.values()].flatMap((services) => [...services.values()]), upTo }, news };
}

/** Every chain in the audit directory, oldest first, read whole. */
function readChains(logDir: string): ChainData[] {
  const legacy = readLegacy(logDir);
  return [...(legacy ? [legacy] : []), ...chainFiles(logDir).map(({ id, file }) => readChain(id, file))];
}

/** The chains checked each for itself and against the seals that name them. */
function verifyChains(chains: ChainData[]): ChainVerification {
  const errors = chains.flatMap((chain) => chain.errors);
  const byId = new Map(chains.map((chain) => [chain.id, chain]));
  const missing = new Set<string>();
  for (const chain of chains) {
    for (const [id, head] of Object.entries(chain.seals)) {
      const sealed = byId.get(id);
      if (!sealed) {
        // Pruning deletes the oldest chains first, so a chain that is gone while an older one is still there was not pruned.
        if (chains.some((other) => chainOlder(other.id, id))) errors.push(`Chain ${chain.id} seals chain ${id}, which is missing while older chains are still there`);
        else missing.add(id);
        continue;
      }
      const line = sealed.lines.find((l) => l.seq === head.seq);
      if (!line?.entry || line.entry.hash !== head.hash) {
        errors.push(`Chain ${id} is not what chain ${chain.id} sealed: at sequence ${head.seq} it ${line?.entry ? `has hash ${line.entry.hash}, not ${head.hash}` : 'has no entry'}`);
      }
      if (head.from !== undefined && sealed.firstSeq !== null && sealed.firstSeq > head.from) {
        errors.push(`Chain ${id} begins at sequence ${sealed.firstSeq}; it began at ${head.from} when chain ${chain.id} sealed it`);
      }
    }
  }
  return {
    valid: errors.length === 0,
    errors,
    entries: chains.reduce((n, chain) => n + chain.entries, 0),
    chains: chains.map(({ lines: _lines, files: _files, ...report }) => report),
    missing: [...missing],
  };
}

/**
 * How far each chain is vouched for, starting from `roots` (chain id to the
 * sequence something outside the log holds for it): a chain that is vouched
 * for at all vouches, through its first entry, for what that entry seals.
 */
export function chainCoverage(chains: ChainReport[], roots: Record<string, number>): Map<string, number> {
  const byId = new Map(chains.map((chain) => [chain.id, chain]));
  const covered = new Map<string, number>();
  const todo = Object.entries(roots).filter(([, seq]) => seq >= 1);
  while (todo.length > 0) {
    const [id, seq] = todo.pop()!;
    const had = covered.get(id);
    if (had !== undefined && had >= seq) continue;
    covered.set(id, seq);
    if (had === undefined) for (const [sealed, head] of Object.entries(byId.get(id)?.seals ?? {})) todo.push([sealed, head.seq]);
  }
  return covered;
}

/** The last whole entry of a file, read from its end where that is enough. */
function lastEntryOf(file: string): AuditEntry | null {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size === 0) return null;
  const quick = entryEndingAt(file, size);
  if (quick) return quick;
  const text = readFrom(file, 0)?.text ?? '';
  const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter((line) => line.trim() !== '');
  try {
    return lines.length > 0 ? (JSON.parse(lines[lines.length - 1]) as AuditEntry) : null;
  } catch {
    return null;
  }
}

export class AuditLogger {
  private logDir: string;
  private enabled: boolean;
  private readOnly: boolean;
  private maxLogSizeBytes: number;
  private maxArchives: number;
  private selfPrune: boolean;
  private flush: (fd: number) => void;

  // The chain this logger writes: its open file, and where it stands.
  private fd: number | null = null;
  private chainId: string | null = null;
  private lastSeq = 0;
  private lastHash: string = GENESIS_HASH;
  private size = 0;
  private entryCount = 0;
  private started: string[] = [];
  /** What the first entries of this logger's chains sealed: chain and sequence, as this logger wrote it. */
  private sealed = new Map<string, number>();
  /** The directory entry of the open file has been flushed. */
  private dirFlushed = false;

  private entryListener: (() => void) | null = null;
  private pruneGate: ((chains: string[]) => void) | null = null;
  private pruneListener: (() => void) | null = null;

  constructor(options: AuditLoggerOptions) {
    this.logDir = expandPath(options.logDir);
    this.enabled = options.enabled ?? true;
    this.readOnly = options.readOnly ?? false;
    this.maxLogSizeBytes = options.maxLogSizeBytes ?? DEFAULT_MAX_LOG_SIZE_BYTES;
    this.maxArchives = options.maxArchives ?? DEFAULT_MAX_ARCHIVES;
    this.selfPrune = options.selfPrune ?? true;
    this.flush = options.flush ?? fs.fsyncSync;
  }

  /** Nothing is read or created until the first entry is written. Kept so callers need not know that. */
  async initialize(): Promise<void> {}

  async logToolCall(
    sessionId: string,
    agentId: string,
    tool: string,
    params: Record<string, unknown>
  ): Promise<AuditEntry | null> {
    if (!this.enabled) return null;

    const toolCall: ToolCall = {
      id: generateId(),
      sessionId,
      agentId,
      tool,
      params: redactSensitiveParams(params),
      timestamp: new Date()
    };

    return this.writeEntry('tool_call', sessionId, agentId, toolCall);
  }

  async logToolResult(
    sessionId: string,
    agentId: string,
    toolCallId: string,
    result: unknown,
    error?: string
  ): Promise<AuditEntry | null> {
    if (!this.enabled) return null;

    const redactedResult = (result && typeof result === 'object' && !Array.isArray(result))
      ? redactSensitiveParams(result as Record<string, unknown>)
      : result;

    const toolResult: ToolResult = {
      id: generateId(),
      toolCallId,
      result: redactedResult,
      error,
      timestamp: new Date()
    };

    return this.writeEntry('tool_result', sessionId, agentId, toolResult);
  }

  async logCredentialAccess(
    sessionId: string,
    agentId: string,
    access: CredentialAccess,
    /** `durable`: the entry is flushed to the disk before this returns, for an entry that gates what happens next. */
    options: { durable?: boolean } = {}
  ): Promise<AuditEntry | null> {
    if (!this.enabled) return null;
    return this.writeEntry('credential_access', sessionId, agentId, access, options.durable === true);
  }

  private async writeEntry(
    type: AuditEntry['type'],
    sessionId: string,
    agentId: string,
    data: AuditEntry['data'],
    durable = false
  ): Promise<AuditEntry> {
    return this.appendEntry(type, sessionId, agentId, data, durable);
  }

  /** One entry, written before this returns. */
  private appendEntry(
    type: AuditEntry['type'],
    sessionId: string,
    agentId: string,
    data: AuditEntry['data'],
    durable = false
  ): AuditEntry {
    if (this.readOnly) {
      throw new Error('This audit log was opened for reading only; nothing is written through this logger');
    }
    // Everything from here to the end of the write is synchronous: two
    // entries of one process cannot take the same sequence.
    if (this.fd !== null && this.fileGone()) {
      console.error(`aquaman: the audit file of this process (chain ${this.chainId}) is no longer in the audit directory; it goes on in a new chain. Run: aquaman audit verify`);
      this.closeFile();
    }
    // A full file ends its chain at the next entry. What a deletion writes
    // down is the one entry that still goes into it: the chain that deleted
    // says so itself, and saying so begins no chain.
    if (this.fd !== null && this.full && !this.pruning) this.closeFile();
    let start: AuditEntry['chain'] | undefined;
    const before = { chainId: this.chainId, lastSeq: this.lastSeq, lastHash: this.lastHash, size: this.size };
    if (this.fd === null) start = this.startChain();
    const fd = this.fd!;

    const seq = this.lastSeq + 1;
    const entry: AuditEntry = {
      id: generateId(),
      seq,
      timestamp: new Date(),
      type,
      sessionId,
      agentId,
      data,
      ...(start ? { chain: start } : {}),
      previousHash: this.lastHash,
      hash: '' // computed below
    };
    // The hash covers every field of the entry, the sequence number and
    // what a first entry seals included, and the previous hash.
    entry.hash = computeChainedHash(JSON.stringify({ ...entry, hash: undefined }), this.lastHash);
    const line = JSON.stringify(entry) + '\n';

    try {
      writeAll(fd, line);
    } catch (err) {
      // Part of a line may be in the file. It is taken back, and the chain
      // ends here either way: the next entry begins another, so nothing is
      // ever written after a line that was not finished.
      try { fs.ftruncateSync(fd, this.size); } catch { /* a reader does not count an unfinished last line */ }
      this.closeFile();
      if (start) {
        // A chain whose first entry was not written is no chain: its empty
        // file goes, and this logger stands where it stood before.
        try { fs.unlinkSync(path.join(this.logDir, CHAINS_DIR, `${start.id}.jsonl`)); } catch { /* an empty file is not read as a chain's entries */ }
        this.started.pop();
        Object.assign(this, before);
      }
      throw err;
    }
    this.lastHash = entry.hash;
    this.lastSeq = seq;
    this.size += Buffer.byteLength(line);
    this.entryCount++;
    if (start) for (const [id, head] of Object.entries(start.seals ?? {})) this.sealed.set(id, Math.max(head.seq, this.sealed.get(id) ?? 0));

    // A durable entry is flushed before anything is done on the strength of
    // it, so a crash right after cannot leave the action taken and the entry
    // lost with the page cache. A file made just now exists only in its
    // directory's cache until that is flushed too. If the flush fails the
    // caller does not act; the line is in the file all the same.
    if (durable) {
      this.flush(fd);
      if (!this.dirFlushed) {
        this.flushDirectory();
        this.dirFlushed = true;
      }
    }

    try {
      this.entryListener?.();
    } catch { /* a listener's trouble is not the write's */ }

    if (this.fd === fd && this.maxLogSizeBytes > 0 && this.size >= this.maxLogSizeBytes && !this.full) {
      this.full = true;
      // What an anchor or a seal says of this chain's end should be on the disk.
      try { fs.fsyncSync(fd); } catch { /* the file may be gone */ }
    }
    if (start) this.retain();
    return entry;
  }

  private fileGone(): boolean {
    // Gone, or no longer the file under the chain's name (moved away, or
    // another put in its place): a reader would not find what is written.
    try {
      const open = fs.fstatSync(this.fd!);
      if (open.nlink === 0) return true;
      const named = fs.lstatSync(path.join(this.logDir, CHAINS_DIR, `${this.chainId}.jsonl`), { throwIfNoEntry: false });
      return named === undefined || named.ino !== open.ino || named.dev !== open.dev;
    } catch {
      return true;
    }
  }

  /** The chain's file is closed; the chain stays this logger's position until the next entry begins another. */
  private closeFile(): void {
    if (this.fd === null) return;
    // What an anchor or a seal says of this chain's end should be on the disk.
    try { fs.fsyncSync(this.fd); } catch { /* the file may be gone */ }
    try { fs.closeSync(this.fd); } catch { /* already closed */ }
    this.fd = null;
    this.full = false;
  }

  private flushDirectory(): void {
    try {
      const dir = fs.openSync(path.join(this.logDir, CHAINS_DIR), fs.constants.O_RDONLY);
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } catch { /* not every file system lets a directory be flushed */ }
  }

  /** Begin a chain: a file of its own that did not exist, and what its first entry will say. */
  private startChain(): NonNullable<AuditEntry['chain']> {
    const dir = path.join(this.logDir, CHAINS_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const seals = this.unsealedHeads();
    // After the newest chain on disk also when the clock went back: ids are
    // how chains are ordered. After this writer's own last chain too, which
    // may no longer be on disk (its file removed in the same millisecond).
    const onDisk = chainFiles(this.logDir).pop()?.id;
    const own = this.started[this.started.length - 1];
    const newest = onDisk === undefined || (own !== undefined && chainOlder(onDisk, own)) ? own ?? onDisk : onDisk;
    let stamp = stampOf(Date.now());
    if (newest !== undefined && stamp <= newest.slice(0, stamp.length)) stamp = stampOf(chainTime(newest)! + 1);
    const id = `${stamp}-${randomBytes(4).toString('hex')}`;
    // A file no reader would list must not be written: after the last time an id can name there is none.
    if (chainTime(id) === null) {
      throw new Error(`No audit chain can be ordered after ${path.join(dir, `${newest}.jsonl`)}, which is dated at the end of the time a chain can be named for. Fix: remove that file, then run: aquaman audit verify`);
    }
    this.fd = fs.openSync(
      path.join(dir, `${id}.jsonl`),
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600
    );
    this.chainId = id;
    this.dirFlushed = false;
    this.started.push(id);
    this.lastSeq = 0;
    this.lastHash = GENESIS_HASH;
    this.size = 0;
    return { id, ...(Object.keys(seals).length > 0 ? { seals } : {}) };
  }

  /**
   * The last entry of every chain on disk that no chain has sealed there
   * yet. Reads the first line and the end of each file, not the files.
   */
  private unsealedHeads(): Record<string, ChainHead> {
    const files = chainFiles(this.logDir);
    const sealed = new Map<string, ChainHead[]>();
    const heads = new Map<string, ChainHead>();
    for (const { id, file } of files) {
      let first: AuditEntry | null = null;
      try {
        const line = firstLineOf(file);
        first = line === undefined ? null : (JSON.parse(line) as AuditEntry);
      } catch { /* not an entry: it seals nothing */ }
      for (const [other, head] of Object.entries(sealsOf(first))) sealed.set(other, [...(sealed.get(other) ?? []), head]);
      const last = lastEntryOf(file);
      if (last && Number.isSafeInteger(last.seq) && typeof last.hash === 'string') heads.set(id, { seq: last.seq!, hash: last.hash });
    }
    // The legacy log does not change any more, so it is read once: by the first chain, which seals it.
    if (!sealed.has(LEGACY_CHAIN)) {
      const legacy = readLegacy(this.logDir);
      if (legacy && legacy.firstSeq !== null) heads.set(LEGACY_CHAIN, { seq: legacy.lastSeq, hash: legacy.lastHash, from: legacy.firstSeq });
    }
    const out: Record<string, ChainHead> = {};
    for (const [id, head] of heads) {
      if (!(sealed.get(id) ?? []).some((s) => s.seq === head.seq && s.hash === head.hash)) out[id] = head;
    }
    return out;
  }

  /** The last entry of a chain on disk, read from the end of its file; sequence 0 for a chain with no entry, null for one that is not there. */
  headOf(chain: string): ChainHead | null {
    if (chain === LEGACY_CHAIN) {
      const legacy = readLegacy(this.logDir);
      return legacy ? { seq: legacy.lastSeq, hash: legacy.lastHash, ...(legacy.firstSeq === null ? {} : { from: legacy.firstSeq }) } : null;
    }
    const file = path.join(this.logDir, CHAINS_DIR, `${chain}.jsonl`);
    if (chainTime(chain) === null || !plainFile(file)) return null;
    const last = lastEntryOf(file);
    return last && Number.isSafeInteger(last.seq) && typeof last.hash === 'string' ? { seq: last.seq!, hash: last.hash } : { seq: 0, hash: GENESIS_HASH };
  }

  /**
   * How far the chains this logger began vouch for other chains: what their
   * first entries sealed, as this logger wrote them. Kept in memory and not
   * read back from the files, which other software can write.
   */
  sealedByOwn(): Map<string, number> {
    return new Map(this.sealed);
  }

  /** Flush the open chain file, so that what an anchor is about to say of it is on the disk. */
  flushChain(): void {
    if (this.fd !== null) this.flush(this.fd);
  }

  /** Every chain on disk with its size, oldest first. */
  listChains(): Array<{ id: string; bytes: number }> {
    const size = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    const legacy = legacyFiles(this.logDir);
    return [
      ...(legacy.length > 0 ? [{ id: LEGACY_CHAIN, bytes: legacy.reduce((n, file) => n + size(file), 0) }] : []),
      ...chainFiles(this.logDir).map(({ id, file }) => ({ id, bytes: size(file) })),
    ];
  }

  /**
   * The chains to delete so that what is kept fits: the oldest first, and
   * only chains older than the one this logger writes, so what is gone is
   * always everything before some chain and never a chain in between.
   */
  pruneCandidates(): string[] {
    // Written so that a setting that is not a number keeps everything, as 0 does.
    if (!(this.maxLogSizeBytes > 0) || !(this.maxArchives > 0) || this.chainId === null) return [];
    const budget = this.maxLogSizeBytes * (this.maxArchives + 1);
    const chains = this.listChains();
    let total = chains.reduce((n, chain) => n + chain.bytes, 0);
    const out: string[] = [];
    for (const chain of chains) {
      if (total <= budget || !chainOlder(chain.id, this.chainId)) break;
      out.push(chain.id);
      total -= chain.bytes;
    }
    return out;
  }

  private retain(): void {
    // A chain begun by the entry that says what is being deleted asks for nothing more to be deleted.
    if (this.pruning) return;
    try {
      const chains = this.pruneCandidates();
      if (chains.length === 0) return;
      // Whoever anchors the log is asked first: the anchor has to say the
      // log begins later before the chains that hold its beginning go.
      if (this.pruneGate) this.pruneGate(chains);
      else if (this.selfPrune) this.removeChains(chains);
    } catch { /* keeping too much is not a failed write */ }
  }

  private pruning = false;
  /** Chains this process wrote down whose files are still there: how far, in which of its chains, and whether that entry was flushed. */
  private readonly noted = new Map<string, { seq: number; holder: string; flushed: boolean }>();

  /** Whether the chain file that holds an entry of this process is still the one on disk. */
  private holds(holder: string): boolean {
    if (holder === this.chainId && this.fd !== null) return !this.fileGone();
    return this.started.includes(holder) && plainFile(path.join(this.logDir, CHAINS_DIR, `${holder}.jsonl`));
  }

  /** Flush a chain file of this process; throws when it cannot be. */
  private flushHolder(holder: string): void {
    if (holder === this.chainId && this.fd !== null) {
      this.flush(this.fd);
      return;
    }
    const fd = fs.openSync(path.join(this.logDir, CHAINS_DIR, `${holder}.jsonl`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { this.flush(fd); } finally { fs.closeSync(fd); }
  }
  private readonly unremoved = new Set<string>();
  /** The open file has reached its size: the next entry begins another chain. */
  private full = false;

  /**
   * Delete these chains, each only if it is older than the one this logger
   * writes. What goes with them is written down first, in one entry of this
   * logger's own chain: per caller and service, how many requests, how many
   * ended well, and when the first and the last were. If that entry cannot
   * be written nothing is deleted.
   */
  removeChains(ids: string[]): void {
    if (this.readOnly) throw new Error('This audit log was opened for reading only; nothing is deleted through this logger');
    const going: Array<{ id: string; files: string[] }> = [];
    for (const id of new Set(ids)) {
      if (this.chainId === null || !chainOlder(id, this.chainId)) continue;
      const files = id === LEGACY_CHAIN
        ? [...legacyFiles(this.logDir), ...['current.wal', 'write.lock', 'write.waiting'].map((name) => path.join(this.logDir, name)).filter(plainFile)]
        : chainTime(id) !== null ? [path.join(this.logDir, CHAINS_DIR, `${id}.jsonl`)].filter(plainFile) : [];
      if (files.length > 0) going.push({ id, files });
    }
    if (going.length === 0 || this.pruning) return;

    // What this process wrote down before of a chain whose file is still
    // there holds only while the entry itself is: in a chain file that is
    // still on disk, and flushed.
    for (const [id, note] of this.noted) {
      const there = id === LEGACY_CHAIN ? legacyFiles(this.logDir).length > 0 : plainFile(path.join(this.logDir, CHAINS_DIR, `${id}.jsonl`));
      if (!there || !this.holds(note.holder)) this.noted.delete(id);
    }
    for (const note of this.noted.values()) {
      if (note.flushed) continue;
      this.flushHolder(note.holder);
      for (const other of this.noted.values()) if (other.holder === note.holder) other.flushed = true;
    }

    const known = new Map([...this.noted].map(([id, note]) => [id, note.seq] as const));
    const { summary, news } = summariseChains(this.logDir, going.map((chain) => chain.id), known);
    if (news) {
      const before = { chain: this.chainId, seq: this.lastSeq };
      const note = (flushed: boolean): void => {
        for (const [id, seq] of Object.entries(summary.upTo ?? {})) this.noted.set(id, { seq, holder: this.chainId!, flushed });
      };
      this.pruning = true;
      try {
        this.appendEntry('credential_access', 'system', 'system', {
          service: RESERVED_SERVICE,
          operation: 'rotate',
          success: true,
          note: `${summary.chains.length} chain(s) deleted to keep the log within its size`,
          pruned: summary,
        }, true);
      } catch (err) {
        // The line can be in the file although it could not be flushed: it
        // stands, and nothing is deleted on it until it has been flushed.
        if (this.chainId !== before.chain || this.lastSeq !== before.seq) note(false);
        throw err;
      } finally {
        this.pruning = false;
      }
      note(true);
    }

    let removed = false;
    for (const { id, files } of going) {
      let left = false;
      for (const file of files) {
        try {
          fs.unlinkSync(file);
          removed = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          left = true;
          if (!this.unremoved.has(id)) {
            this.unremoved.add(id);
            console.error(`aquaman: the audit chain ${id} is written down as deleted and could not be removed (${err instanceof Error ? err.message : String(err)}); it is tried again when old chains are next deleted.`);
          }
        }
      }
      if (!left) {
        this.noted.delete(id);
        this.unremoved.delete(id);
      }
    }
    if (removed) {
      try {
        this.pruneListener?.();
      } catch { /* a listener's trouble is not the pruning's */ }
    }
  }

  /** End the chain this logger writes: its next entry begins another. Returns the chain that ended, or null. */
  endChain(): string | null {
    const had = this.fd !== null ? this.chainId : null;
    this.closeFile();
    return had;
  }

  /** Close the file this logger holds open. */
  close(): void {
    this.closeFile();
  }

  /**
   * Read every chain and check it: each for itself, and against the seals
   * that name it. A process may be writing meanwhile, and a seal read after
   * the chain it names can be ahead of what was read of that chain, so a
   * reading with errors is taken again while the files keep changing.
   */
  async verifyChain(): Promise<ChainVerification> {
    let result = verifyChains(readChains(this.logDir));
    for (let again = 0; again < 3 && !result.valid; again++) {
      const before = this.filesMark();
      const next = verifyChains(readChains(this.logDir));
      if (next.valid || this.filesMark() === before) return next;
      result = next;
    }
    return result;
  }

  /** Kept for callers of the earlier name. */
  async verifyIntegrity(): Promise<{ valid: boolean; errors: string[] }> {
    const { valid, errors } = await this.verifyChain();
    return { valid, errors };
  }

  private filesMark(): string {
    return this.listChains().map((chain) => `${chain.id}:${chain.bytes}`).join(',');
  }

  /** The hash of the entry with this sequence in this chain, or null when the chain on disk does not hold it. */
  async hashAt(chain: string, seq: number): Promise<string | null> {
    const data = readChains(this.logDir).find((c) => c.id === chain);
    return data?.lines.find((l) => l.seq === seq)?.entry?.hash ?? null;
  }

  /** Entries of every chain, in the order of their times; entries of one chain keep their order. */
  async getEntries(options?: {
    limit?: number;
    offset?: number;
    type?: AuditEntry['type'];
    sessionId?: string;
  }): Promise<AuditEntry[]> {
    const timed: Array<{ entry: AuditEntry; at: number; chain: number; n: number }> = [];
    for (const [chain, data] of readChains(this.logDir).entries()) {
      let at = 0;
      for (const [n, line] of data.lines.entries()) {
        if (!line.entry) continue;
        // Never before the entry it follows in its own chain, whatever the clock did.
        at = Math.max(at, new Date(line.entry.timestamp).getTime() || 0);
        timed.push({ entry: line.entry, at, chain, n });
      }
    }
    timed.sort((a, b) => a.at - b.at || a.chain - b.chain || a.n - b.n);
    let entries = timed.map((t) => t.entry);
    if (options?.type) entries = entries.filter((e) => e.type === options.type);
    if (options?.sessionId) entries = entries.filter((e) => e.sessionId === options.sessionId);
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? entries.length;
    return entries.slice(offset, offset + limit);
  }

  async tail(count: number = 10): Promise<AuditEntry[]> {
    const entries = await this.getEntries();
    return entries.slice(-count);
  }

  /** Entries this logger wrote, and the hash of the last. */
  getStats(): { entryCount: number; lastHash: string } {
    return { entryCount: this.entryCount, lastHash: this.lastHash };
  }

  /** Where this logger stands: the chain it writes and that chain's last entry. `chain` is null before its first entry. */
  getPosition(): { chain: string | null; lastSeq: number; lastHash: string } {
    return { chain: this.chainId, lastSeq: this.lastSeq, lastHash: this.lastHash };
  }

  /** The chains this logger began, oldest first. */
  ownChains(): string[] {
    return [...this.started];
  }

  /** Called after each entry this logger writes. */
  onEntryWritten(listener: (() => void) | null): void {
    this.entryListener = listener;
  }

  /**
   * Hand the deletion of old chains to `gate`: it is told which chains are
   * to go, and deletes them with `removeChains()` once whatever vouches for
   * the log says it begins later.
   */
  gatePruning(gate: ((chains: string[]) => void) | null): void {
    this.pruneGate = gate;
  }

  /** Called after chains were deleted. */
  onPruned(listener: (() => void) | null): void {
    this.pruneListener = listener;
  }
}

export function createAuditLogger(options: AuditLoggerOptions): AuditLogger {
  return new AuditLogger(options);
}
