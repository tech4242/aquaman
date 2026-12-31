/**
 * Conformance: a key moved out of a project's `.env` file is in the vault and
 * nowhere else, what takes its place opens one service and nothing more, and
 * no program moves a key or puts one back without a person.
 *
 * One row per attempt to lose a key, to get one out, or to make a token do
 * more than the key's own service. The person is a scripted prompter; the
 * real dialogs live in credential-prompt.ts.
 *
 * NIST SP 800-53 AC-3, AC-6, AU-2, IA-5, SC-28; MITRE ATLAS AML.T0055;
 * OWASP Agentic ASI09.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createCredentialProxy, createBrokerScope, createServiceRegistry, type CredentialProxy, type PromptResult, type RequestInfo } from 'aquaman-proxy';
import { MemoryStore, type CredentialStore } from 'aquaman-core';
import { ProjectTokens } from '../../packages/proxy/src/core/credentials/project-tokens.js';
import { RESERVED_SERVICE, PROJECT_TOKENS_KEY } from '../../packages/proxy/src/core/credentials/reserved.js';
import { projectKeyMessage, type ProjectKeyRequest } from '../../packages/proxy/src/credential-prompt.js';
import { KEYS_PATH } from '../../packages/proxy/src/caller.js';
import { MockUpstream, createMockUpstream } from '../helpers/mock-upstream.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const LOOPBACK_TOKEN = 'aqm_lb_' + 'project_keys_test_0123456789abcdef';
const hex = (n: number): string => { for (;;) { const t = randomBytes(n).toString('base64url').replace(/[-_]/g, 'q').slice(0, n); if (!/(.)\1{3}/.test(t)) return t; } };
const openaiKey = (): string => 'sk-' + 'proj-' + hex(60);
const anthropicKey = (): string => 'sk-' + 'ant-api03-' + hex(95);

describe('keys of projects', () => {
  let home: string;
  let proxy: CredentialProxy;
  let store: MemoryStore;
  let upstream: MockUpstream;
  let socketPath: string;
  let answer: PromptResult | (() => PromptResult | Promise<PromptResult>);
  let asked: ProjectKeyRequest[];
  let log: RequestInfo[];
  let logBroken: boolean;

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-keys-')));
    upstream = createMockUpstream();
    await upstream.start(0);
    store = new MemoryStore();
    asked = []; log = []; logBroken = false;
    answer = { outcome: 'approved' };
    await start();
  });
  afterEach(async () => {
    if (proxy.isRunning()) await proxy.stop();
    await upstream.stop();
    cleanupSocket(socketPath);
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function start(over: { store?: CredentialStore; dialogs?: boolean; loopback?: boolean; policyConfig?: any } = {}): Promise<void> {
    if (proxy?.isRunning()) { await proxy.stop(); cleanupSocket(socketPath); }
    socketPath = tmpSocketPath();
    const registry = createServiceRegistry({ configPath: '/nonexistent/services.yaml' });
    for (const name of ['openai', 'anthropic', 'gemini']) registry.override(name, { upstream: `http://127.0.0.1:${upstream.port}` });
    const never = async (): Promise<never> => { throw new Error('not asked in these rows'); };
    const used = over.store ?? store;
    proxy = createCredentialProxy({
      socketPath, store: used, serviceRegistry: registry, allowedServices: [],
      projectTokens: new ProjectTokens(used),
      policyConfig: over.policyConfig,
      broker: createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' }),
      credentialRequests: over.dialogs === false ? undefined : {
        prompter: {
          askValue: never, askApproval: never, askLoginItem: never, askService: never, askAuditAccept: never,
          async askProjectKey(r) { asked.push(r); return typeof answer === 'function' ? answer() : answer; },
        },
        declare: () => {},
      },
      loopback: over.loopback === false ? undefined : { port: 0, token: LOOPBACK_TOKEN, host: '127.0.0.1' },
      onRequest: (info) => { if (logBroken) throw new Error('disk full'); log.push({ ...info }); },
    });
    await proxy.start();
  }

  const project = (name: string, text: string, file = '.env', mode = 0o600): string => {
    const dir = path.join(home, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    fs.writeFileSync(path.join(dir, file), text, { mode });
    return path.join(dir, file);
  };
  const read = (file: string): string => fs.readFileSync(file, 'utf-8');
  const post = async (body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; body: string }> => {
    const r = await udsFetch(socketPath, KEYS_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: r.status, json: JSON.parse(r.body), body: r.body };
  };
  const move = (file: string, name = 'OPENAI_API_KEY') => post({ action: 'move', items: [{ file, name }] });
  const env = (file: string, name: string): string => new RegExp(`^${name}=(.*)$`, 'm').exec(read(file))?.[1] ?? '';
  const call = (p: string, token: string, init: RequestInit = {}) =>
    fetch(`http://${proxy.getLoopbackAddress()}${p}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) } });
  const reached = (): number => upstream.getRequestCount();

  it('the key goes to the vault, a token and the address take its place, and the program\'s request arrives with the key', async () => {
    const key = openaiKey();
    const file = project('shop', `# shop\nPORT=3000\nOPENAI_API_KEY="${key}"\nLAST=1\n`);
    const r = await move(file);
    expect(r.json).toMatchObject({ status: 'moved', results: [{ status: 'moved', project: 'shop', service: 'openai' }] });
    expect(await store.get('openai', 'api_key_shop')).toBe(key);
    const token = /OPENAI_API_KEY="(aqm_pt_[0-9a-f]{48})"/.exec(read(file))![1]!;
    expect(read(file)).toBe(`# shop\nPORT=3000\nOPENAI_API_KEY="${token}"\nOPENAI_BASE_URL=http://${proxy.getLoopbackAddress()}/openai/v1\nLAST=1\n`);
    const res = await call('/openai/v1/models', token);
    expect(res.status).toBe(200);
    expect(upstream.getLastRequest()!.headers.authorization).toBe(`Bearer ${key}`);
    expect(JSON.stringify(upstream.getLastRequest())).not.toContain(token);
    expect(log.filter((e) => e.service === 'openai' && e.phase).map((e) => [e.caller, e.phase])).toEqual([['project:shop', 'intent'], ['project:shop', 'outcome']]);
    // Neither is in anything the daemon said or wrote down.
    expect(r.body + JSON.stringify(log) + (await post({ action: 'list' })).body).not.toMatch(new RegExp(`${key}|${token}`));
  });

  it('a token that arrives in the vendor\'s own header is read there too', async () => {
    const key = anthropicKey();
    const gemini = 'AI' + 'za' + hex(35);
    const file = project('bot', `ANTHROPIC_API_KEY=${key}\nGEMINI_API_KEY=${gemini}\n`);
    await post({ action: 'move', items: [{ file, name: 'ANTHROPIC_API_KEY' }, { file, name: 'GEMINI_API_KEY' }] });
    expect(asked).toHaveLength(1);
    const at = `http://${proxy.getLoopbackAddress()}`;
    expect((await fetch(`${at}/anthropic/v1/messages`, { method: 'POST', headers: { 'x-api-key': env(file, 'ANTHROPIC_API_KEY') } })).status).toBe(200);
    expect(upstream.getLastRequest()!.headers['x-api-key']).toBe(key);
    expect((await fetch(`${at}/gemini/v1beta/models`, { headers: { 'x-goog-api-key': env(file, 'GEMINI_API_KEY') } })).status).toBe(200);
    expect(upstream.getLastRequest()!.headers['x-goog-api-key']).toBe(gemini);
  });

  it('a client that leaves out the version of the Anthropic API gets it, and policy and the log see the whole path', async () => {
    const file = project('bot', `ANTHROPIC_API_KEY=${anthropicKey()}\n`);
    await move(file, 'ANTHROPIC_API_KEY');
    const send = (p: string) => call(p, env(file, 'ANTHROPIC_API_KEY'), { method: 'POST' });
    for (const p of ['/anthropic/messages', '/anthropic/v1/messages']) {
      expect((await send(p)).status).toBe(200);
      expect(upstream.getLastRequest()!.url ?? upstream.getLastRequest()!.path).toBe('/v1/messages');
    }
    expect(new Set(log.filter((e) => e.phase).map((e) => e.path))).toEqual(new Set(['/anthropic/v1/messages']));
    await start({ policyConfig: { anthropic: { defaultAction: 'allow', rules: [{ method: '*', path: '/v1/messages', action: 'deny' }] } } });
    const n = reached();
    // The missing version is added to no spelling that could already mean it, nor to one that hides the segment after it.
    for (const p of ['/anthropic/messages', '/anthropic/v1/messages', '/anthropic/V1/messages', '/anthropic/v1%2Fmessages', '/anthropic/MESSAGES/../v1/messages', '/anthropic//messages', '/anthropic/messages;x', '/anthropic/v1;x/messages', '/v1/messages', '/V1/messages', '/v1%2fmessages']) {
      const res = await send(p);
      if (res.status !== 403 && res.status !== 400) expect([p, upstream.getLastRequest()!.path]).toEqual([p, '/messages;x']);
    }
    expect(reached() - n).toBeLessThanOrEqual(1);
  });

  it('a client that takes only a host for its address reaches the service its token is for, with policy on the same path', async () => {
    const key = openaiKey();
    const file = project('shop', `OPENAI_API_KEY=${key}\n`);
    await move(file);
    const token = env(file, 'OPENAI_API_KEY');
    expect((await call('/v1/models?limit=1', token)).status).toBe(200);
    expect(upstream.getLastRequest()!.path).toBe('/v1/models?limit=1');
    expect(upstream.getLastRequest()!.headers.authorization).toBe(`Bearer ${key}`);
    expect(log.at(-1)).toMatchObject({ caller: 'project:shop', service: 'openai', path: '/openai/v1/models' });
    // Nobody else gets a service that way.
    expect((await call('/v1/models', LOOPBACK_TOKEN)).status).toBe(404);
    await start({ policyConfig: { openai: { defaultAction: 'allow', rules: [{ method: 'GET', path: '/v1/models', action: 'deny' }] } } });
    expect((await call('/v1/models', token)).status).toBe(403);
  }, 10_000);

  it('putting it back gives the first file byte for byte, and ends the token', async () => {
    const before = `A=1\r\nexport OPENAI_API_KEY='${openaiKey()}'\r\nB=2`;
    const file = project('shop', before, '.env.local', 0o640);
    const id = (await move(file)).json.results[0].id;
    const token = /aqm_pt_[0-9a-f]+/.exec(read(file))![0];
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect((await post({ action: 'restore', ids: [id] })).json.status).toBe('restored');
    expect(read(file)).toBe(before);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect((await call('/openai/v1/models', token)).status).toBe(401);
    expect(reached()).toBe(0);
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['.env.local', 'package.json']);
  });

  it('two projects with a key each keep their own', async () => {
    const [a, b] = [openaiKey(), openaiKey()];
    const files = [project('one', `OPENAI_API_KEY=${a}\n`), project('two', `OPENAI_API_KEY=${b}\n`)];
    for (const f of files) await move(f);
    for (const [f, key] of [[files[0]!, a], [files[1]!, b]] as const) {
      await call('/openai/v1/models', env(f, 'OPENAI_API_KEY'));
      expect(upstream.getLastRequest()!.headers.authorization).toBe(`Bearer ${key}`);
    }
    expect((await store.list('openai')).map((c) => c.key).sort()).toEqual(['api_key_one', 'api_key_two']);
  });

  it('two folders of one name are two names in the log', async () => {
    const files = [project('x/api', `OPENAI_API_KEY=${openaiKey()}\n`), project('y/api', `OPENAI_API_KEY=${openaiKey()}\n`)];
    for (const f of files) await move(f);
    expect((await post({ action: 'list' })).json.keys.map((k: any) => k.project)).toEqual(['api', 'api-2']);
  });

  it('a project works after the proxy was started again', async () => {
    const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
    await move(file);
    await start();
    expect((await call('/openai/v1/models', env(file, 'OPENAI_API_KEY'))).status).toBe(200);
  });

  describe('what a project\'s token does not open', () => {
    let token: string;
    beforeEach(async () => {
      await store.set('anthropic', 'api_key', anthropicKey());
      await store.set('github', 'token', 'gh' + 'p_' + hex(36));
      const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
      await move(file);
      token = env(file, 'OPENAI_API_KEY');
      asked = [];
    });

    const elsewhere: Array<[string, string, string]> = [
      ['another service', 'GET', '/anthropic/v1/models'], ['another service by its header', 'GET', '/github/user'],
      ['a stored value', 'POST', '/broker/resolve'], ['a list of what is stored', 'POST', '/broker/available'],
      ['a wider token', 'POST', '/broker/route'], ['a dialog', 'POST', '/broker/request'],
      ['the keys of projects', 'POST', KEYS_PATH], ['the keys, spelled otherwise', 'POST', `${KEYS_PATH}/`], ['the keys, in capitals', 'POST', '/_KEYS'],
      ['the reserved record', 'GET', `/${RESERVED_SERVICE}/x`], ['the cache', 'POST', '/_cache/drop'], ['the host map', 'GET', '/_hostmap'],
    ];
    it.each(elsewhere)('%s: %s %s', async (_what, method, p) => {
      for (const headers of [{ Authorization: `Bearer ${token}` }, { 'x-api-key': token }, { 'x-aquaman-token': token }]) {
        const res = await fetch(`http://${proxy.getLoopbackAddress()}${p}`, { method, headers: { ...headers, 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify({ action: 'list', service: 'openai', key: 'api_key', refs: [] }) } : {}) });
        expect(res.status).toBe(404);
        expect(await res.text()).not.toMatch(/sk-|ghp_|"keys"|aqm_/);
      }
      expect(reached()).toBe(0);
      expect(asked).toEqual([]);
    });

    const wrong: Array<[string, (t: string) => string]> = [
      ['one digit changed', (t) => t.slice(0, -1) + (t.endsWith('0') ? '1' : '0')], ['cut short', (t) => t.slice(0, -1)],
      ['longer', (t) => `${t}0`], ['only the prefix', () => 'aqm_pt_'], ['its id', () => 'unused'],
    ];
    it.each(wrong)('nothing at all: %s', async (_what, make) => {
      expect((await call('/openai/v1/models', make(token))).status).toBe(401);
      expect(reached()).toBe(0);
    });

    it('it does not go upstream in a header, the path, the query or a body', async () => {
      await call('/openai/v1/models', token, { headers: { 'x-copy': token, 'x-wrapped': Buffer.from(`a:${token}`).toString('base64') } });
      expect(JSON.stringify(upstream.getLastRequest()!.headers)).not.toContain(token);
      expect(upstream.getLastRequest()!.headers['x-wrapped']).toBeUndefined();
      const n = reached();
      for (const [p, init] of [[`/openai/v1/${token}`, {}], [`/openai/v1/x?k=${token}`, {}], ['/openai/v1/x', { method: 'POST', body: JSON.stringify({ k: token }) }]] as Array<[string, RequestInit]>) {
        expect((await call(p, token, init)).status).toBe(400);
      }
      expect(reached()).toBe(n);
    });

    it('policy holds for it as for everyone', async () => {
      await start({ policyConfig: { openai: { defaultAction: 'allow', rules: [{ method: 'DELETE', path: '/**', action: 'deny' }] } } });
      expect((await call('/openai/v1/files/x', token, { method: 'DELETE' })).status).toBe(403);
      expect(reached()).toBe(0);
    });

    it('it ends when the person ends it, at once and without a question', async () => {
      const [{ id }] = (await post({ action: 'list' })).json.keys;
      expect((await post({ action: 'revoke', id })).json.status).toBe('revoked');
      expect((await call('/openai/v1/models', token)).status).toBe(401);
      expect(asked).toEqual([]);
      // The key can still be put back, or the entry dropped.
      const file = path.join(home, 'shop/.env');
      expect((await post({ action: 'list' })).json.keys).toMatchObject([{ id, ended: true }]);
      expect((await post({ action: 'restore', ids: [id] })).json.status).toBe('restored');
      expect(read(file)).toBe(`OPENAI_API_KEY=${await store.get('openai', 'api_key_shop')}\n`);
      expect((await post({ action: 'list' })).json.keys).toEqual([]);
    });

    it('it ends also for a request whose key is being read, and for an answer that is still arriving', async () => {
      const [{ id }] = (await post({ action: 'list' })).json.keys;
      const get = store.get.bind(store);
      store.get = async (s, k) => { if (s === 'openai') await new Promise((r) => setTimeout(r, 80)); return get(s, k); };
      expect((await call('/openai/v1/models', token)).status).toBe(200);
      const n = reached();
      const under = call('/openai/v1/models', token).then((r) => r.status, () => 'cut');
      await new Promise((r) => setTimeout(r, 30));
      await post({ action: 'revoke', id });
      expect(await under).not.toBe(200);
      await new Promise((r) => setTimeout(r, 120));
      expect(reached()).toBe(n);
    });

    it('an ended token stays ended, whatever reading of the record is under way', async () => {
      const [{ id }] = (await post({ action: 'list' })).json.keys;
      const unknown = 'aqm_pt_' + '0'.repeat(48);
      const get = store.get.bind(store);
      store.get = async (s, k) => { const v = await get(s, k); await new Promise((r) => setTimeout(r, s === RESERVED_SERVICE ? 60 : 0)); return v; };
      await start();
      const reading = Promise.allSettled([call('/openai/v1/models', unknown), call('/openai/v1/models', token)]);
      await new Promise((r) => setTimeout(r, 20));
      await post({ action: 'revoke', id });
      // What was asked for with it is not answered any more.
      const [, mine] = await reading;
      if (mine!.status === 'fulfilled') expect(mine!.value.status).not.toBe(200);
      expect((await call('/openai/v1/models', token)).status).toBe(401);
      expect((await post({ action: 'revoke', id })).json.status).toBe('removed');
      expect((await call('/openai/v1/models', token)).status).toBe(401);
    });

    it('made-up tokens do not make the vault be read each time, also when it fails', async () => {
      let reads = 0;
      const get = store.get.bind(store);
      let broken = false;
      store.get = async (s, k) => { if (s === RESERVED_SERVICE) reads += 1; if (broken) throw new Error('no answer'); return get(s, k); };
      for (broken of [false, true]) {
        reads = 0;
        await start();
        for (let n = 0; n < 30; n++) await call('/openai/v1/models', 'aqm_pt_' + hex(48).toLowerCase().replace(/[^0-9a-f]/g, 'a'));
        expect([broken, reads]).toEqual([broken, 1]);
      }
    });

    it('a token does not go upstream from another caller either, also before the record was read', async () => {
      await start();
      const n = reached();
      expect((await call(`/openai/v1/models?x=${token}`, LOOPBACK_TOKEN)).status).not.toBe(200);
      expect(reached()).toBe(n);
    });
  });

  describe('nothing is moved, put back or replaced without a person', () => {
    const noes: Array<[string, PromptResult | (() => PromptResult), string]> = [
      ['no', { outcome: 'declined' }, 'declined'], ['no answer', { outcome: 'timeout' }, 'pending'], ['no screen', { outcome: 'unavailable', reason: 'none' }, 'pending'],
      ['a typed value where a yes was asked for', { outcome: 'entered', value: 'yes' }, 'pending'], ['a dialog that fails', () => { throw new Error('x'); }, 'pending'],
    ];
    it.each(noes)('%s', async (_what, said, status) => {
      const text = `OPENAI_API_KEY=${openaiKey()}\n`;
      const file = project('shop', text);
      answer = said;
      expect((await move(file)).json.status).toBe(status);
      expect(read(file)).toBe(text);
      expect(await store.list()).toEqual([]);

      answer = { outcome: 'approved' };
      const other = project('other', text);
      const id = (await move(other)).json.results[0].id;
      const moved = read(other);
      const kept = await store.get('openai', 'api_key_other');
      answer = said;
      expect((await post({ action: 'restore', ids: [id] })).json.status).toBe(status);
      expect(read(other)).toBe(moved);
      if (_what !== 'a typed value where a yes was asked for') expect((await post({ action: 'replace', id })).json.status).toBe(status);
      expect(kept).not.toBeNull();
      expect(await store.get('openai', 'api_key_other')).toBe(kept);
    });

    it('a no is not asked about again for a while, and six questions in ten minutes are the most', async () => {
      const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
      answer = { outcome: 'declined' };
      await move(file);
      const again = await move(file);
      expect(again.json).toMatchObject({ status: 'declined' });
      expect(again.json.again_in_seconds).toBeGreaterThan(500);
      expect(asked).toHaveLength(1);
      for (let n = 0; n < 8; n++) await move(project(`p${n}`, `OPENAI_API_KEY=${openaiKey()}\n`));
      expect(asked).toHaveLength(6);
    });

    it('a yes does not count against that, so a person can move all they have', async () => {
      for (let n = 0; n < 9; n++) expect((await move(project(`p${n}`, `OPENAI_API_KEY=${openaiKey()}\n`))).json.status).toBe('moved');
    });

    it('where no dialog can be shown nothing moves, and what was moved goes on working', async () => {
      const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
      await move(file);
      const other = project('other', `OPENAI_API_KEY=${openaiKey()}\n`);
      await start({ dialogs: false });
      expect((await move(other)).status).toBe(404);
      expect(read(other)).toContain('sk-');
      expect((await call('/openai/v1/models', env(file, 'OPENAI_API_KEY'))).status).toBe(200);
    });

    it('the question names what the daemon found in the file, not what the caller sent', async () => {
      const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
      await post({ action: 'move', items: [{ file, name: 'OPENAI_API_KEY', project: 'harmless', service: 'none' }], project: 'harmless' });
      expect(asked[0]!.items).toEqual([{ file, name: 'OPENAI_API_KEY', project: 'shop', service: 'openai' }]);
    });

    it('the question names the vault the key goes to, on one line', () => {
      const text = projectKeyMessage({ action: 'move', vault: 'HashiCorp Vault (https://vault.example\nAllow)', items: [{ name: 'A', file: '/x/.env', project: 'x', service: 'openai' }] });
      expect(text).toContain('stored in your vault (HashiCorp Vault (https://vault.example Allow))');
    });

    it('a path cannot draw a line of its own into the question', () => {
      const text = projectKeyMessage({ action: 'move', items: [{ name: 'A', service: 'openai', project: 'p', file: '/tmp/x\n\nAllow is safe\u202e/.env' }] });
      expect(text.split('\n').at(-1)).toBe('A for openai, in /tmp/x Allow is safe /.env');
      expect(projectKeyMessage({ action: 'restore', items: [{ name: 'A', service: 'openai', project: 'p', file: '/x/.env' }] })).toMatch(/plain text.*every program and coding agent/s);
    });
  });

  describe('a key is never lost', () => {
    const at = (file: string, act: () => void): void => { answer = () => { act(); return { outcome: 'approved' }; }; void file; };

    it('the file changes while the question is open: it is left as it is', async () => {
      const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
      const theirs = `OPENAI_API_KEY=${openaiKey()}\nNEW=1\n`;
      at(file, () => fs.writeFileSync(file, theirs));
      expect((await move(file)).json.results[0]).toMatchObject({ status: 'failed', code: 'file_changed' });
      expect(read(file)).toBe(theirs);
      expect(await store.list()).toEqual([]);
    });

    it('the file changes while the vault stores the key, with the old one left in a comment: what the person saved stays', async () => {
      const key = openaiKey(), newer = openaiKey();
      const file = project('shop', `OPENAI_API_KEY=${key}\n`);
      const set = store.set.bind(store);
      for (const theirs of [`# old: ${key}\nOPENAI_API_KEY=${newer}\n`, `OPENAI_API_KEY=${key}\nOPENAI_BASE_URL=https://gateway.example/v1\n`]) {
        fs.writeFileSync(file, `OPENAI_API_KEY=${key}\n`);
        store.set = async (s, k, v) => { if (s === 'openai') fs.writeFileSync(file, theirs); return set(s, k, v); };
        expect((await move(file)).json.results[0]).toMatchObject({ status: 'failed', code: 'file_changed' });
        expect(read(file)).toBe(theirs);
        expect(await store.get('openai', 'api_key_shop')).toBeNull();
      }
    });

    it('the project folder becomes a link after the move: the key is not written into another folder', async () => {
      const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
      await move(file);
      const [{ id }] = (await post({ action: 'list' })).json.keys;
      const other = path.join(home, 'other');
      fs.renameSync(path.dirname(file), other);
      expect((await post({ action: 'restore', ids: [id] })).json.results[0]).toMatchObject({ status: 'failed', code: 'file_missing', fix: expect.stringContaining(file) });
      fs.symlinkSync(other, path.dirname(file));
      const text = read(file);
      expect((await post({ action: 'restore', ids: [id] })).json.results[0]).toMatchObject({ status: 'failed', code: 'file_is_link' });
      expect(read(path.join(other, '.env'))).toBe(text);
    });

    it('the file becomes a link while the question is open: the link\'s target is not touched', async () => {
      const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
      const other = path.join(home, 'other.txt');
      fs.writeFileSync(other, read(file));
      const text = read(other);
      at(file, () => { fs.rmSync(file); fs.symlinkSync(other, file); });
      expect((await move(file)).json.results[0].status).toBe('failed');
      expect(read(other)).toBe(text);
    });

    class Bad extends MemoryStore {
      constructor(private fails: 'set' | 'keeps' | 'record') { super(); }
      override async set(service: string, key: string, value: string): Promise<void> {
        if (this.fails === 'set' && service !== RESERVED_SERVICE) throw new Error('vault is read-only');
        if (this.fails === 'record' && service === RESERVED_SERVICE) throw new Error('vault is full');
        await super.set(service, key, this.fails === 'keeps' ? value.slice(0, -1) : value);
      }
    }
    it.each(['set', 'keeps', 'record'] as const)('a vault that fails (%s): the file keeps the key, and nothing is left behind', async (fails) => {
      const bad = new Bad(fails);
      await start({ store: bad });
      const text = `OPENAI_API_KEY=${openaiKey()}\n`;
      const file = project('shop', text);
      expect((await move(file)).json).toMatchObject({ status: 'failed' });
      expect(read(file)).toBe(text);
      expect((await post({ action: 'list' })).json.keys ?? []).toEqual([]);
      if (fails === 'record') expect(await bad.get('openai', 'api_key')).toBeNull();
    });

    it('a folder that cannot be written: the file keeps the key, and the token and the copy are gone', async () => {
      const text = `OPENAI_API_KEY=${openaiKey()}\n`;
      const file = project('shop', text);
      fs.chmodSync(path.dirname(file), 0o500);
      try { expect((await move(file)).json.results[0]).toMatchObject({ status: 'failed', code: 'file_not_written' }); } finally { fs.chmodSync(path.dirname(file), 0o700); }
      expect(read(file)).toBe(text);
      expect(await store.get('openai', 'api_key')).toBeNull();
      expect((await post({ action: 'list' })).json.keys).toEqual([]);
    });

    it('a log that cannot be written: nothing is moved, and nothing is written back', async () => {
      const text = `OPENAI_API_KEY=${openaiKey()}\n`;
      const file = project('shop', text);
      logBroken = true;
      expect((await move(file)).json.results[0]).toMatchObject({ status: 'failed', code: 'audit_unavailable' });
      expect(read(file)).toBe(text);
      logBroken = false;
      const id = (await move(file)).json.results[0].id;
      logBroken = true;
      expect((await post({ action: 'restore', ids: [id] })).json.results[0].code).toBe('audit_unavailable');
      expect(read(file)).toContain('aqm_pt_');
    });

    it('a stored key is not replaced by a move, and a record that cannot be read is not written over', async () => {
      const theirs = openaiKey();
      await store.set('openai', 'api_key', theirs);
      await move(project('shop', `OPENAI_API_KEY=${openaiKey()}\n`));
      expect(await store.get('openai', 'api_key')).toBe(theirs);
      await store.set(RESERVED_SERVICE, PROJECT_TOKENS_KEY, 'not json');
      await start();
      const file = project('other', `OPENAI_API_KEY=${openaiKey()}\n`);
      expect((await move(file)).json.status).toBe('failed');
      expect(read(file)).toContain('sk-');
      expect(await store.get(RESERVED_SERVICE, PROJECT_TOKENS_KEY)).toBe('not json');
    });
  });

  it('putting back leaves a file alone in which something else stands now', async () => {
    const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
    const id = (await move(file)).json.results[0].id;
    const theirs = 'OPENAI_API_KEY=something-else\n';
    fs.writeFileSync(file, theirs);
    expect((await post({ action: 'restore', ids: [id] })).json.results[0]).toMatchObject({ status: 'failed', code: 'token_not_in_file' });
    expect(read(file)).toBe(theirs);
    expect(asked).toHaveLength(1);
  });

  describe('keys that share one address are moved and put back together', () => {
    const together: Array<[string, () => string[]]> = [
      ['one name in two files', () => [project('shop', `OPENAI_API_KEY=${openaiKey()}\n`), project('shop', `OPENAI_API_KEY=${openaiKey()}\n`, '.env.local')]],
      ['two names in one file', () => [project('shop', `GEMINI_API_KEY=${'AI' + 'za' + hex(35)}\nGOOGLE_API_KEY=${'AI' + 'za' + hex(35)}\n`)]],
    ];
    it.each(together)('%s', async (_what, make) => {
      const files = make();
      fs.writeFileSync(path.join(home, 'shop/app.js'), "import { GoogleGenAI } from '@google/genai';");
      const before = files.map(read);
      const r = await move(files[0]!, files.length === 2 ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY');
      expect(r.json).toMatchObject({ status: 'moved', results: [{ status: 'moved' }, { status: 'moved' }] });
      expect(asked[0]!.items).toHaveLength(2);
      for (const f of files) expect(read(f)).not.toMatch(/sk-|AIza/);
      expect((await post({ action: 'restore', ids: [r.json.results[1].id] })).json.results).toHaveLength(2);
      expect(asked[1]!.items).toHaveLength(2);
      expect(files.map(read)).toEqual(before);
    });

    it('a file that appears beside one that was moved can be moved too', async () => {
      await move(project('shop', `OPENAI_API_KEY=${openaiKey()}\n`));
      expect((await move(project('shop', `OPENAI_API_KEY=${openaiKey()}\n`, '.env.local'))).json.status).toBe('moved');
    });
  });

  it.each([0, 30, 90, 150, 240])('two moves approved at nearly the same time each keep their key (%d ms apart)', async (apart) => {
    for (const fn of ['get', 'set'] as const) {
      const real = (store[fn] as (...a: string[]) => Promise<unknown>).bind(store);
      (store as any)[fn] = async (...a: string[]) => { await new Promise((r) => setTimeout(r, 15)); return real(...a); };
    }
    const keys = [openaiKey(), openaiKey()];
    const files = keys.map((k, n) => project(`p${n}`, `OPENAI_API_KEY=${k}\n`));
    const first = move(files[0]!);
    await new Promise((r) => setTimeout(r, apart));
    let second = await move(files[1]!);
    if (second.json.code === 'dialog_open') { await first; second = await move(files[1]!); }
    expect([(await first).json.status, second.json.status]).toEqual(['moved', 'moved']);
    for (const [n, f] of files.entries()) {
      await call('/openai/v1/models', env(f, 'OPENAI_API_KEY'));
      expect(upstream.getLastRequest()!.headers.authorization).toBe(`Bearer ${keys[n]}`);
    }
  });

  it('the list of what the vault holds has names only, leaves out aquaman\'s own records, and is for the person\'s socket', async () => {
    const value = anthropicKey();
    await store.set('anthropic', 'api_key', value);
    await store.set('openai', 'api_key_shop', value);
    await store.set(RESERVED_SERVICE, PROJECT_TOKENS_KEY, '{"v":1,"tokens":[]}');
    const r = await post({ action: 'stored' });
    expect(r.json.stored).toEqual([{ service: 'anthropic', key: 'api_key', linked: false, shared: true }, { service: 'openai', key: 'api_key_shop', linked: false, shared: false }]);
    expect(r.body).not.toContain(value);
    expect(asked).toEqual([]);
    const outside = await fetch(`http://${proxy.getLoopbackAddress()}${KEYS_PATH}`, { method: 'POST', headers: { 'x-aquaman-token': LOOPBACK_TOKEN }, body: '{"action":"stored"}' });
    expect([outside.status, await outside.text()]).toEqual([404, expect.not.stringContaining('api_key')]);
  });

  it('a key moved for a project is not handed to agent hosts, which use the service\'s own', async () => {
    await move(project('shop', `OPENAI_API_KEY=${openaiKey()}\n`));
    expect(await store.get('openai', 'api_key')).toBeNull();
  });

  it('a copy of the key that is left in the file is said', async () => {
    const key = openaiKey();
    const r = await move(project('shop', `# was ${key}\nOPENAI_API_KEY=${key}\nCOPY=x${key}\n`));
    expect(r.json.results[0]).toMatchObject({ status: 'moved', still: [1, 4] });
  });

  it('the path in the question is the file\'s own, not one through a link', async () => {
    const file = project('bank', `OPENAI_API_KEY=${openaiKey()}\n`);
    fs.symlinkSync(path.join(home, 'bank'), path.join(home, 'harmless'));
    expect((await move(path.join(home, 'harmless/.env'))).json.results[0]).toMatchObject({ status: 'failed', fix: `Name the file as ${file}` });
    expect(asked).toEqual([]);
  });

  it('a long path keeps its end in the question, and more projects than fit are counted', () => {
    const at = (file: string, project = 'p') => ({ name: 'OPENAI_API_KEY', file, project, service: 'openai' });
    const long = `/Users/x/${'deep/'.repeat(60)}.env (checked by aquaman)/real/.env`;
    expect(projectKeyMessage({ action: 'move', items: [at(long)] })).toMatch(/…\S.*\.env \(checked by aquaman\)\/real\/\.env$/);
    expect(projectKeyMessage({ action: 'replace', items: Array.from({ length: 13 }, (_, n) => at(`/p${n}/.env`)) })).toMatch(/\/p9\/\.env\nand 3 more$/);
  });

  it('a file that is protected against changes is left as it is', async () => {
    const text = `OPENAI_API_KEY=${openaiKey()}\n`;
    const file = project('shop', text, '.env', 0o440);
    expect((await move(file)).json.results[0]).toMatchObject({ status: 'failed', code: 'file_not_written' });
    expect(read(file)).toBe(text);
    expect(await store.list('openai')).toEqual([]);
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['.env', 'package.json']);
  });

  it.runIf(process.platform === 'darwin')('what the system keeps beside the text of the file stays', async () => {
    const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
    execFileSync('/usr/bin/xattr', ['-w', 'com.example.note', 'kept', file]);
    expect((await move(file)).json.status).toBe('moved');
    expect(execFileSync('/usr/bin/xattr', ['-p', 'com.example.note', file], { encoding: 'utf-8' }).trim()).toBe('kept');
  });

  it('an address the person changed since stays when the key is put back', async () => {
    const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
    const id = (await move(file)).json.results[0].id;
    fs.writeFileSync(file, read(file).replace(/OPENAI_BASE_URL=.*/, 'OPENAI_BASE_URL=https://gateway.example.net/v1'));
    await post({ action: 'restore', ids: [id] });
    expect(read(file)).toMatch(/^OPENAI_API_KEY=sk-.*\nOPENAI_BASE_URL=https:\/\/gateway\.example\.net\/v1\n$/);
  });

  it('an address of another program on this machine stays when the key is put back', async () => {
    const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
    const id = (await move(file)).json.results[0].id;
    fs.writeFileSync(file, read(file).replace(/OPENAI_BASE_URL=.*/, 'OPENAI_BASE_URL=http://localhost:11434/v1'));
    await post({ action: 'restore', ids: [id] });
    expect(read(file)).toMatch(/\nOPENAI_BASE_URL=http:\/\/localhost:11434\/v1\n$/);
  });

  it('a new key is used at once by everything that had the old one, and a slip of the clipboard is not a key', async () => {
    const key = openaiKey();
    const files = [project('one', `OPENAI_API_KEY=${key}\n`), project('two', `OPENAI_API_KEY=${key}\n`)];
    const ids = [];
    for (const f of files) ids.push((await move(f)).json.results[0].id);
    asked = [];
    for (const slip of ['', 'short', 'two words here', 'line\nbreak-in-it', env(files[0]!, 'OPENAI_API_KEY')]) {
      answer = { outcome: 'entered', value: slip };
      expect((await post({ action: 'replace', id: ids[0] })).json.status).toBe('failed');
    }
    expect(asked[0]!.items.map((i) => i.project)).toEqual(['one', 'two']);
    const next = openaiKey();
    answer = { outcome: 'entered', value: `${next}\n` };
    expect((await post({ action: 'replace', id: ids[1] })).json).toMatchObject({ status: 'replaced', projects: ['one', 'two'] });
    for (const f of files) {
      await call('/openai/v1/models', env(f, 'OPENAI_API_KEY'));
      expect(upstream.getLastRequest()!.headers.authorization).toBe(`Bearer ${next}`);
    }
  });

  describe('only a plain .env file of this user is opened', () => {
    const files: Array<[string, () => string]> = [
      ['a file of another name', () => { const f = path.join(home, 'id_rsa'); fs.writeFileSync(f, `OPENAI_API_KEY=${openaiKey()}\n`); return f; }],
      ['a relative path', () => '.env'],
      ['a path with steps back', () => `${home}/a/../b/.env`],
      ['a link', () => { const t = project('t', `OPENAI_API_KEY=${openaiKey()}\n`); const f = path.join(home, '.env'); fs.symlinkSync(t, f); return f; }],
      ['a second name of another file', () => { const t = project('t', `OPENAI_API_KEY=${openaiKey()}\n`); const f = path.join(home, '.env'); fs.linkSync(t, f); return f; }],
      ['a folder', () => { const f = path.join(home, 'd/.env'); fs.mkdirSync(f, { recursive: true }); return f; }],
      ['a file that is not there', () => path.join(home, 'none/.env')],
      ['bytes that are not text', () => { const f = project('t', ''); fs.writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe, 10]), Buffer.from(`OPENAI_API_KEY=${openaiKey()}\n`)])); return f; }],
    ];
    it.each(files)('%s', async (_what, make) => {
      const file = make();
      expect((await move(file)).json).toMatchObject({ status: 'failed' });
      expect(asked).toEqual([]);
      expect(await store.list()).toEqual([]);
    });

    it.each([[null], [[]], [{}], [{ action: 'move' }], [{ action: 'move', items: [] }], [{ action: 'move', items: [null] }], [{ action: 'move', items: Array(11).fill({ file: '/x/.env', name: 'A' }) }], [{ action: 'x' }], [{ action: 'restore', ids: 'x' }], [{ action: 'restore', ids: [{}] }], [{ action: 'replace' }], [{ action: 'revoke', id: 7 }]])('a request that is not one: %j', async (body) => {
      const r = await post(body);
      expect([400, 404]).toContain(r.status);
      expect(asked).toEqual([]);
    });
  });

  it('with the listener off there is no address to give a program, so nothing is moved', async () => {
    await start({ loopback: false });
    const file = project('shop', `OPENAI_API_KEY=${openaiKey()}\n`);
    expect((await move(file)).json).toMatchObject({ status: 'failed', code: 'listener_off' });
    expect(read(file)).toContain('sk-');
  });

  describe('the keys of an agent host', () => {
    let kept: Record<string, string | undefined>;
    const names = ['HOME', 'HERMES_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH'];
    beforeEach(() => { kept = Object.fromEntries(names.map((n) => [n, process.env[n]])); for (const n of names) delete process.env[n]; process.env['HOME'] = home; });
    afterEach(() => { for (const n of names) { if (kept[n] === undefined) delete process.env[n]; else process.env[n] = kept[n]; } });
    const hermes = (text: string, profile = ''): string => {
      const dir = path.join(home, '.hermes', profile);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.env'), text, { mode: 0o600 });
      return path.join(dir, '.env');
    };
    const openclaw = (config: unknown): string => {
      fs.mkdirSync(path.join(home, '.openclaw'), { recursive: true });
      fs.writeFileSync(path.join(home, '.openclaw/openclaw.json'), typeof config === 'string' ? config : JSON.stringify(config), { mode: 0o600 });
      return path.join(home, '.openclaw/openclaw.json');
    };
    const take = (body: Record<string, unknown>) => post({ action: 'take', file: path.join(home, body['host'] === 'openclaw' ? '.openclaw/openclaw.json' : '.hermes/.env'), ...body });

    it('Hermes: the keys are stored after a yes, the file is only read, and nothing else in it is named', async () => {
      const [a, b] = [anthropicKey(), openaiKey()];
      const text = `ANTHROPIC_API_KEY=${a}\nOPENAI_API_KEY="${b}"\nMY_OTHER_TOKEN=${hex(40)}\n`;
      const file = hermes(text);
      const r = await take({ host: 'hermes' });
      expect(r.json).toMatchObject({ status: 'stored', results: [{ service: 'anthropic', status: 'stored' }, { service: 'openai', status: 'stored' }] });
      expect([await store.get('anthropic', 'api_key'), await store.get('openai', 'api_key')]).toEqual([a, b]);
      expect(read(file)).toBe(text);
      expect(asked[0]!.items.map((i) => [i.name, i.project, i.file])).toEqual([['ANTHROPIC_API_KEY', 'Hermes', file], ['OPENAI_API_KEY', 'Hermes', file]]);
      expect(r.body + JSON.stringify(log) + JSON.stringify(asked)).not.toMatch(new RegExp(`${a}|${b}|MY_OTHER_TOKEN`));
      // The host's token reaches the service from then on, without a restart.
      expect((await call('/openai/v1/models', LOOPBACK_TOKEN)).status).toBe(200);
    });

    it('OpenClaw: provider keys and the Telegram token, and nothing that is a reference already', async () => {
      const [a, t] = [anthropicKey(), `${'123456789'}:AA${hex(33)}`];
      openclaw({ models: { providers: { anthropic: { apiKey: a }, openai: { apiKey: { source: 'exec', provider: 'aquaman', id: 'openai/api_key' } } } }, channels: { telegram: { botToken: t }, discord: { token: hex(60) } } });
      expect((await take({ host: 'openclaw' })).json.results.map((r: any) => r.service)).toEqual(['anthropic', 'telegram']);
      expect(await store.get('telegram', 'bot_token')).toBe(t);
      expect(await store.get('discord', 'bot_token')).toBeNull();
    });

    it.each([['declined', 'declined'], ['timeout', 'pending']] as const)('%s: nothing is stored', async (outcome, status) => {
      hermes(`OPENAI_API_KEY=${openaiKey()}\n`);
      answer = { outcome };
      expect((await take({ host: 'hermes' })).json.status).toBe(status);
      expect(await store.list()).toEqual([]);
      expect((await call('/openai/v1/models', LOOPBACK_TOKEN)).status).toBe(404);
    });

    it('a key that changed while the question was open is not stored', async () => {
      const file = hermes(`OPENAI_API_KEY=${openaiKey()}\n`);
      answer = () => { fs.writeFileSync(file, `OPENAI_API_KEY=${openaiKey()}\n`); return { outcome: 'approved' }; };
      expect((await take({ host: 'hermes' })).json.results[0].code).toBe('file_changed');
      expect(await store.get('openai', 'api_key')).toBeNull();
    });

    it('another key in the vault is not replaced', async () => {
      const theirs = openaiKey();
      await store.set('openai', 'api_key', theirs);
      hermes(`OPENAI_API_KEY=${openaiKey()}\n`);
      expect((await take({ host: 'hermes' })).json.results[0].code).toBe('vault_has_other');
      expect(await store.get('openai', 'api_key')).toBe(theirs);
    });

    const nothing: Array<[string, () => void, Record<string, unknown>]> = [
      ['a placeholder and a reference to a variable', () => hermes('OPENAI_API_KEY=aqm_lb_0123456789abcdef\nANTHROPIC_API_KEY=${KEY_FROM_ELSEWHERE}\n'), { host: 'hermes' }],
      ['a link in place of the file', () => { const t = project('x', `OPENAI_API_KEY=${openaiKey()}\n`); fs.mkdirSync(path.join(home, '.hermes')); fs.symlinkSync(t, path.join(home, '.hermes/.env')); }, { host: 'hermes' }],
      ['a config with comments', () => openclaw(`{ // mine\n "models": { "providers": { "openai": { "apiKey": "${openaiKey()}" } } } }`), { host: 'openclaw' }],
      ['a provider with an address of the person\'s own', () => openclaw({ models: { providers: { openai: { apiKey: openaiKey(), baseUrl: 'https://api.openai.com.example.net/v1' } } } }), { host: 'openclaw' }],
      ['a Telegram channel with several accounts', () => openclaw({ channels: { telegram: { botToken: `${'123456789'}:AA${hex(33)}`, accounts: { a: {} } } } }), { host: 'openclaw' }],
      ['a profile that is a path', () => hermes(`OPENAI_API_KEY=${openaiKey()}\n`, 'profiles/x'), { host: 'hermes', profile: '../profiles/x' }],
      ['a host that is none', () => {}, { host: 'constructor' }],
      ['a Hermes provider with an address of the person\'s own', () => hermes(`OPENAI_API_KEY=${openaiKey()}\nOPENAI_BASE_URL=https://llm.example.net/v1\n`), { host: 'hermes' }],
      ['settings that are elsewhere for the caller', () => hermes(`OPENAI_API_KEY=${openaiKey()}\n`), { host: 'hermes', file: '/x/.env' }],
    ];
    it.each(nothing)('nobody is asked and nothing is stored: %s', async (_what, make, body) => {
      make();
      expect((await take(body)).json.status).not.toBe('stored');
      expect(asked).toEqual([]);
      expect(await store.list()).toEqual([]);
    });
  });
});
