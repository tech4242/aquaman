/**
 * A process that writes or reads one audit log for a while, started by
 * test/e2e/audit-log-processes.test.ts:
 *
 *   node --import tsx audit-log-child.ts writer|reader|flood <logDir> <goFile> <milliseconds>
 *
 * It prints `ready`, waits until `goFile` exists so that every process starts
 * at the same moment however long each took to load, then works for the given
 * time. A writer appends entries as fast as it can; its file is full at
 * 20 kB, so it goes through many chains. A reader does what `aquaman audit
 * verify` does to the log, over and over. A flood is a proxy with fifty
 * requests in flight at all times: each writes an entry, lets the event loop
 * turn and writes the next.
 *
 * A writer prints `ack <id>` for every entry once the write has returned,
 * straight to the descriptor, so that what it acknowledged is known also when
 * it is killed. Each role prints one line of JSON when the time is up.
 */

import * as fs from 'node:fs';
import { AuditLogger } from '../../packages/proxy/src/core/audit/logger.js';

const [role, logDir, goFile, duration] = process.argv.slice(2);
const access = { service: 'github', operation: 'use' as const, success: true };
// The pipe to the test can be full (EAGAIN on Linux, where it does not
// block): the line is written again until all of it went, so an entry that
// is on disk is never left without its `ack` by the pipe alone.
const say = (line: string) => {
  const bytes = Buffer.from(line + '\n');
  let sent = 0;
  while (sent < bytes.length) {
    try {
      sent += fs.writeSync(1, bytes, sent);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
    }
  }
};

say('ready');
while (!fs.existsSync(goFile)) await new Promise((resolve) => setTimeout(resolve, 5));
const until = Date.now() + Number(duration);

if (role === 'writer') {
  // Every chain is kept, so all of them can be checked afterwards.
  const logger = new AuditLogger({ logDir, maxLogSizeBytes: 20_000, maxArchives: 0 });
  await logger.initialize();
  let wrote = 0;
  let failed = 0;
  while (Date.now() < until) {
    try {
      const entry = await logger.logCredentialAccess(`pid-${process.pid}`, 'agent', access);
      say(`ack ${entry!.id}`);
      wrote++;
    } catch {
      failed++;
    }
    // Let a signal in now and then; a real proxy is not in one loop either.
    if (wrote % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  say(JSON.stringify({ role, session: `pid-${process.pid}`, wrote, failed, chains: logger.ownChains() }));
} else if (role === 'flood') {
  // Every chain is kept: a fast disk takes more in three seconds than the default limit holds.
  const logger = new AuditLogger({ logDir, maxArchives: 0 });
  await logger.initialize();
  let wrote = 0;
  let failed = 0;
  const request = async () => {
    while (Date.now() < until) {
      try {
        await logger.logCredentialAccess(`pid-${process.pid}`, 'agent', access);
        wrote++;
      } catch {
        failed++;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await Promise.all(Array.from({ length: 50 }, request));
  say(JSON.stringify({ role, session: `pid-${process.pid}`, wrote, failed, chains: logger.ownChains() }));
} else {
  let reads = 0;
  const invalid: string[] = [];
  while (Date.now() < until) {
    const logger = new AuditLogger({ logDir, readOnly: true });
    await logger.initialize();
    const result = await logger.verifyChain();
    await logger.tail(5);
    reads++;
    if (!result.valid) invalid.push(result.errors[0]);
    await new Promise((resolve) => setImmediate(resolve));
  }
  say(JSON.stringify({ role, reads, invalid }));
}
