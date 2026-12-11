/**
 * The audit log's anchor.
 *
 * The log's hash chains are unkeyed and live in one directory, so the chains
 * alone cannot show that the end of one was cut off, that the log was
 * emptied or deleted, or that it was rebuilt from scratch: each of those
 * leaves chains that are valid on their own terms. The anchor is a small
 * record kept in the credential store under a reserved service name:
 * `{ v: 2, chains, from, at }`. `chains` holds the last entry (sequence and
 * hash) of each chain that no later chain has sealed; a chain's first entry
 * seals the chains that were on disk when it began, so the anchor reaches the
 * older ones through the newer. `from` is the oldest chain that is supposed
 * to be on disk. `aquaman audit verify` compares the two: each anchored
 * chain must be there, reach the anchored sequence and hold the anchored
 * hash at it, and no chain a seal names may be gone unless it is older than
 * `from`.
 *
 * Pruning is the only thing that moves `from`, and the anchor is written
 * before the chains are deleted.
 *
 * A process that writes entries writes the anchor for its own chain: at most
 * once per interval while entries arrive, at once when chains are to be
 * pruned, never while idle, and once more on graceful shutdown. Several
 * processes share the record, so each write starts from what the store
 * holds at that moment, changes its own chain's line and removes what its
 * chains have sealed, and looks once more afterwards that its line is there.
 * The one way back is `aquaman audit accept`, which a person confirms.
 *
 * What the anchor does not cover: entries written after the last anchor (up
 * to one interval's worth), and software that can write to the credential
 * store, which can change the anchor as well as the log.
 */

import { LEGACY_CHAIN, chainCoverage, chainOlder, type AuditLogger, type ChainHead, type ChainVerification } from './core/audit/logger.js';
import type { CredentialStore } from './core/credentials/store.js';
import { RESERVED_SERVICE } from './broker-scope.js';
import { isVaultLocked } from './core/credentials/vault-lock.js';

/** The anchor's key under `RESERVED_SERVICE`. */
export const AUDIT_ANCHOR_KEY = 'audit_anchor';
export const DEFAULT_ANCHOR_INTERVAL_SECONDS = 60;
/** How long a stopping process waits for its last anchor write. */
export const DEFAULT_ANCHOR_STOP_TIMEOUT_MS = 5000;

export interface AuditAnchor {
  v: 2;
  /** The last anchored entry of each chain that no later chain has sealed. For the legacy chain, `from` is the sequence it begins at. */
  chains: Record<string, ChainHead>;
  /** The oldest chain that is supposed to be on disk: the oldest there when the anchor was first written, moved only by pruning. Absent while the log from before chains is still there. */
  from?: string;
  /** When the anchor was written, ISO 8601. */
  at: string;
}

/** The stored value is there but is not an anchor. */
export class AuditAnchorFormatError extends Error {}

const FIX_ACCEPT =
  'If you did not change the log, treat the missing entries as removed and find out what did it. ' +
  'If the change was intended (a backup restored, a log deleted on purpose), stop the proxy and run: aquaman audit accept';

/**
 * Backends where each write starts a vendor CLI, which can ask the person to
 * unlock the vault. An anchor a minute would be a prompt a minute.
 */
const PROMPTING_BACKENDS: readonly string[] = ['1password', 'bitwarden', 'keeper'];
export const PROMPTING_BACKEND_ANCHOR_INTERVAL_SECONDS = 900;

/**
 * Seconds between anchor writes: `audit.anchorIntervalSeconds` when set.
 * Unset, 60, or 900 for a backend whose writes can prompt. `0` (or anything
 * below) is off. A value that is not a number is ignored.
 */
export function resolveAnchorInterval(config: { audit?: { anchorIntervalSeconds?: unknown }; credentials?: { backend?: string } }): number {
  const value = config.audit?.anchorIntervalSeconds;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return PROMPTING_BACKENDS.includes(config.credentials?.backend ?? '')
      ? PROMPTING_BACKEND_ANCHOR_INTERVAL_SECONDS
      : DEFAULT_ANCHOR_INTERVAL_SECONDS;
  }
  return Math.max(0, value);
}

