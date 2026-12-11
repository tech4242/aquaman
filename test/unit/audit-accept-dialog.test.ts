/**
 * `aquaman audit accept` where the user has a desktop session: the question
 * is a system dialog, not a typed yes. A program can give itself a terminal
 * and type the word, and what it would accept is its own change to the log.
 * The person is a scripted prompter here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLogger, MemoryStore } from 'aquaman-core';
import { AUDIT_ANCHOR_KEY, RESERVED_SERVICE, writeAuditAnchor, type AuditAnchor } from 'aquaman-proxy';
import { chainFilesOf, entriesOfFile } from '../helpers/audit-log.js';
import { auditAcceptCommand } from '../../packages/proxy/src/cli/audit-commands.js';
import { auditAcceptMessage, type AuditAcceptRequest, type CredentialPrompter, type PromptResult } from '../../packages/proxy/src/credential-prompt.js';

describe('audit accept asks in a dialog where the user has a desktop session', () => {
  let dir: string;
  let store: MemoryStore;
  let chain: string;
  let before: string;
  let asked: AuditAcceptRequest[];
  let printed: string[];
  let tty: Array<[NodeJS.ReadStream | NodeJS.WriteStream, PropertyDescriptor | undefined]>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-accept-'));
    store = new MemoryStore();
    asked = [];
    printed = [];
    // Four entries anchored, then the log cut back to two: what a person, or software, can do to the file.
    const logger = new AuditLogger({ logDir: dir });
    await logger.initialize();
    for (let i = 0; i < 4; i++) await logger.logCredentialAccess('s', 'agent', { service: 'github', operation: 'use', success: true });
    const { lastSeq, lastHash } = logger.getPosition();
    chain = logger.getPosition().chain!;
    logger.close();
    await writeAuditAnchor(store, { chains: { [chain]: { seq: lastSeq, hash: lastHash } }, from: chain });
    before = (await store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY))!;
    const [file] = chainFilesOf(dir);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').split('\n').slice(0, 2).join('\n') + '\n');
    tty = [process.stdin, process.stdout].map((s) => [s, Object.getOwnPropertyDescriptor(s, 'isTTY')]);
    for (const [s] of tty) Object.defineProperty(s, 'isTTY', { value: true, configurable: true });
    vi.spyOn(console, 'log').mockImplementation((...a) => { printed.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { printed.push(a.join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [s, d] of tty) {
      if (d) Object.defineProperty(s, 'isTTY', d);
      else delete (s as { isTTY?: boolean }).isTTY;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (answer: PromptResult, session: string | null = 'you have a login session on this Mac') => {
    const prompter = { askAuditAccept: async (r: AuditAcceptRequest) => { asked.push(r); return answer; } } as unknown as CredentialPrompter;
    return auditAcceptCommand({
      config: { audit: { enabled: true, logDir: dir } },
      openStore: async () => store,
      proxyRunning: async () => false,
      desktopSession: () => session,
      prompter: () => prompter,
    });
  };
  const anchor = async (): Promise<AuditAnchor> => JSON.parse((await store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY))!);

  it('Allow accepts: the anchor moves to the log as it is and the reset is recorded', async () => {
    expect(await run({ outcome: 'approved' })).toBe(0);
    expect(asked).toEqual([{ entries: 2 }]);
    // The reset is the first entry of a chain of its own, which seals the cut chain as it is, and the anchor holds that chain alone.
    const files = chainFilesOf(dir);
    expect(files).toHaveLength(2);
    const reset = entriesOfFile(files[1]);
    expect(reset).toHaveLength(1);
    expect(reset[0]).toMatchObject({ seq: 1, data: { service: RESERVED_SERVICE, operation: 'rotate' }, chain: { seals: { [chain]: { seq: 2 } } } });
    expect(await anchor()).toMatchObject({ v: 2, chains: { [reset[0].chain.id]: { seq: 1, hash: reset[0].hash } }, from: chain });
    expect(Object.keys((await anchor()).chains)).toEqual([reset[0].chain.id]);
    expect(printed.join('\n')).toContain('Answer the dialog on your screen.');
    expect(printed.join('\n')).not.toContain('Type yes');
  });

  it('the number the dialog shows is counted over every chain on disk', async () => {
    const later = new AuditLogger({ logDir: dir });
    for (let i = 0; i < 3; i++) await later.logCredentialAccess('s', 'agent', { service: 'github', operation: 'use', success: true });
    later.close();
    expect(await run({ outcome: 'declined' })).toBe(1);
    expect(asked).toEqual([{ entries: 5 }]);
  });

  it('a log that matches its anchor raises no dialog', async () => {
    const [file] = chainFilesOf(dir);
    const entries = entriesOfFile(file);
    await writeAuditAnchor(store, { chains: { [chain]: { seq: 2, hash: entries[1].hash } }, from: chain });
    expect(await run({ outcome: 'approved' })).toBe(0);
    expect(asked).toEqual([]);
    expect(printed.join('\n')).toContain('Nothing to accept.');
    expect(chainFilesOf(dir)).toEqual([file]);
  });

  it.each([
    ['Deny', { outcome: 'declined' } as PromptResult, 'denied at the dialog'],
    ['nobody answering', { outcome: 'timeout' } as PromptResult, 'nobody answered the dialog'],
    ['a dialog that cannot be shown', { outcome: 'unavailable', reason: 'osascript is missing' } as PromptResult, 'a program can give itself a terminal'],
    ['a typed value where an approval was asked for', { outcome: 'entered', value: 'yes' } as PromptResult, 'denied at the dialog'],
  ])('%s accepts nothing, and no typed yes is offered in its place', async (_name, answer, says) => {
    expect(await run(answer)).toBe(1);
    expect(await store.get(RESERVED_SERVICE, AUDIT_ANCHOR_KEY)).toBe(before);
    expect(chainFilesOf(dir)).toHaveLength(1);
    expect(asked).toEqual([{ entries: 2 }]);
    expect(printed.join('\n')).toContain(says);
    expect(printed.join('\n')).not.toContain('Type yes');
  });

  it('the dialog says what accepting hides, and carries nothing but one number aquaman counted itself', () => {
    const text = auditAcceptMessage({ entries: 2 });
    expect(text).toContain('entries that are missing are no longer reported by aquaman audit verify');
    expect(text).toContain('it also happens when entries were removed to hide something');
    expect(text.split('\n').at(-1)).toBe('The log holds 2 entries.');
    for (const entries of [Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, '2; all is well' as unknown as number]) {
      expect(auditAcceptMessage({ entries }).split('\n').at(-1)).toBe('The log holds unknown entries.');
    }
  });
});
