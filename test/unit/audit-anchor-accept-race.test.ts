/**
 * `aquaman audit accept`, in process: the log is damaged between the moment
 * the person is asked and the moment they answer. The command checked the
 * chains before asking; it must not move the anchor on the strength of that
 * earlier check.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const answers: Array<() => string> = [];
vi.mock('node:readline', () => ({
  createInterface: () => ({
    question: (_q: string, cb: (answer: string) => void) => cb(answers.shift()!()),
    close: () => {},
  }),
}));

import { AuditLogger, MemoryStore } from 'aquaman-core';
import { readAuditAnchor, writeAuditAnchor, type AuditAnchor } from 'aquaman-proxy';
import { auditAcceptCommand } from '../../packages/proxy/src/cli/audit-commands.js';
import { chainFilesOf, entriesOfFile } from '../helpers/audit-log.js';

describe('audit accept: the log changes while the person is being asked', () => {
  let dir: string;
  let tty: { stdin: boolean | undefined; stdout: boolean | undefined };
  let store: MemoryStore;
  let anchor: AuditAnchor;
  let chain: string;
  let file: string;
  let errors: string[];
  let printed: string[];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-accept-'));
    tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    errors = [];
    printed = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    vi.spyOn(console, 'error').mockImplementation((line: string) => { errors.push(line); });

    // Three entries, and an anchor that is ahead of them: the state a person would be asked to accept.
    const logger = new AuditLogger({ logDir: dir });
    for (let i = 0; i < 3; i++) await logger.logCredentialAccess('s', 'agent', { service: 'github', operation: 'use', success: true });
    chain = logger.getPosition().chain!;
    logger.close();
    [file] = chainFilesOf(dir);
    store = new MemoryStore();
    anchor = await writeAuditAnchor(store, { chains: { [chain]: { seq: 9, hash: 'ab'.repeat(32) } }, from: chain });
  });

  afterEach(() => {
    process.stdin.isTTY = tty.stdin as boolean;
    process.stdout.isTTY = tty.stdout as boolean;
    vi.restoreAllMocks();
    answers.length = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const accept = () => auditAcceptCommand({
    config: { audit: { enabled: true, logDir: dir } },
    openStore: async () => store,
    proxyRunning: async () => false,
  });

  it('refuses after a yes when an entry was changed in the meantime, and leaves the anchor and the log where they were', async () => {
    answers.push(() => {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('"github"', '"gitlab"'));
      return 'yes';
    });

    expect(await accept()).toBe(1);
    expect(printed.join('\n')).toContain('The log now holds 3 entries in 1 chain.');
    expect(errors[0].startsWith(`Not accepted: the chain itself is broken (Chain ${chain} entry 0: hash mismatch (expected `)).toBe(true);
    expect(errors[0].endsWith('), and accepting an anchor does not repair it.')).toBe(true);
    expect(errors[1]).toContain('mv ~/.aquaman/audit ~/.aquaman/audit.broken');
    expect(await readAuditAnchor(store)).toEqual(anchor);
    // No reset was recorded: no chain was begun.
    expect(chainFilesOf(dir)).toEqual([file]);
    expect(entriesOfFile(file)).toHaveLength(3);
  });

  it('refuses after a yes when the chain was swapped in the meantime for one that does not begin at its first entry', async () => {
    answers.push(() => {
      const second = fs.readFileSync(file, 'utf-8').split('\n')[1] + '\n';
      fs.renameSync(file, path.join(dir, 'aside.jsonl'));
      fs.writeFileSync(file, second);
      return 'yes';
    });
    expect(await accept()).toBe(1);
    expect(errors[0]).toBe(`Not accepted: the chain itself is broken (Chain ${chain} begins at sequence 2, not at 1), and accepting an anchor does not repair it.`);
    expect(await readAuditAnchor(store)).toEqual(anchor);
    expect(chainFilesOf(dir)).toEqual([file]);
  });

  it('anything but the word yes accepts nothing', async () => {
    for (const word of ['y', 'YES', 'yes please', '']) {
      answers.push(() => word);
      expect(await accept()).toBe(1);
    }
    expect(await readAuditAnchor(store)).toEqual(anchor);
    expect(chainFilesOf(dir)).toEqual([file]);
    expect(printed.filter((line) => line === 'Not accepted. The anchor is unchanged.')).toHaveLength(4);
  });

  it('entries removed whole while the person is being asked: the yes was for the log as it was shown, and nothing is accepted', async () => {
    answers.push(() => {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').split('\n').slice(0, 1).join('\n') + '\n');
      return 'yes';
    });
    // The person was told the log holds 3 entries; it holds 1 when the anchor is moved.
    expect(await accept()).toBe(1);
    expect(await readAuditAnchor(store)).toEqual(anchor);
  });
});