/** A store that keeps values in memory and can be asked to read past that (`CachingStore`). */
type MaybeCached = CredentialStore & { getFresh?(service: string, key: string): Promise<string | null> };


const isHead = (h: unknown): h is ChainHead => {
  const head = h as Partial<ChainHead> | null;
  return !!head && typeof head === 'object' && Number.isSafeInteger(head.seq) && (head.seq as number) >= 1 &&
    typeof head.hash === 'string' && /^[0-9a-f]{64}$/.test(head.hash) &&
    (head.from === undefined || (Number.isSafeInteger(head.from) && head.from >= 1));
};

/**
 * The anchor the store holds, or null. Read past any cache. An anchor an
 * earlier version wrote (`{ v: 1, seq, hash, at, from }`) is the anchor of
 * the legacy chain. Throws `AuditAnchorFormatError` for a value that is not
 * an anchor, and whatever the store throws when it cannot be read.
 */
export async function readAuditAnchor(store: CredentialStore): Promise<AuditAnchor | null> {
  const cached: MaybeCached = store;
  const raw = cached.getFresh
    ? await cached.getFresh(RESERVED_SERVICE, AUDIT_ANCHOR_KEY)
    : await store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const a = parsed as { v?: unknown; chains?: unknown; from?: unknown; at?: unknown; seq?: unknown; hash?: unknown } | null;
  const bad = () => new AuditAnchorFormatError(`the value stored at ${RESERVED_SERVICE}/${AUDIT_ANCHOR_KEY} is not an audit anchor`);
  if (!a || typeof a !== 'object' || typeof a.at !== 'string') throw bad();
  if (a.v === 1) {
    const head = { seq: a.seq, hash: a.hash, from: a.from === undefined ? 1 : a.from };
    if (!isHead(head)) throw bad();
    return { v: 2, chains: { [LEGACY_CHAIN]: head }, at: a.at };
  }
  if (a.v !== 2 || !a.chains || typeof a.chains !== 'object' || Array.isArray(a.chains) || (a.from !== undefined && typeof a.from !== 'string')) throw bad();
  const chains: Record<string, ChainHead> = {};
  for (const [id, head] of Object.entries(a.chains as Record<string, unknown>)) {
    if (!isHead(head)) throw bad();
    chains[id] = { seq: head.seq, hash: head.hash, ...(head.from === undefined ? {} : { from: head.from }) };
  }
  return { v: 2, chains, at: a.at, ...(a.from === undefined ? {} : { from: a.from as string }) };
}

/** Store this anchor through the store's own `set`. */
export async function writeAuditAnchor(store: CredentialStore, anchor: { chains: Record<string, ChainHead>; from?: string }): Promise<AuditAnchor> {
  const written: AuditAnchor = { v: 2, chains: anchor.chains, ...(anchor.from === undefined ? {} : { from: anchor.from }), at: new Date().toISOString() };
  await store.set(RESERVED_SERVICE, AUDIT_ANCHOR_KEY, JSON.stringify(written));
  return written;
}

const sameAnchor = (a: { chains: Record<string, ChainHead>; from?: string }, b: { chains: Record<string, ChainHead>; from?: string }): boolean => {
  const ids = Object.keys(a.chains);
  return a.from === b.from && ids.length === Object.keys(b.chains).length &&
    ids.every((id) => b.chains[id] !== undefined && b.chains[id].seq === a.chains[id].seq && b.chains[id].hash === a.chains[id].hash && b.chains[id].from === a.chains[id].from);
};

export interface AnchorComparison {
  state: 'matches' | 'truncated' | 'missing' | 'rebuilt' | 'head_missing';
  /** Entries nothing vouches for yet; counted when the whole log was read. */
  unanchored: number;
  message: string;
}

const nameOf = (chain: string): string => (chain === LEGACY_CHAIN ? 'the log from before chains' : `chain ${chain}`);

/**
 * Compare the log on disk with an anchor. With `read` (every chain read and
 * checked) the seals are followed too: a sealed chain that is gone must be
 * older than the anchor's `from`. Without it only the anchored chains are
 * looked at, from the ends of their files.
 */
