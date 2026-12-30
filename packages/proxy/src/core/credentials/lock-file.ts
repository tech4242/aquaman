/**
 * One process at a time: a lock file beside a record that several processes
 * change by reading it, altering what was read and writing it back.
 */

import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';

const WAIT_MS = 150_000;
const LOOK_MS = 25;
/** Longer than any change takes, for a lock whose process number belongs to another program by now. */
const STALE_MS = 10 * 60_000;

/** Whether the process that made the lock is gone; null when the lock itself is. */
function abandoned(file: string): boolean | null {
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    const pid = Number(fs.readFileSync(file, 'utf-8').split(' ')[0]);
    if (age > STALE_MS) return true;
    // One that is being written has no number yet.
    if (!Number.isInteger(pid) || pid < 1) return age > 5000;
    try { process.kill(pid, 0); return false; } catch (err) { return (err as NodeJS.ErrnoException).code === 'ESRCH'; }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

const read = (file: string): string | null => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };

export async function withLockFile<T>(file: string, busy: () => Error, work: () => Promise<T>): Promise<T> {
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`;
  const end = Date.now() + WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const seen = read(file);
    if (abandoned(file)) {
      // Moved aside first: of two processes that saw it abandoned, one gets it, and a new lock taken by mistake goes back.
      const aside = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.renameSync(file, aside);
        if (read(aside) !== seen) { try { fs.linkSync(aside, file); } catch { /* taken again */ } }
        fs.unlinkSync(aside);
      } catch { /* the other one was first */ }
      continue;
    }
    if (Date.now() > end) throw busy();
    await new Promise((r) => setTimeout(r, LOOK_MS));
  }
  try {
    return await work();
  } finally {
    if (read(file) === mine) try { fs.unlinkSync(file); } catch { /* gone already */ }
  }
}
