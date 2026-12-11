/**
 * The dialog limits, kept across a restart of the daemon.
 *
 * The limits (one dialog at a time, a number per window, no second question
 * about something a person just declined) count what a person was shown. Kept
 * in memory only, stopping and starting the daemon would set them back to
 * nothing. The times of recent dialogs and of recent declines are therefore
 * written to one small file in the config directory and read at start.
 *
 * The file holds times and names, never a value. A time in the future is not
 * believed (it would keep the limit in force for as long as it says), and a
 * file that is not a plain file, is too large or does not parse counts as
 * empty. Software running as the user can delete the file, as it can show a
 * dialog of its own; the file is about restarts, not about that.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DialogLimitsState {
  /** When dialogs were shown, in milliseconds. */
  times: number[];
  /** When something was declined, by its cooldown key. */
  declined: Record<string, number>;
}

export interface DialogLimitsStore {
  /** What is on disk and still counts at `now`: nothing older than `keepMs`, nothing from the future. */
  load(now: number, keepMs: number): DialogLimitsState;
  save(state: DialogLimitsState): void;
}

const MAX_BYTES = 64 * 1024;
const MAX_TIMES = 64;
const MAX_DECLINED = 256;
const MAX_KEY = 200;

function readPlain(filePath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const buf = Buffer.alloc(stat.size);
    const n = fs.readSync(fd, buf, 0, stat.size, 0);
    return buf.subarray(0, n).toString('utf-8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The state a text holds, with everything that does not count at `now` left out. */
export function parseDialogLimits(text: string | null, now: number, keepMs: number): DialogLimitsState {
  const empty: DialogLimitsState = { times: [], declined: {} };
  if (text === null) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return empty;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return empty;
  const record = parsed as Record<string, unknown>;
  if (record['v'] !== 1) return empty;
  const counts = (t: unknown): t is number => typeof t === 'number' && Number.isFinite(t) && t <= now && now - t < keepMs;
  const times = Array.isArray(record['times']) ? record['times'].filter(counts).slice(-MAX_TIMES) : [];
  const declined: Record<string, number> = {};
  const raw = record['declined'];
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [key, at] of Object.entries(raw).slice(0, MAX_DECLINED)) {
      if (key.length <= MAX_KEY && counts(at)) declined[key] = at;
    }
  }
  return { times, declined };
}

export function dialogLimitsFile(filePath: string): DialogLimitsStore {
  return {
    load(now, keepMs) {
      return parseDialogLimits(readPlain(filePath), now, keepMs);
    },
    save(state) {
      const body = JSON.stringify({
        v: 1,
        times: state.times.slice(-MAX_TIMES),
        declined: Object.fromEntries(Object.entries(state.declined).filter(([key]) => key.length <= MAX_KEY).slice(-MAX_DECLINED)),
      });
      const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.tmp`);
      try {
        // A leftover temp file, or a link put at its name, is not written through.
        try { fs.unlinkSync(tmp); } catch { /* none */ }
        const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try { fs.writeSync(fd, body); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, filePath);
      } catch {
        // The limits still hold in memory for this run; a dialog is not refused because a counter could not be saved.
        try { fs.unlinkSync(tmp); } catch { /* none */ }
      }
    },
  };
}
