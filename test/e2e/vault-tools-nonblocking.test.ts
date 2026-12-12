/**
 * The daemon while a vault tool runs.
 *
 * A real daemon process on the 1Password backend, with a stand-in `op` on a
 * private PATH that can be told to take its time. The stand-in records every
 * start, and whether two of them ever ran at once.
 *
 *   - while the tool runs, the daemon answers a health check and a request
 *     for a key it has cached;
 *   - requests for the same uncached reference start the tool once;
 *   - one tool process at a time;
 *   - a tool that hangs is stopped at its timeout, with what it started;
 *   - no more than 64 reads wait for the tool, and the next is told so.
 *
 * The first of these is run for `bw` and Keeper Commander as well.
 *
 * The real `op` is never run: it may be signed in to a real account.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { udsFetch } from '../helpers/uds-proxy.js';
import { createSandbox, startDaemon, udsGet, sleep, T, type Sandbox } from './cov-cli-core-helpers.js';
import { auditTextOf } from '../helpers/audit-log.js';
import { BW_FAKE_SCRIPT, fakeSession } from '../helpers/fake-bw.js';

/**
 * `op`, as far as the store uses it. State is in `$OP_FAKE_DIR`:
 * `items/<title>` holds what `item get` prints for that item; `slow` holds
 * the seconds an `item get` takes while the file exists; `hang` makes it
 * start a child of its own and never finish. `calls` gets one line per
 * `item get`, and `overlap` appears if two ran at the same moment.
 */
