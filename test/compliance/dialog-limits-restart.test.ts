/**
 * Conformance: the dialog limits hold across a restart of the proxy.
 *
 * The limits count what a person was shown: a number of dialogs per window,
 * and no second question about something just declined. A caller that could
 * set them back by stopping and starting the daemon would have no limit.
 *
 * NIST SP 800-53 AC-3 (access enforcement), SI-10 (input validation).
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createCredentialProxy,
  createBrokerScope,
  type CredentialProxy,
  type CredentialPrompter,
  type PromptResult,
} from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { dialogLimitsFile, parseDialogLimits } from '../../packages/proxy/src/dialog-limits.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

describe('dialog limits across a restart', () => {
  let dir: string;
  let file: string;
  let proxy: CredentialProxy;
  let socketPath: string;
  let asked: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-dialog-limits-'));
    file = path.join(dir, 'dialog-limits.json');
    asked = [];
  });

  afterEach(async () => {
    if (proxy?.isRunning()) await proxy.stop();
    if (socketPath) cleanupSocket(socketPath);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function start(answer: PromptResult) {
    if (proxy?.isRunning()) await proxy.stop();
    if (socketPath) cleanupSocket(socketPath);
    socketPath = tmpSocketPath();
    const prompter: CredentialPrompter = {
      async askValue(r) { asked.push(`${r.service}/${r.key}`); return answer; },
      async askApproval(r) { asked.push(`${r.service}/${r.key}`); return answer; },
    };
    proxy = createCredentialProxy({
      socketPath,
      store: new MemoryStore(),
      allowedServices: ['github'],
      broker: createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' }),
      credentialRequests: { prompter, declare: () => {} },
      dialogLimits: dialogLimitsFile(file),
    });
    await proxy.start();
  }

  const request = async (key: string) =>
    JSON.parse((await udsFetch(socketPath, '/broker/request', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service: 'github', key }),
    })).body);

  it('does not ask again about a declined reference after a restart', async () => {
    await start({ outcome: 'declined' });
    expect((await request('token')).status).toBe('declined');
    expect(asked).toEqual(['github/token']);
    await start({ outcome: 'declined' });
    expect(await request('token')).toMatchObject({ status: 'declined', reason: expect.stringContaining('not asking again yet') });
    expect(asked).toEqual(['github/token']);
  });

  it('counts the dialogs shown before a restart against the window', async () => {
    await start({ outcome: 'timeout' });
    for (const key of ['a', 'b', 'c']) await request(key);
    await start({ outcome: 'timeout' });
    for (const key of ['d', 'e', 'f']) await request(key);
    expect(asked).toHaveLength(6);
    await start({ outcome: 'timeout' });
    expect(await request('g')).toMatchObject({ status: 'pending', reason: 'too many credential requests in a short time' });
    expect(asked).toHaveLength(6);
  });

  it('keeps the file to its owner and holds times and names only', async () => {
    await start({ outcome: 'declined' });
    await request('token');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const kept = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(Object.keys(kept).sort()).toEqual(['declined', 'times', 'v']);
    expect(Object.keys(kept.declined)).toEqual(['aquaman://github/token']);
  });

  describe('a file somebody else wrote', () => {
    const now = 1_800_000_000_000;
    const keep = 600_000;
    const rows: Array<[string, string | null, { times: number[]; declined: Record<string, number> }]> = [
      ['no file', null, { times: [], declined: {} }],
      ['not JSON', '{', { times: [], declined: {} }],
      ['a list', '[]', { times: [], declined: {} }],
      ['another version', JSON.stringify({ v: 2, times: [now - 1] }), { times: [], declined: {} }],
      ['times from the future, which would hold the limit for as long as they say', JSON.stringify({ v: 1, times: [now + 86_400_000, now - 5], declined: { x: now + 1 } }), { times: [now - 5], declined: {} }],
      ['times older than the window', JSON.stringify({ v: 1, times: [now - keep - 1], declined: { x: now - keep - 1 } }), { times: [], declined: {} }],
      ['times that are not numbers', JSON.stringify({ v: 1, times: ['soon', null, {}, now - 2], declined: { x: 'now', y: now - 3 } }), { times: [now - 2], declined: { y: now - 3 } }],
      ['a name of unbounded length', JSON.stringify({ v: 1, times: [], declined: { ['k'.repeat(5000)]: now - 1 } }), { times: [], declined: {} }],
    ];
    it.each(rows)('%s', (_name, text, expected) => {
      expect(parseDialogLimits(text, now, keep)).toEqual(expected);
    });

    it('is not read through a link or from anything that is not a plain file', () => {
      const real = path.join(dir, 'elsewhere.json');
      fs.writeFileSync(real, JSON.stringify({ v: 1, times: [Date.now() - 1], declined: {} }));
      fs.symlinkSync(real, file);
      expect(dialogLimitsFile(file).load(Date.now(), keep)).toEqual({ times: [], declined: {} });
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      expect(dialogLimitsFile(file).load(Date.now(), keep)).toEqual({ times: [], declined: {} });
    });

    it('is not written through a link: the link is replaced by the file', () => {
      const real = path.join(dir, 'elsewhere.json');
      fs.writeFileSync(real, 'untouched');
      fs.symlinkSync(real, file);
      dialogLimitsFile(file).save({ times: [1], declined: {} });
      expect(fs.readFileSync(real, 'utf-8')).toBe('untouched');
      expect(fs.lstatSync(file).isFile()).toBe(true);
    });
  });

  it.fails('open: the dialog limits hold when their file is gone between two runs', async () => {
    await start({ outcome: 'declined' });
    await request('token');
    await proxy.stop();
    fs.unlinkSync(file);
    await start({ outcome: 'declined' });
    await request('token');
    expect(asked).toEqual(['github/token']);
  });
});
