/**
 * A request as an audit entry: who asked, the method and path without the
 * query, the status, the two entries of a forwarded request, which entries
 * are flushed before the proxy acts on them, and how `audit tail` prints them.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogger } from 'aquaman-core';
import type { RequestInfo } from 'aquaman-proxy';
import { auditTextOf } from '../helpers/audit-log.js';
import { recordInAuditLog, formatAccess, unansweredIntents, OUTCOME_GRACE_MS } from '../../packages/proxy/src/audit-record.js';

const info = (over: Partial<RequestInfo> = {}): RequestInfo => ({
  id: 'req-1', service: 'stripe', method: 'POST', path: '/stripe/v1/refunds', timestamp: new Date(), authenticated: true, ...over,
});

describe('a request as an audit entry', () => {
  let dir: string;
  let logger: AuditLogger;
  let flushed: number;
  let flushFails: boolean;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-audit-record-'));
    flushed = 0;
    flushFails = false;
    logger = new AuditLogger({
      logDir: dir,
      enabled: true,
      flush: (fd) => {
        if (flushFails) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
        flushed += 1;
        fs.fsyncSync(fd);
      },
    });
    await logger.initialize();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('records who asked, the method, the path and the status', async () => {
    const entry = await recordInAuditLog(logger, info({ caller: 'route', statusCode: 200 }));
    expect(entry!.data).toEqual({
      service: 'stripe', operation: 'use', success: true, error: undefined,
      caller: 'route', method: 'POST', path: '/stripe/v1/refunds', status: 200,
    });
  });

  it.each([
    ['/stripe/v1/charges?api_key=sk_in_the_query', '/stripe/v1/charges'],
    ['/stripe/v1/charges?', '/stripe/v1/charges'],
    ['/stripe/v1/a?b?c', '/stripe/v1/a'],
    ['/stripe/v1/charges', '/stripe/v1/charges'],
  ])('leaves the query out of the path: %s', async (sent, recorded) => {
    const entry = await recordInAuditLog(logger, info({ path: sent }));
    expect((entry!.data as { path: string }).path).toBe(recorded);
    const text = auditTextOf(dir);
    expect(text).toContain(`"path":${JSON.stringify(recorded)}`);
    expect(text).not.toContain('sk_in_the_query');
  });

  it('bounds the path it records', async () => {
    const entry = await recordInAuditLog(logger, info({ path: '/stripe/' + 'a'.repeat(5000) }));
    expect((entry!.data as { path: string }).path).toHaveLength(512);
  });

  it('a path that was cut says so, with the length and digest of the whole, and a path that fits does not', async () => {
    const whole = '/stripe/v1/customers;pad=' + 'a'.repeat(520) + '/admin/delete';
    const cut = (await recordInAuditLog(logger, info({ path: `${whole}?q=1` })))!.data as { path: string; pathCut?: { length: number; sha256: string } };
    expect(cut.path).toBe(whole.slice(0, 512));
    expect(cut.pathCut).toEqual({ length: whole.length, sha256: createHash('sha256').update(whole).digest('hex') });
    expect((await recordInAuditLog(logger, info({ path: '/stripe/' + 'a'.repeat(504) })))!.data).not.toHaveProperty('pathCut');
  });

  it.each(['BROKER', 'BROKER_ROUTE', 'BROKER_REQUEST', 'SERVICE_CONSENT', 'VAULT_UNLOCK', 'VAULT_LOCK'])('%s is an operation of the proxy, not an HTTP method', async (method) => {
    const entry = await recordInAuditLog(logger, info({ method, path: '/broker/resolve', caller: 'operator' }));
    expect(entry!.data).not.toHaveProperty('method');
    expect((entry!.data as { operation: string }).operation).toBe(method === 'BROKER' ? 'read' : method === 'BROKER_ROUTE' ? 'use' : 'rotate');
  });

  it('ties the two entries of a forwarded request together by its id', async () => {
    const intent = await recordInAuditLog(logger, info({ phase: 'intent' }));
    const outcome = await recordInAuditLog(logger, info({ phase: 'outcome', statusCode: 502, error: 'socket hang up' }));
    expect(intent!.data).toMatchObject({ phase: 'intent', request: 'req-1' });
    expect(intent!.data).not.toHaveProperty('status');
    expect(outcome!.data).toMatchObject({ phase: 'outcome', request: 'req-1', status: 502, success: false });
    expect((await logger.verifyChain()).valid).toBe(true);
  });

  it('an entry with no phase carries no request id', async () => {
    const entry = await recordInAuditLog(logger, info({ statusCode: 403, error: 'Policy denied' }));
    expect(entry!.data).not.toHaveProperty('phase');
    expect(entry!.data).not.toHaveProperty('request');
  });

  describe('what is flushed to the disk before the proxy goes on', () => {
    const flushes = async (i: RequestInfo): Promise<number> => {
      const before = flushed;
      await recordInAuditLog(logger, i);
      return flushed - before;
    };

    it('the entry written before a request is sent', async () => {
      await recordInAuditLog(logger, info({ statusCode: 200 }));
      expect(await flushes(info({ phase: 'intent' }))).toBe(1);
    });

    it('the entry written before a value is handed out', async () => {
      await recordInAuditLog(logger, info({ statusCode: 200 }));
      expect(await flushes(info({ method: 'BROKER', path: '/broker/resolve', statusCode: 200 }))).toBe(1);
    });

    it('the directory as well when the entry is the first of a new file, which would otherwise exist only in the directory\'s cache', async () => {
      const directories: string[] = [];
      const fsyncSync = nodeFs.fsyncSync;
      vi.spyOn(nodeFs, 'fsyncSync').mockImplementation(((fd: number) => {
        if (fs.fstatSync(fd).isDirectory()) directories.push('chains');
        return fsyncSync(fd);
      }) as typeof fs.fsyncSync);
      syncBuiltinESMExports();
      // The first entry of this logger begins its chain file.
      expect(await flushes(info({ phase: 'intent' }))).toBe(1);
      expect(directories).toEqual(['chains']);
      // The next durable entry is in a file the directory already holds.
      expect(await flushes(info({ phase: 'intent' }))).toBe(1);
      expect(directories).toEqual(['chains']);
      // A new chain is a new file.
      logger.endChain();
      expect(await flushes(info({ method: 'BROKER', path: '/broker/resolve', statusCode: 200 }))).toBe(1);
      expect(directories).toEqual(['chains', 'chains']);
    });

    it('an entry nothing waits on does not flush the directory either, though it is the first of a new file', async () => {
      const fsync = vi.spyOn(nodeFs, 'fsyncSync');
      syncBuiltinESMExports();
      expect(await flushes(info({ phase: 'outcome', statusCode: 200 }))).toBe(0);
      expect(fsync).not.toHaveBeenCalled();
    });

    it('not an outcome or a refusal, which nothing waits on', async () => {
      expect(await flushes(info({ phase: 'outcome', statusCode: 200 }))).toBe(0);
      expect(await flushes(info({ statusCode: 403, error: 'Policy denied' }))).toBe(0);
    });

    it('a refused read is not flushed: nothing is handed out on it', async () => {
      expect(await flushes(info({ method: 'BROKER', path: '/broker/resolve', statusCode: 404, error: 'broker_ref_not_declared: x/y' }))).toBe(0);
    });

    it('an error text does not set the size of an entry', async () => {
      const entry = await recordInAuditLog(logger, info({ statusCode: 403, error: 'Policy denied: ' + 'a'.repeat(20000) }));
      expect((entry!.data as { error: string }).error).toHaveLength(1024);
    });

    it('a flush that fails fails the write, so the request is not sent', async () => {
      flushFails = true;
      await expect(recordInAuditLog(logger, info({ phase: 'intent' }))).rejects.toThrow(/EIO/);
      await expect(recordInAuditLog(logger, info({ method: 'BROKER', path: '/broker/resolve', statusCode: 200 }))).rejects.toThrow(/EIO/);
      // What nothing waits on is still written.
      expect((await recordInAuditLog(logger, info({ phase: 'outcome', statusCode: 200 })))!.seq).toBe(3);
    });
  });
});

describe('audit tail', () => {
  it.each([
    [{ service: 'stripe', operation: 'use', success: true, caller: 'route', method: 'POST', path: '/stripe/v1/refunds', phase: 'intent', request: 'r' }, 'route stripe use POST /stripe/v1/refunds SENT'],
    [{ service: 'stripe', operation: 'use', success: true, caller: 'route', method: 'POST', path: '/stripe/v1/refunds', phase: 'outcome', request: 'r', status: 200 }, 'route stripe use POST /stripe/v1/refunds OK 200'],
    [{ service: 'stripe', operation: 'use', success: false, error: 'Policy denied: DELETE /v1/customers/cus_1', caller: 'agent:nightly', method: 'DELETE', path: '/stripe/v1/customers/cus_1', status: 403 }, 'agent:nightly stripe use DELETE /stripe/v1/customers/cus_1 FAIL 403: Policy denied: DELETE /v1/customers/cus_1'],
    [{ service: 'github', operation: 'read', success: true, caller: 'operator', path: '/broker/resolve', status: 200 }, 'operator github read OK 200'],
    [{ service: 'stripe', operation: 'use', success: true, caller: 'route', method: 'POST', path: '/stripe/v1/customers', also: { methods: ['DELETE'], paths: ['/v1/admin'] }, phase: 'intent', request: 'r' }, 'route stripe use POST /stripe/v1/customers [override: DELETE /v1/admin] SENT'],
    [{ service: 'stripe', operation: 'use', success: true, caller: 'route', method: 'POST', path: '/stripe/v1/customers', also: { unread: true }, phase: 'outcome', request: 'r', status: 200 }, 'route stripe use POST /stripe/v1/customers [override: not all recorded] OK 200'],
    // An entry written before entries named a caller reads as it always did.
    [{ service: 'github', operation: 'read', success: true }, 'github read OK'],
    [{ service: 'stripe', operation: 'read', success: false, error: 'broker_ref_not_declared: stripe/secret_key' }, 'stripe read FAIL: broker_ref_not_declared: stripe/secret_key'],
  ] as const)('prints %o', (data, line) => {
    expect(formatAccess(data as never)).toBe(line);
  });

  const at = (id: string, ago: number, phase: 'intent' | 'outcome' | undefined, request: string) => ({
    id, timestamp: new Date(1_000_000_000_000 - ago), type: 'credential_access',
    data: { service: 'stripe', operation: 'use', success: true, phase, request },
  });
  const NOW = 1_000_000_000_000;

  it('marks a request that was sent and has no outcome, once it is too old to be under way', () => {
    const entries = [
      at('a', OUTCOME_GRACE_MS + 1000, 'intent', 'r1'),
      at('b', OUTCOME_GRACE_MS + 900, 'outcome', 'r1'),
      at('c', OUTCOME_GRACE_MS + 800, 'intent', 'r2'),
      at('d', 1000, 'intent', 'r3'),
    ];
    expect([...unansweredIntents(entries, NOW)]).toEqual(['c']);
    expect(formatAccess(entries[2].data as never, true)).toBe('stripe use SENT, outcome not recorded');
  });
});