export async function compareLogWithAnchor(logger: AuditLogger, anchor: AuditAnchor, read?: ChainVerification): Promise<AnchorComparison> {
  const fail = (state: AnchorComparison['state'], message: string): AnchorComparison => ({ state, unanchored: 0, message });
  const pruned = (chain: string) => anchor.from !== undefined && chainOlder(chain, anchor.from);
  for (const [chain, head] of Object.entries(anchor.chains)) {
    const report = read?.chains.find((c) => c.id === chain);
    const onDisk: ChainHead | null = read
      ? (report ? { seq: report.lastSeq, hash: report.lastHash, ...(report.firstSeq === null ? {} : { from: report.firstSeq }) } : null)
      : logger.headOf(chain);
    if (onDisk === null) {
      if (pruned(chain)) continue;
      return fail('missing', `${nameOf(chain)} is missing, and the anchor (written ${anchor.at}) records an entry at sequence ${head.seq} of it`);
    }
    if (onDisk.seq < head.seq) {
      return fail('truncated', `${nameOf(chain)} is truncated: it ends at sequence ${onDisk.seq}, and the anchor (written ${anchor.at}) records an entry at sequence ${head.seq}`);
    }
    const hash = onDisk.seq === head.seq ? onDisk.hash : await logger.hashAt(chain, head.seq);
    if (hash !== head.hash) {
      return fail('rebuilt', `${nameOf(chain)} was rebuilt: its entry at sequence ${head.seq} is not the one the anchor (written ${anchor.at}) records`);
    }
    if (head.from !== undefined && onDisk.from !== undefined && onDisk.from > head.from) {
      return fail('head_missing', `entries ${head.from} to ${onDisk.from - 1} of ${nameOf(chain)} are missing: they were on disk when the anchor was written (${anchor.at}), and it now begins at sequence ${onDisk.from}`);
    }
  }
  if (!read) return { state: 'matches', unanchored: 0, message: 'the anchor matches the log' };
  const gone = read.missing.filter((chain) => !pruned(chain));
  if (gone.length > 0) {
    return fail('head_missing', `${gone.length === 1 ? nameOf(gone[0]) + ' is' : `${gone.length} chains (${gone.map(nameOf).join(', ')}) are`} missing: a later chain sealed ${gone.length === 1 ? 'it' : 'them'}, and the anchor (written ${anchor.at}) says the log begins ${anchor.from === undefined ? 'with its first chain' : `at chain ${anchor.from}`}`);
  }
  const covered = chainCoverage(read.chains, Object.fromEntries(Object.entries(anchor.chains).map(([chain, head]) => [chain, head.seq])));
  const unanchored = read.chains.reduce((n, chain) => n + Math.max(0, chain.lastSeq - Math.max(covered.get(chain.id) ?? 0, (chain.firstSeq ?? 1) - 1)), 0);
  const anchoredChains = Object.keys(anchor.chains).length;
  return { state: 'matches', unanchored, message: `the anchor matches the log (${anchoredChains} ${anchoredChains === 1 ? 'chain' : 'chains'} anchored)` };
}

export interface AuditAnchorWriterOptions {
  logger: AuditLogger;
  store: CredentialStore;
  /** Seconds between writes at most. `0` or below: nothing is anchored; an anchor already stored is still told where the log begins before chains are pruned. */
  intervalSeconds: number;
  /** Where failures are printed. Default: stderr. */
  report?: (line: string) => void;
  /** How long `stop()` waits for the last write. Default: 5000 ms. */
  stopTimeoutMs?: number;
}

export interface AuditAnchorWriter {
  /** Settles once the log has been compared with the stored anchor. Never rejects. */
  readonly ready: Promise<void>;
  /** Write the anchor now if the log has grown since the last one. Never rejects. */
  flush(): Promise<void>;
  /** Compare the log with the stored anchor if that has not been possible yet (a vault that was locked), then write. Never rejects. */
  recheck(): Promise<void>;
  stop(): Promise<void>;
  /** Whether anchoring is paused because the log did not match its anchor at start. */
  isPaused(): boolean;
}

/**
 * Where the anchor is to say the log begins: the oldest chain that stays on
 * disk once `pruned` are gone, or undefined when the legacy log stays
 * (nothing was pruned). An anchor that is already stored keeps what it says
 * unless chains are to be pruned: a chain that is gone for any other reason
 * has to stay missing, and the next write must not excuse it.
 */
