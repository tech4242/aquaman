/**
 * The entry that says what goes with a chain is written before the chain is
 * deleted, so the file can outlive it: the deletion failed, or the process
 * stopped in between, and the chain's writer may have gone on writing. The
 * entry says how far it counted each chain; whoever deletes the chain later
 * counts from there, never from the beginning again and never nothing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import nodeFs, * as fs from 'node:fs';
import * as os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { AuditLogger } from '../../packages/proxy/src/core/audit/logger.js';
import type { CredentialAccess } from '../../packages/proxy/src/core/types.js';
import { chainFilesOf, entriesOfFile } from '../helpers/audit-log.js';

describe('audit log: a chain whose file outlived the entry that says it was deleted', () => {
  let dir: string; let opened: AuditLogger[];
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-pruned-retry-')); opened = []; });
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); for (const l of opened) l.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const open = (o: any = {}) => { const l = new AuditLogger({ logDir: dir, ...o }); opened.push(l); return l; };
  const keeping = (o: any = {}) => open({ maxArchives: 0, ...o });
  const use = (l: AuditLogger, caller: string, service: string) => l.logCredentialAccess('s', 'a', { service, operation: 'use', success: true, caller } as CredentialAccess);
  const records = () => chainFilesOf(dir).flatMap((f) => entriesOfFile(f)).filter((e) => e.data.pruned !== undefined);
  const ids = () => chainFilesOf(dir).map((f) => path.basename(f, '.jsonl'));
  const total = (caller: string, service: string) => {
    // what is still known on disk: live entries + the newest records' counts
    const live = chainFilesOf(dir).flatMap((f) => entriesOfFile(f)).filter((e) => !e.data.pruned && e.data.caller === caller && e.data.service === service).length;
    const rec = records().reduce((n, r) => n + (r.data.pruned.uses.find((u: any) => u.caller === caller && u.service === service)?.requests ?? 0), 0);
    return { live, rec };
  };
  const eperm = () => { vi.spyOn(nodeFs, 'unlinkSync').mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }); syncBuiltinESMExports(); };
  const unmock = () => { vi.restoreAllMocks(); syncBuiltinESMExports(); };
  const wait = () => new Promise((r) => setTimeout(r, 5));

  it('entries its writer adds after a deletion that could not remove it are counted when it goes', async () => {
    const p1 = keeping();
    for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    const [a] = ids();
    await wait();
    const l = keeping(); await use(l, 'operator', 'github');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    eperm();
    l.removeChains([a]);
    unmock();
    for (let i = 0; i < 3; i++) await use(p1, 'loopback', 'anthropic');   // p1 still writes chain a
    expect(entriesOfFile(path.join(dir, 'chains', `${a}.jsonl`)).length).toBe(8);
    l.removeChains([a]);
    expect(ids()).not.toContain(a);
    expect((await open({ readOnly: true }).verifyChain()).valid).toBe(true);
    expect(total('loopback', 'anthropic').rec).toBe(8);
  });

  it('the same after an entry that could not be flushed, and nothing is deleted until that entry has been', async () => {
    const p1 = keeping();
    for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    const [a] = ids();
    await wait();
    let failing = false; let flushes = 0;
    const l = keeping({ flush: (fd: number) => { flushes++; if (failing) throw new Error('EIO'); nodeFs.fsyncSync(fd); } });
    await use(l, 'operator', 'github');
    failing = true;
    expect(() => l.removeChains([a])).toThrow('EIO');
    failing = false;
    for (let i = 0; i < 3; i++) await use(p1, 'loopback', 'anthropic');
    const before = flushes;
    l.removeChains([a]);
    expect(ids()).not.toContain(a);
    expect(flushes - before).toBeGreaterThan(0);
    expect(total('loopback', 'anthropic').rec).toBe(8);
  });

  it('when the chain that held the entry is gone too, the chain is written down again before it goes', async () => {
    const p1 = keeping();
    for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    const [a] = ids(); p1.close();
    await wait();
    const l = keeping(); await use(l, 'operator', 'github');
    const x = l.getPosition().chain!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    eperm(); l.removeChains([a]); unmock();
    fs.rmSync(path.join(dir, 'chains', `${x}.jsonl`));
    await use(l, 'operator', 'github');   // goes on in a new chain
    l.removeChains([a]);
    expect(ids()).not.toContain(a);
    expect(records().length).toBeGreaterThan(0);
  });

  it('counts carried in a chain that another chain names are kept when both go', async () => {
    const p1 = keeping();
    for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    const [a] = ids(); p1.close();
    await wait();
    const p2 = keeping(); await use(p2, 'operator', 'github'); const b = p2.getPosition().chain!;
    await wait();
    const p3 = keeping(); await use(p3, 'operator', 'github'); const c = p3.getPosition().chain!;
    // p3 writes B down and stops before removing it
    vi.spyOn(console, 'error').mockImplementation(() => {});
    eperm(); p3.removeChains([b]); unmock(); p3.close();
    // p2, still running, deletes A: A's counts now live only in B
    p2.removeChains([a]);
    expect(ids()).toEqual([b, c]);
    p2.close();
    await wait();
    const p4 = keeping(); await use(p4, 'operator', 'github');
    p4.removeChains([b, c]);
    expect(ids()).toEqual([p4.getPosition().chain!]);
    expect((await open({ readOnly: true }).verifyChain()).valid).toBe(true);
    expect(total('loopback', 'anthropic').rec).toBe(5);
  });

  it('a chain that grew after another chain named it is counted to its end when both go', async () => {
    const p1 = keeping();
    for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    const [a] = ids();
    await wait();
    const p2 = keeping(); await use(p2, 'operator', 'github'); const b = p2.getPosition().chain!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    eperm(); p2.removeChains([a]); unmock(); p2.close();
    for (let i = 0; i < 3; i++) await use(p1, 'loopback', 'anthropic');
    await wait();
    const p4 = keeping(); await use(p4, 'operator', 'github');
    p4.removeChains([a, b]);
    expect(total('loopback', 'anthropic').rec).toBe(8);
  });
  const legacyLine = (i: number, seq?: number) => JSON.stringify({
    id: `e${i}`, ...(seq ? { seq } : {}), timestamp: new Date(2026, 0, 1, 0, 0, i).toISOString(), type: 'credential_access',
    sessionId: 's', agentId: 'a', data: { service: 'anthropic', operation: 'use', success: true, caller: 'loopback' }, previousHash: 'x', hash: 'y',
  }) + '\n';

  for (const [title, numbered] of [['entries written without a sequence number', false], ['numbered entries', true]] as const) {
    it(`the log of an earlier version, ${title}: every entry is counted when it goes`, async () => {
      fs.writeFileSync(path.join(dir, 'current.jsonl'), [1, 2, 3, 4].map((i) => legacyLine(i, numbered ? i : undefined)).join(''));
      const l = keeping(); await use(l, 'operator', 'github');
      l.removeChains(['legacy']);
      expect(fs.existsSync(path.join(dir, 'current.jsonl'))).toBe(false);
      expect(records()).toHaveLength(1);
      expect(records()[0].data.pruned).toMatchObject({ chains: ['legacy'], entries: 4, upTo: { legacy: 4 } });
      expect(total('loopback', 'anthropic').rec).toBe(4);
    });
  }

  it('a chain left out of one deletion between two that name it is still counted once', async () => {
    const p1 = keeping(); for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    await wait();
    const p2 = keeping(); for (let i = 0; i < 3; i++) await use(p2, 'loopback', 'openai');
    await wait();
    const [a, b] = ids();
    const l = keeping(); await use(l, 'operator', 'github');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    eperm();
    l.removeChains([a, b]);
    l.removeChains([a]);
    unmock();
    l.removeChains([a, b]);
    expect(ids()).toEqual([l.getPosition().chain!]);
    expect(records()).toHaveLength(1);
    expect(total('loopback', 'openai').rec).toBe(3);
    expect(total('loopback', 'anthropic').rec).toBe(5);
    expect((await open({ readOnly: true }).verifyChain()).valid).toBe(true);
  });

  it('a chain named twice in one deletion is counted once', async () => {
    const p1 = keeping(); for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    await wait();
    const [a] = ids();
    const l = keeping(); await use(l, 'operator', 'github');
    l.removeChains([a, a]);
    expect(records()[0].data.pruned).toMatchObject({ chains: [a], entries: 5, upTo: { [a]: 5 } });
    expect(total('loopback', 'anthropic').rec).toBe(5);
  });

  it.skipIf(process.getuid?.() === 0)('a chain that grew and cannot be read at the retry is not deleted without an entry that says so', async () => {
    const p1 = keeping(); for (let i = 0; i < 5; i++) await use(p1, 'loopback', 'anthropic');
    await wait();
    const [a] = ids();
    const l = keeping(); await use(l, 'operator', 'github');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    eperm();
    l.removeChains([a]);
    unmock();
    for (let i = 0; i < 3; i++) await use(p1, 'loopback', 'anthropic');
    fs.chmodSync(path.join(dir, 'chains', `${a}.jsonl`), 0o000);
    l.removeChains([a]);
    expect(ids()).not.toContain(a);
    // The first entry counted five; the second names the chain again and says how far it could count: no further.
    expect(records()).toHaveLength(2);
    expect(records()[1].data.pruned.chains).toEqual([a]);
    expect(records()[1].data.pruned.upTo).toEqual({});
  });
});
