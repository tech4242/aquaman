/**
 * Compliance test — NIST SP 800-53 SC-28 (Protection of Information at Rest).
 *
 * Proves: aquaman creates each audit chain file with mode 0o600 (owner
 * read/write only — no group, no other) and the directories it makes for
 * them with 0o700.
 *
 * Skipped on Windows: chmod semantics differ.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogger } from 'aquaman-core';
import { chainFilesOf } from '../../helpers/audit-log.js';

const skip = process.platform === 'win32';

describe.skipIf(skip)('NIST SC-28 — Protection of Information at Rest', () => {
  let logDir: string;
  let logger: AuditLogger;

  beforeEach(async () => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-sc28-'));
    logger = new AuditLogger({ logDir });
    await logger.initialize();
  });

  afterEach(() => {
    try {
      fs.rmSync(logDir, { recursive: true, force: true });
    } catch { /* best effort */ }
  });

  const write = (l: AuditLogger = logger) => l.logCredentialAccess('s1', 'a1', {
    service: 'anthropic',
    operation: 'use',
    success: true,
  });

  it('a chain\'s file is mode 0o600 from its first entry, whatever the umask', async () => {
    const umask = process.platform === 'win32' ? 0 : (() => { try { return process.umask(0); } catch { return null; } })();
    try {
      await write();
    } finally {
      if (umask !== null) process.umask(umask);
    }
    const files = chainFilesOf(logDir);
    expect(files).toHaveLength(1);
    // Owner has read+write, group/other have no permissions
    expect(fs.statSync(files[0]).mode & 0o777).toBe(0o600);
  });

  it('every chain a logger begins is mode 0o600, not only its first', async () => {
    const small = new AuditLogger({ logDir, maxLogSizeBytes: 1, maxArchives: 0 });
    for (let i = 0; i < 3; i++) await write(small);
    const files = chainFilesOf(logDir);
    expect(files).toHaveLength(3);
    for (const file of files) expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  it('the directory the chains are in is made mode 0o700, and so is an audit directory the logger has to make', async () => {
    const nested = path.join(logDir, 'not', 'there', 'yet');
    const deep = new AuditLogger({ logDir: nested });
    await write(deep);
    await write();
    for (const d of [path.join(logDir, 'chains'), path.join(nested, 'chains'), nested]) {
      expect(fs.statSync(d).mode & 0o077).toBe(0);
    }
  });

  it('nothing is created before the first entry', async () => {
    expect(fs.readdirSync(logDir)).toEqual([]);
  });
});