function beginsAt(logger: AuditLogger, pruned: Set<string>, stored: AuditAnchor | null): string | undefined {
  if (stored !== null && pruned.size === 0) return stored.from;
  const first = logger.listChains().find((chain) => !pruned.has(chain.id))?.id;
  const from = first === undefined || first === LEGACY_CHAIN ? undefined : first;
  // It only moves forward.
  if (stored?.from !== undefined && (from === undefined || chainOlder(from, stored.from))) return stored.from;
  return from;
}

/**
 * Keep the anchor up to date for one logger. Start it right after the logger
 * and stop it on shutdown.
 *
 * On start the anchored chains on disk are compared with the stored anchor.
 * If one is behind it, differs from it or is gone, that is reported as an
 * `AUDIT FAILURE:` line and anchoring pauses until `aquaman audit accept`,
 * so the finding is not overwritten. A failed read or write is reported the
 * same way and retried; it never fails a request.
 */
export function createAuditAnchorWriter(opts: AuditAnchorWriterOptions): AuditAnchorWriter {
  const { logger, store } = opts;
  const report = opts.report ?? ((line: string) => console.error(line));
  const intervalMs = opts.intervalSeconds * 1000;
  const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  const anchoring = intervalMs > 0;

  let loaded = false;
  let paused = false;
  let stale = false;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let chain: Promise<void> = Promise.resolve();
  /** Chains a writer wants gone; they go once the anchor says the log begins after them. */
  const toPrune = new Set<string>();
  const retryNote = anchoring ? `It is tried again in ${opts.intervalSeconds} seconds. Run: aquaman doctor` : 'It is tried again when the next chain begins. Run: aquaman doctor';

  // A locked vault is a state the person ends with `aquaman unlock`, not a
  // fault and not a sign of tampering: it is said once, in plain words.
  let lockedNoted = false;
  const noteLocked = (): void => {
    if (lockedNoted) return;
    lockedNoted = true;
    report(
      'Audit anchor: the vault is locked, so the audit log is not compared with its anchor and no anchor is written yet. ' +
      'Requests are still logged. Both happen after: aquaman unlock',
    );
  };

  /** The anchor the store holds now. `false` when it could not be read or is not an anchor; both are reported. */
  const readStored = async (): Promise<AuditAnchor | null | false> => {
    try {
      const found = await readAuditAnchor(store);
      lockedNoted = false;
      return found;
    } catch (err) {
      if (isVaultLocked(err)) {
        noteLocked();
      } else if (err instanceof AuditAnchorFormatError) {
        paused = true;
        loaded = true;
        report(`AUDIT FAILURE: ${reason(err)}, so the audit log cannot be checked against it. No new anchor is written. Run: aquaman audit verify`);
      } else {
        report(`AUDIT FAILURE: could not read the audit anchor from the credential store: ${reason(err)}. Requests are still served and logged. ${retryNote}`);
      }
      return false;
    }
  };

  /** Read the stored anchor once and compare the log with it. False when the store could not be read. */
  const load = async (): Promise<boolean> => {
    const found = await readStored();
    if (found === false) return paused;
    loaded = true;
    if (found) {
      const comparison = await compareLogWithAnchor(logger, found);
      if (comparison.state !== 'matches') {
        paused = true;
        const lead = comparison.state === 'truncated' || comparison.state === 'missing'
          ? 'the audit log is behind its anchor'
          : 'the audit log does not match its anchor';
        report(
          `AUDIT FAILURE: ${lead}: ${comparison.message}. Requests are still served and logged. ` +
          `The anchor is left as it is, no new one is written and no old chains are deleted until then. Run: aquaman audit verify. ${FIX_ACCEPT}`,
        );
        return true;
      }
    }
    if (logger.getPosition().chain !== null) markStale();
    return true;
  };

  /** What the record should hold, starting from what it holds: this logger's line, without what its chains sealed or what is pruned. */
  const next = (stored: AuditAnchor | null): { chains: Record<string, ChainHead>; from?: string } => {
    const chains: Record<string, ChainHead> = { ...(stored?.chains ?? {}) };
    const position = logger.getPosition();
    // The file may have been pruned by another process; a chain that is gone is not anchored again.
    if (anchoring && position.chain !== null && logger.headOf(position.chain) !== null && !((chains[position.chain]?.seq ?? 0) >= position.lastSeq)) {
      chains[position.chain] = { seq: position.lastSeq, hash: position.lastHash };
    }
    if (anchoring) {
      for (const [sealed, seq] of logger.sealedByOwn()) {
        if (chains[sealed] !== undefined && chains[sealed].seq <= seq) delete chains[sealed];
      }
    }
    let from = beginsAt(logger, toPrune, stored);
    // Never earlier than this process already wrote: a record another process put back from an older reading does not undo it.
    if (wroteFrom !== undefined && (from === undefined || chainOlder(from, wroteFrom))) from = wroteFrom;
    wroteFrom = from;
    for (const id of Object.keys(chains)) {
      if (toPrune.has(id) || (from !== undefined && chainOlder(id, from))) delete chains[id];
    }
    return { chains, ...(from === undefined ? {} : { from }) };
  };

  // Chains are deleted only when the record was found to begin after them at
  // the start of a write, never on the strength of the write just made:
  // another process that read the record before that write may still put its
  // older `from` back, and by the next write it has.
  let wroteFrom: string | undefined;
  const prune = (from: string | undefined): void => {
    const gone = [...toPrune].filter((id) => from !== undefined && chainOlder(id, from));
    for (const id of gone) toPrune.delete(id);
    if (gone.length === 0) return;
    try {
      logger.removeChains(gone);
    } catch (err) {
      report(`AUDIT FAILURE: old audit chains could not be removed: ${reason(err)}. They are removed when the next chain begins.`);
    }
  };

  const write = async (): Promise<void> => {
    if (!stale) return;
    if (!loaded && !(await load())) return;
    stale = false;
    if (paused) return;
    // Another process may have written meanwhile, so the write starts from
    // what the store holds now, and afterwards looks that its own line stayed.
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await readStored();
      if (stored === false) {
        stale = !paused;
        return;
      }
      // With anchoring off an anchor is only kept true about where the log begins; none is made.
      if (!anchoring && stored === null) {
        prune(beginsAt(logger, toPrune, null));
        return;
      }
      // What the record said before this write may be acted on; what this write says, at the next one.
      if (attempt === 0) prune(stored?.from);
      const wanted = next(stored);
      if (stored !== null && sameAnchor(wanted, stored)) {
        if (toPrune.size > 0) stale = true;
        return;
      }
      try {
        // The anchor must not say more of this chain than the disk holds after a power cut.
        logger.flushChain();
        await writeAuditAnchor(store, wanted);
      } catch (err) {
        stale = true;
        if (isVaultLocked(err)) {
          noteLocked();
          return;
        }
        report(
          `AUDIT FAILURE: could not write the audit anchor to the credential store: ${reason(err)}. ` +
          `Requests are still served and logged; entries since the last anchor are not anchored yet. ${retryNote}`,
        );
        return;
      }
    }
    stale = true;
  };

  /** One write at a time, in order; the returned promise never rejects. */
  const enqueue = (): Promise<void> => {
    chain = chain.then(write).catch((err) => {
      report(`AUDIT FAILURE: the audit anchor could not be updated: ${reason(err)}. ${retryNote}`);
    });
    return chain;
  };

  const arm = (): void => {
    if (timer || stopped || !anchoring) return;
    timer = setTimeout(() => {
      timer = null;
      void enqueue().then(() => { if (stale) arm(); });
    }, intervalMs);
    timer.unref();
  };

  function markStale(): void {
    stale = true;
    arm();
  }

  const flush = async (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    await enqueue();
    if (stale) arm();
  };

  if (anchoring) logger.onEntryWritten(markStale);
  // Chains are deleted only after the anchor says the log begins after them,
  // so that write is not left to the next interval.
  logger.gatePruning((chains) => {
    for (const id of chains) toPrune.add(id);
    stale = true;
    void flush();
  });
  const failed = (err: unknown) => {
    report(`AUDIT FAILURE: the audit log could not be compared with its anchor: ${reason(err)}. ${retryNote}`);
  };
  const ready = anchoring ? (chain = chain.then(async () => { await load(); }).catch(failed)) : Promise.resolve();
  if (!anchoring) loaded = true;

  return {
    ready,
    flush,
    async recheck() {
      chain = chain.then(async () => { if (!loaded) await load(); }).catch(failed);
      await chain;
      await flush();
    },
    async stop() {
      stopped = true;
      logger.onEntryWritten(null);
      const limit = opts.stopTimeoutMs ?? DEFAULT_ANCHOR_STOP_TIMEOUT_MS;
      let deadline: NodeJS.Timeout | undefined;
      const late = await Promise.race([
        flush().then(() => false),
        new Promise<boolean>((resolve) => { deadline = setTimeout(() => resolve(true), limit); }),
      ]);
      clearTimeout(deadline);
      logger.gatePruning(null);
      if (late) {
        report(
          `AUDIT FAILURE: the last audit anchor was not written: the credential store did not answer within ${limit} ms while stopping. ` +
          'Entries since the last anchor are not anchored until a process seals or anchors them. Run: aquaman audit verify',
        );
      }
    },
    isPaused: () => paused,
  };
}