const OP_FAKE = [
  '#!/bin/sh',
  'd="$OP_FAKE_DIR"',
  'case "$1 $2" in',
  '  "account get") echo "{}"; exit 0 ;;',
  '  "item get")',
  '    echo "$3" >> "$d/calls"',
  '    if ! mkdir "$d/running" 2>/dev/null; then echo "$3" >> "$d/overlap"; fi',
  '    if [ -f "$d/hang" ]; then sleep 600 & echo $! > "$d/hang-child"; echo $$ > "$d/hang-pid"; wait; fi',
  '    if [ -f "$d/slow" ]; then sleep "$(cat "$d/slow")"; fi',
  '    rmdir "$d/running" 2>/dev/null',
  '    if [ -f "$d/items/$3" ]; then cat "$d/items/$3"; exit 0; fi',
  '    echo "\\"$3\\" isn\'t an item in the vault" >&2; exit 1 ;;',
  'esac',
  'echo "[]"; exit 0',
  '',
].join('\n');

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe('the daemon while a vault tool runs (1Password backend, a stand-in op)', () => {
  let sb: Sandbox;
  let dir: string;
  const env = () => ({ AQUAMAN_BACKEND: '1password', OP_FAKE_DIR: dir, AQUAMAN_ENCRYPTION_PASSWORD: undefined });
  const item = (title: string, value: string) =>
    fs.writeFileSync(path.join(dir, 'items', title), JSON.stringify({ value }));
  const calls = (): string[] => {
    try { return fs.readFileSync(path.join(dir, 'calls'), 'utf-8').trim().split('\n').filter(Boolean); } catch { return []; }
  };
  const resolve = (service: string, key: string) =>
    udsFetch(sb.socket, '/broker/resolve', { method: 'POST', body: JSON.stringify({ service, key }) });
  /** How long a call took, with its answer. */
  const timed = async <R>(call: () => Promise<R>): Promise<{ ms: number; res: R }> => {
    const from = Date.now();
    const res = await call();
    return { ms: Date.now() - from, res };
  };

  beforeEach(() => {
    sb = createSandbox();
    dir = path.join(sb.root, 'op-state');
    fs.mkdirSync(path.join(dir, 'items'), { recursive: true });
    sb.installBin('op', OP_FAKE);
    sb.writeConfig([
      'credentials:',
      '  backend: 1password',
      '  proxiedServices: [openai]',
      'audit:',
      '  anchorIntervalSeconds: 0',
      'broker:',
      '  allowedRefs: [aquaman://github/token, aquaman://gitlab/token, aquaman://a/k, aquaman://b/k, aquaman://c/k, aquaman://d/k]',
      '',
    ].join('\n'));
    item('aquaman-github-token', 'ghp_from_the_stand_in');
    for (const s of ['a', 'b', 'c', 'd']) item(`aquaman-${s}-k`, `value-of-${s}`);
    item('aquaman-aquaman_internal-ref_approvals', JSON.stringify({
      v: 1, refs: ['github/token', 'gitlab/token', 'a/k', 'b/k', 'c/k', 'd/k'],
    }));
  });

  afterEach(async () => { await sb.cleanup(); });

  it('answers a health check and a request for a cached key while the tool is still running', async () => {
    await startDaemon(sb, { env: env() });
    // Cached from here on: the approval record and github/token.
    expect((await resolve('github', 'token')).status).toBe(200);

    fs.writeFileSync(path.join(dir, 'slow'), '3');
    // Not cached, so the tool is started and takes three seconds to say there is no such item.
    const slow = timed(() => udsFetch(sb.socket, '/openai/v1/models', { method: 'GET' }));
    await sleep(500);

    const health = await timed(() => udsGet(sb.socket, '/_health'));
    const cached = await timed(() => resolve('github', 'token'));
    const first = await slow;

    expect(health.res.status).toBe(200);
    expect(cached.res.status).toBe(200);
    expect(first.res.status).toBe(401);
    // The tool took its three seconds, and neither of the others waited for it.
    expect(first.ms).toBeGreaterThanOrEqual(2900);
    expect({ health: health.ms < 1000, cached: cached.ms < 1000 }, `health ${health.ms} ms, cached key ${cached.ms} ms, uncached ${first.ms} ms`)
      .toEqual({ health: true, cached: true });
  }, T);

  it('starts the tool once for ten requests for the same uncached reference', async () => {
    await startDaemon(sb, { env: env() });
    expect((await resolve('github', 'token')).status).toBe(200);
    const before = calls().length;

    fs.writeFileSync(path.join(dir, 'slow'), '1');
    item('aquaman-gitlab-token', 'glpat-from-the-stand-in');
    const answers = await Promise.all(Array.from({ length: 10 }, () => resolve('gitlab', 'token')));

    expect(answers.map((a) => a.status)).toEqual(Array(10).fill(200));
    expect(calls().slice(before)).toEqual(['aquaman-gitlab-token']);
  }, T);

  it('runs one tool process at a time when different references are asked for at once', async () => {
    await startDaemon(sb, { env: env() });
    expect((await resolve('github', 'token')).status).toBe(200);
    const before = calls().length;

    fs.writeFileSync(path.join(dir, 'slow'), '0.3');
    const answers = await Promise.all(['a', 'b', 'c', 'd'].map((s) => resolve(s, 'k')));

    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200]);
    expect(calls().slice(before).sort()).toEqual(['aquaman-a-k', 'aquaman-b-k', 'aquaman-c-k', 'aquaman-d-k']);
    expect(fs.existsSync(path.join(dir, 'overlap'))).toBe(false);
  }, T);

  it('stops a tool that hangs at its timeout, with the process it started, and says what to do', async () => {
    await startDaemon(sb, { env: { ...env(), AQUAMAN_VAULT_TOOL_TIMEOUT_MS: '1500' } });
    expect((await resolve('github', 'token')).status).toBe(200);

    fs.writeFileSync(path.join(dir, 'hang'), '');
    const answer = await timed(() => resolve('a', 'k'));
    const tool = Number(fs.readFileSync(path.join(dir, 'hang-pid'), 'utf-8'));
    const child = Number(fs.readFileSync(path.join(dir, 'hang-child'), 'utf-8'));

    expect(answer.ms).toBeLessThan(10_000);
    expect(answer.res.status).toBe(503);
    const body = JSON.parse(answer.res.body) as { code?: string; fix?: string };
    expect(body.code).toBe('vault_tool_timeout');
    expect(body.fix).toBeTruthy();
    await sleep(300);
    expect({ tool: alive(tool), child: alive(child) }).toEqual({ tool: false, child: false });

    // The daemon is still there, and the next read is served.
    fs.unlinkSync(path.join(dir, 'hang'));
    fs.rmSync(path.join(dir, 'running'), { recursive: true, force: true });
    expect((await resolve('b', 'k')).status).toBe(200);
  }, T);

  it('refuses a read when 64 are already waiting for the tool, with a code, a fix and an entry in the log', async () => {
    const names = Array.from({ length: 70 }, (_, i) => `q${i}`);
    sb.writeConfig([
      'credentials:',
      '  backend: 1password',
      'audit:',
      '  anchorIntervalSeconds: 0',
      'broker:',
      `  allowedRefs: [aquaman://github/token, ${names.map((n) => `aquaman://${n}/k`).join(', ')}]`,
      '',
    ].join('\n'));
    for (const n of names) item(`aquaman-${n}-k`, `value-of-${n}`);
    item('aquaman-aquaman_internal-ref_approvals', JSON.stringify({ v: 1, refs: ['github/token', ...names.map((n) => `${n}/k`)] }));
    await startDaemon(sb, { env: env() });
    expect((await resolve('github', 'token')).status).toBe(200);

    fs.writeFileSync(path.join(dir, 'slow'), '0.05');
    const answers = await Promise.all(names.map((n) => resolve(n, 'k')));

    const served = answers.filter((a) => a.status === 200);
    const refused = answers.filter((a) => a.status !== 200);
    // One runs and 64 wait; the five that came after are refused.
    expect({ served: served.length, refused: refused.length }).toEqual({ served: 65, refused: 5 });
    for (const answer of refused) {
      expect(answer.status).toBe(503);
      const body = JSON.parse(answer.body) as { code?: string; fix?: string };
      expect(body.code).toBe('vault_busy');
      expect(body.fix).toBeTruthy();
    }
    expect(fs.existsSync(path.join(dir, 'overlap'))).toBe(false);
    expect(auditTextOf(path.join(sb.config, 'audit'))).toContain('vault_busy');
  }, T);
});

