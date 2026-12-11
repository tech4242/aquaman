/**
 * Chain ids are how chains are ordered. A writer whose file was removed
 * begins a new chain, and that chain has to sort after the one it replaces
 * also when both begin in the same millisecond and the first is no longer
 * on disk to be compared with.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogger } from '../../../packages/proxy/src/core/audit/logger.js';
import { chainFilesOf } from '../../helpers/audit-log.js';

describe('a new chain sorts after the writer\'s own last chain', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('forty chains begun in one millisecond, each after the file of the one before was removed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-chain-order-'));
    dirs.push(dir);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 11, 10, 0, 0, 0));
    const logger = new AuditLogger({ logDir: dir, maxArchives: 0 });
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      await logger.logCredentialAccess('s', 'a', { service: 'github', operation: 'use', success: true });
      ids.push(logger.getPosition().chain!);
      for (const file of chainFilesOf(dir)) fs.rmSync(file);
    }
    logger.close();
    expect(new Set(ids).size).toBe(40);
    expect([...ids].sort()).toEqual(ids);
  });
});