/** The anchor writer for a serving process, with the interval its config asks for. */
export function startAuditAnchor(
  config: { audit: { enabled: boolean; anchorIntervalSeconds?: unknown } },
  logger: AuditLogger,
  store: CredentialStore,
): AuditAnchorWriter {
  return createAuditAnchorWriter({
    logger,
    store,
    intervalSeconds: config.audit.enabled ? resolveAnchorInterval(config) : 0,
  });
}

export interface AuditVerification {
  /** Every chain is valid and nothing about the anchor contradicts the log. */
  valid: boolean;
  chain: ChainVerification;
  anchor: {
    status: AnchorComparison['state'] | 'not_anchored' | 'off' | 'not_checked' | 'unreadable' | 'malformed';
    at?: string;
    /** How many chains the anchor holds the last entry of. */
    chains?: number;
    /** The oldest chain that is supposed to be on disk, when chains were pruned. */
    from?: string;
    /** Entries nothing vouches for yet, when the anchor matches. */
    unanchored?: number;
    message: string;
  };
  /** What to run, when something failed. */
  fix?: string;
}

/**
 * Verify the chains, then the log against its anchor.
 *
 * A credential store that cannot be read fails the check: without the anchor
 * a truncated, deleted or rebuilt log cannot be told from an intact one, and
 * saying "verified" then would be wrong. `chainOnly` skips the anchor and says so.
 *
 * A proxy may be writing while this runs. The log is read first and the
 * anchor after it, so the anchor is never older than the log it is compared
 * with; a difference found is read a second time before it is reported.
 */