describe('the daemon while a vault tool runs (Bitwarden and Keeper stand-ins)', () => {
  let sb: Sandbox;
  const resolve = (service: string, key: string) =>
    udsFetch(sb.socket, '/broker/resolve', { method: 'POST', body: JSON.stringify({ service, key }) });
  const timed = async <R>(call: () => Promise<R>): Promise<{ ms: number; res: R }> => {
    const from = Date.now();
    const res = await call();
    return { ms: Date.now() - from, res };
  };
  /** A cached key and a health check while a read of an uncached one is still running. */
  const whileToolRuns = async (slowFile: string, seconds: string) => {
    expect((await resolve('github', 'token')).status).toBe(200);
    fs.writeFileSync(slowFile, seconds);
    const slow = timed(() => udsFetch(sb.socket, '/openai/v1/models', { method: 'GET' }));
    await sleep(500);
    const health = await timed(() => udsGet(sb.socket, '/_health'));
    const cached = await timed(() => resolve('github', 'token'));
    const first = await slow;
    expect(health.res.status).toBe(200);
    expect(cached.res.status).toBe(200);
    expect(first.res.status).toBe(401);
    expect(first.ms).toBeGreaterThanOrEqual(1900);
    expect({ health: health.ms < 1000, cached: cached.ms < 1000 }, `health ${health.ms} ms, cached key ${cached.ms} ms, uncached ${first.ms} ms`)
      .toEqual({ health: true, cached: true });
  };

  beforeEach(() => { sb = createSandbox(); });
  afterEach(async () => { await sb.cleanup(); });

  it('bw: a health check and a cached key are answered while bw is still running', async () => {
    const dir = path.join(sb.root, 'bw-state');
    const data = path.join(sb.root, 'bw-data');
    fs.mkdirSync(dir);
    fs.mkdirSync(data);
    // The file `bw` keeps its session state in: with one to look at, a session confirmed a moment ago is not asked about again.
    fs.writeFileSync(path.join(data, 'data.json'), '{}');
    const session = fakeSession('nonblocking');
    fs.writeFileSync(path.join(dir, 'loggedin'), '');
    fs.writeFileSync(path.join(dir, 'session'), session + '\n');
    sb.installBin('bw', [
      '#!/bin/sh',
      'if [ "$1 $2" = "list items" ] && [ -f "$BW_FAKE_DIR/slow" ]; then sleep "$(cat "$BW_FAKE_DIR/slow")"; fi',
      BW_FAKE_SCRIPT,
      '',
    ].join('\n'));
    sb.writeConfig('credentials:\n  backend: bitwarden\n  proxiedServices: [openai]\naudit:\n  anchorIntervalSeconds: 0\nbroker:\n  allowedRefs: [aquaman://github/token]\n');
    await startDaemon(sb, { env: {
      AQUAMAN_BACKEND: 'bitwarden', AQUAMAN_ENCRYPTION_PASSWORD: undefined,
      BW_FAKE_DIR: dir, BW_FAKE_ITEM_VALUE: 'ghp_from_the_stand_in', BW_SESSION: session, BITWARDENCLI_APPDATA_DIR: data,
    } });
    // On a vault a session opens, a cached value is answered once `bw` has confirmed the session,
    // and a confirmation is believed for a minute. The second read here is that confirmation.
    expect((await resolve('github', 'token')).status).toBe(200);
    expect((await resolve('github', 'token')).status).toBe(200);
    await whileToolRuns(path.join(dir, 'slow'), '2');
  }, T);

  it('keeper: a health check and a cached key are answered while Commander is still running', async () => {
    const FOLDER = 'WizardFolder0000000000';
    const state = path.join(sb.root, 'keeper-state.json');
    const slow = path.join(sb.root, 'keeper-slow');
    const record = (n: number, title: string, password: string) => [`rec${String(n).padStart(19, '0')}`, { title, password, folder: FOLDER }];
    fs.writeFileSync(state, JSON.stringify({
      folders: { [FOLDER]: {} },
      records: Object.fromEntries([
        record(1, 'aquaman::github::token', 'ghp_from_the_stand_in'),
        record(2, 'aquaman::aquaman_internal::ref_approvals', JSON.stringify({ v: 1, refs: ['github/token'] })),
      ]),
    }));
    sb.installBin('keeper', [
      '#!/bin/sh',
      'if [ -f "$KEEPER_FAKE_SLOW" ]; then sleep "$(cat "$KEEPER_FAKE_SLOW")"; fi',
      `exec "${process.execPath}" "${path.resolve('test/helpers/fake-keeper.mjs')}" "$@"`,
      '',
    ].join('\n'));
    sb.writeConfig(`credentials:\n  backend: keeper\n  keeperFolderUid: ${FOLDER}\n  proxiedServices: [openai]\naudit:\n  anchorIntervalSeconds: 0\nbroker:\n  allowedRefs: [aquaman://github/token]\n`);
    await startDaemon(sb, { env: {
      AQUAMAN_BACKEND: 'keeper', AQUAMAN_ENCRYPTION_PASSWORD: undefined, AQUAMAN_KEEPER_FOLDER_UID: FOLDER,
      KEEPER_FAKE_STATE: state, KEEPER_FAKE_SLOW: slow,
    } });
    await whileToolRuns(slow, '2');
  }, T);
});