export async function verifyAuditLog(opts: {
  logger: AuditLogger;
  /** Opens the credential store; may throw (locked, password missing, CLI not signed in). */
  openStore: () => Promise<CredentialStore>;
  /** Whether a serving process would write anchors under the current config. */
  anchoring: boolean;
  chainOnly?: boolean;
}): Promise<AuditVerification> {
  if (opts.chainOnly) {
    const chain = await opts.logger.verifyChain();
    return {
      valid: chain.valid,
      chain,
      anchor: { status: 'not_checked', message: 'the anchor was not checked (--chain-only), so a truncated, emptied, deleted or rebuilt log is not detected by this run' },
    };
  }

  let store: CredentialStore | undefined;
  for (let attempt = 1; ; attempt++) {
    const chain = await opts.logger.verifyChain();
    let anchor: AuditAnchor | null;
    try {
      store ??= await opts.openStore();
      anchor = await readAuditAnchor(store);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof AuditAnchorFormatError) {
        return {
          valid: false,
          chain,
          anchor: { status: 'malformed', message },
          fix: 'Something other than aquaman changed that value. To replace it with an anchor for the log as it is, stop the proxy and run: aquaman audit accept',
        };
      }
      return {
        valid: false,
        chain,
        anchor: { status: 'unreadable', message: `the credential store could not be read, so the anchor was not checked: ${message}` },
        fix: 'Unlock or sign in to the credential backend and run this again (aquaman doctor says what is wrong). To check the chain alone: aquaman audit verify --chain-only',
      };
    }

    if (!anchor) {
      return {
        valid: chain.valid,
        chain,
        anchor: opts.anchoring
          ? { status: 'not_anchored', message: 'not anchored yet: the credential store holds no anchor for this log. The process that writes the log stores one after it starts' }
          : { status: 'off', message: 'anchoring is off (audit.anchorIntervalSeconds: 0 or audit.enabled: false) and the credential store holds no anchor, so only the chain was checked' },
      };
    }

    const comparison = await compareLogWithAnchor(opts.logger, anchor, chain);
    const matches = comparison.state === 'matches';
    if (!matches && attempt === 1) continue;
    return {
      valid: chain.valid && matches,
      chain,
      anchor: {
        status: comparison.state,
        at: anchor.at,
        chains: Object.keys(anchor.chains).length,
        ...(anchor.from === undefined ? {} : { from: anchor.from }),
        ...(matches ? { unanchored: comparison.unanchored } : {}),
        message: matches
          ? `${comparison.message} (written ${anchor.at}); ${comparison.unanchored} ${comparison.unanchored === 1 ? 'entry' : 'entries'} since, not yet anchored`
          : comparison.message,
      },
      ...(matches ? {} : { fix: FIX_ACCEPT }),
    };
  }
}

export type AcceptResult =
  | { accepted: true; hadAnchor: boolean; chain: string }
  | { accepted: false; reason: string; fix: string };

/**
 * Set the anchor to the log as it is, and record that in the log. The entry
 * that records it begins a chain, which seals every chain on disk, so the
 * new anchor holds that one chain and says the log begins where it now does.
 * Refuses a log whose chains are broken.
 *
 * The caller decides whether a person asked for this; nothing here prompts.
 */
export async function acceptAuditLog(opts: { logger: AuditLogger; store: CredentialStore; shown?: ChainVerification }): Promise<AcceptResult> {
  const { logger, store, shown } = opts;
  const chain = await logger.verifyChain();
  if (!chain.valid) {
    return {
      accepted: false,
      reason: `the chain itself is broken (${chain.errors[0]}), and accepting an anchor does not repair it`,
      fix: 'Move the audit directory aside (for example: mv ~/.aquaman/audit ~/.aquaman/audit.broken) so a new log starts, then run: aquaman audit accept',
    };
  }

  // The yes was given for the log the person was shown. One that has changed
  // since (entries or chains removed while the question was open) is asked about again.
  if (shown) {
    const heads = (read: ChainVerification) => read.chains.map((c) => `${c.id}:${c.lastSeq}:${c.lastHash}`).join('\n');
    if (heads(shown) !== heads(chain)) {
      return {
        accepted: false,
        reason: 'the log changed while the question was open',
        fix: 'Run: aquaman audit accept',
      };
    }
  }

  // A malformed value is what accept replaces, so it is not a reason to stop.
  let previous: AuditAnchor | null = null;
  try {
    previous = await readAuditAnchor(store);
  } catch (err) {
    if (!(err instanceof AuditAnchorFormatError)) throw err;
  }

  const entry = await logger.logCredentialAccess('system', 'system', {
    service: RESERVED_SERVICE,
    operation: 'rotate',
    success: true,
    note: `audit anchor reset by a person: it ${previous ? `held ${Object.keys(previous.chains).length} chain(s), written ${previous.at}` : 'held nothing that could be read'}; the log holds ${chain.entries} entries in ${chain.chains.length} chain(s)`,
  }, { durable: true });
  const position = logger.getPosition();
  if (!entry || position.chain === null) {
    return {
      accepted: false,
      reason: 'the reset could not be recorded in the audit log',
      fix: 'Check that the audit directory is writable. Run: aquaman doctor',
    };
  }
  const first = logger.listChains()[0]?.id;
  await writeAuditAnchor(store, {
    chains: { [position.chain]: { seq: position.lastSeq, hash: position.lastHash } },
    ...(first === undefined || first === LEGACY_CHAIN ? {} : { from: first }),
  });
  return { accepted: true, hadAnchor: previous !== null, chain: position.chain };
}
