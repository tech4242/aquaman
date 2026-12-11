/**
 * Conformance: a credential value is not handed out unless its audit entry
 * was written, and a log that cannot be written does not take the daemon
 * down.
 *
 * Three places hand a value out: `POST /broker/resolve` (which `aquaman get`
 * and `aquaman-coder exec` call), the OpenShell driver's Resolve, and the
 * response to a forwarded request. Each is tried with an audit sink that
 * fails, in process and against a real `aquaman daemon` whose audit directory
 * has been made read-only.
 *
 * NIST SP 800-53 AU-2 (event logging), AU-5 (response to audit logging
 * process failures); OWASP ASVS 5.0 V16.5.3 (no fail-open on errors).
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  createCredentialProxy,
  createBrokerScope,
  createServiceRegistry,
  type CredentialProxy,
  type RequestInfo,
} from 'aquaman-proxy';
import { AuditLogger, MemoryStore } from 'aquaman-core';
import { recordInAuditLog } from '../../packages/proxy/src/audit-record.js';
import { auditEntriesOf, chainFilesOf } from '../helpers/audit-log.js';
import { createOpenShellDriverCore, type DriverAccessEvent } from '../../packages/proxy/src/openshell/credential-driver.js';
import { auditDriverAccess } from '../../packages/proxy/src/openshell/integration.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';
import { createSandbox, startDaemon, udsGet, T, PASSWORD, type Sandbox } from '../e2e/cov-cli-core-helpers.js';
import { approveRefsInFile } from '../helpers/approve-ref.js';

const SECRET = 'ghp_real_vault_value_0123456789abcdef';

describe('audit failure: in process', () => {
  let proxy: CredentialProxy | undefined;
  let socketPath = '';
  let upstream: http.Server | undefined;
  let upstreamHits = 0;
  let failing = true;
  /** The log takes the entry written before a request is sent and fails from then on. */
  let failingAfterIntent = false;
  let recorded: RequestInfo[] = [];

  beforeEach(() => {
    failing = true;
    failingAfterIntent = false;
    recorded = [];
    upstreamHits = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (proxy?.isRunning()) await proxy.stop();
    proxy = undefined;
    if (socketPath) cleanupSocket(socketPath);
    if (upstream) await new Promise<void>((resolve) => upstream!.close(() => resolve()));
    upstream = undefined;
  });

  /** How the audit sink fails: the way a full disk does (a rejected promise), or by throwing. */
  type Failure = 'rejects' | 'throws';

  async function start(failure: Failure): Promise<void> {
    upstream = http.createServer((req, res) => {
      upstreamHits++;
      res.setHeader('x-upstream', 'yes');
      res.end(`upstream body for ${req.url}`);
    });
    const port = await new Promise<number>((resolve) => {
      upstream!.listen(0, '127.0.0.1', () => resolve((upstream!.address() as net.AddressInfo).port));
    });
    const registry = createServiceRegistry();
    registry.override('github', { upstream: `http://127.0.0.1:${port}` });
    // An OAuth service whose token endpoint is the same stand-in: the exchange is a request that carries the client secret.
    registry.override('feishu', {
      upstream: `http://127.0.0.1:${port}`,
      oauthConfig: { tokenUrl: `http://127.0.0.1:${port}/token`, clientIdKey: 'app_id', clientSecretKey: 'app_secret' },
    });
    const store = new MemoryStore();
    await store.set('github', 'token', SECRET);
    await store.set('feishu', 'app_id', 'cli_app');
    await store.set('feishu', 'app_secret', SECRET);
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    socketPath = tmpSocketPath();
    proxy = createCredentialProxy({
      socketPath,
      store,
      serviceRegistry: registry,
      allowedServices: ['github', 'feishu'],
      broker: { ...scope, check: (service, key, caller) => (service === 'github' && key === 'token' ? ({ allowed: true } as const) : scope.check(service, key, caller)) },
      policyConfig: { github: { defaultAction: 'allow', rules: [{ method: 'DELETE', path: '/**', action: 'deny' }] } },
      onRequest: (info) => {
        if (!failing || (failingAfterIntent && info.phase === 'intent')) { recorded.push(info); return undefined; }
        const err = Object.assign(new Error("EACCES: permission denied, mkdir 'chains'"), { code: 'EACCES' });
        if (failure === 'throws') throw err;
        return Promise.reject(err);
      },
    });
    await proxy.start();
  }

  const resolveRef = () =>
    udsFetch(socketPath, '/broker/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service: 'github', key: 'token' }) });

  for (const failure of ['rejects', 'throws'] as Failure[]) {
    describe(`the audit sink ${failure}`, () => {
      it('/broker/resolve returns an error with a fix and no value', async () => {
        await start(failure);
        const res = await resolveRef();
        expect(res.status).toBe(500);
        expect(res.body).not.toContain(SECRET);
        const body = JSON.parse(res.body);
        expect(body).toEqual({
          error: 'The audit log could not be written, so github/token was not handed out',
          fix: 'Check that the audit directory (~/.aquaman/audit by default) is writable and the disk is not full. Run: aquaman doctor',
          code: 'audit_unavailable',
        });
        expect(body).not.toHaveProperty('value');
      });

      it('a forwarded request is not sent: the entry that says it is about to be could not be written', async () => {
        await start(failure);
        const res = await udsFetch(socketPath, '/github/user');
        expect(res.status).toBe(500);
        expect(JSON.parse(res.body)).toEqual({
          error: 'The audit log could not be written, so the request was not sent',
          fix: 'Check that the audit directory (~/.aquaman/audit by default) is writable and the disk is not full. Run: aquaman doctor',
          code: 'audit_unavailable',
        });
        expect(res.body).not.toContain('upstream body');
        expect(res.headers['x-upstream']).toBeUndefined();
        expect(upstreamHits).toBe(0);
      });

      it('an OAuth service does not send its client secret to the token endpoint either', async () => {
        await start(failure);
        const res = await udsFetch(socketPath, '/feishu/open-apis/x');
        expect(res.status).toBe(500);
        expect(JSON.parse(res.body).code).toBe('audit_unavailable');
        expect(upstreamHits).toBe(0);
      });

      it('a log that fails after the request was sent withholds the response, and the entry already written says it was sent', async () => {
        failingAfterIntent = true;
        await start(failure);
        const res = await udsFetch(socketPath, '/github/user');
        expect(res.status).toBe(500);
        expect(JSON.parse(res.body)).toEqual({
          error: 'The audit log could not be written, so the response was withheld',
          fix: 'Check that the audit directory (~/.aquaman/audit by default) is writable and the disk is not full. Run: aquaman doctor',
          code: 'audit_unavailable',
        });
        expect(res.body).not.toContain('upstream body');
        expect(res.headers['x-upstream']).toBeUndefined();
        expect(upstreamHits).toBe(1);
        expect(recorded.map((r) => `${r.method} ${r.phase}`)).toEqual(['GET intent']);
      });

      it('refusals still answer as refusals, and the proxy keeps serving', async () => {
        await start(failure);
        expect((await udsFetch(socketPath, '/github/repos/x', { method: 'DELETE' })).status).toBe(403);
        const undeclared = await udsFetch(socketPath, '/broker/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service: 'github', key: 'other' }) });
        expect(undeclared.status).toBe(404);
        expect((await resolveRef()).status).toBe(500);
        expect((await udsFetch(socketPath, '/_health')).status).toBe(200);
        expect(upstreamHits).toBe(0);
      });

      it('once the log can be written again, the same calls succeed and are recorded', async () => {
        await start(failure);
        expect((await resolveRef()).status).toBe(500);
        failing = false;
        const res = await resolveRef();
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body).value).toBe(SECRET);
        const forwarded = await udsFetch(socketPath, '/github/user');
        expect(forwarded.status).toBe(200);
        expect(forwarded.body).toBe('upstream body for /user');
        expect(recorded.map((r) => `${r.method} ${r.phase ?? 'once'} ${r.statusCode ?? 'unsent'}`)).toEqual(['BROKER once 200', 'GET intent unsent', 'GET outcome 200']);
      });

      it('the failure is reported on stderr, naming what could not be recorded', async () => {
        await start(failure);
        await resolveRef();
        expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^AUDIT FAILURE: could not record BROKER github \(\/broker\/resolve\): EACCES/));
      });
    });
  }

  it('the value is written to the response only after the audit entry: a slow sink delays the answer', async () => {
    const order: string[] = [];
    const store = new MemoryStore();
    await store.set('github', 'token', SECRET);
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    socketPath = tmpSocketPath();
    proxy = createCredentialProxy({
      socketPath,
      store,
      allowedServices: [],
      broker: { ...scope, check: () => ({ allowed: true } as const) },
      onRequest: async () => {
        await new Promise((r) => setTimeout(r, 150));
        order.push('audit written');
      },
    });
    await proxy.start();
    const res = await resolveRef();
    order.push('response received');
    expect(res.status).toBe(200);
    expect(order).toEqual(['audit written', 'response received']);
  });

  /** A proxy that records through the real glue (`recordInAuditLog`) into a real log in `logDir`. */
  async function startWithLog(audit: AuditLogger): Promise<void> {
    const store = new MemoryStore();
    await store.set('github', 'token', SECRET);
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    socketPath = tmpSocketPath();
    proxy = createCredentialProxy({
      socketPath,
      store,
      allowedServices: [],
      broker: { ...scope, check: () => ({ allowed: true } as const) },
      onRequest: (info) => recordInAuditLog(audit, info),
    });
    await proxy.start();
  }
  const reader = (logDir: string) => new AuditLogger({ logDir, readOnly: true });

  it('a log whose directory cannot be written: no value is handed out, nothing is left on disk, and the call succeeds once it can be', async () => {
    const sb = createSandbox();
    const logDir = path.join(sb.root, 'audit');
    try {
      fs.mkdirSync(logDir, { mode: 0o500 });
      await startWithLog(new AuditLogger({ logDir }));

      const refused = await resolveRef();
      expect(refused.status).toBe(500);
      expect(refused.body).not.toContain(SECRET);
      expect(JSON.parse(refused.body)).toMatchObject({ code: 'audit_unavailable', fix: expect.stringContaining('aquaman doctor') });
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^AUDIT FAILURE: could not record BROKER github \(\/broker\/resolve\): EACCES/));
      expect(fs.readdirSync(logDir)).toEqual([]);
      expect((await udsFetch(socketPath, '/_health')).status).toBe(200);

      fs.chmodSync(logDir, 0o700);
      const res = await resolveRef();
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).value).toBe(SECRET);
      expect(await reader(logDir).verifyChain()).toMatchObject({ valid: true, entries: 1 });
      expect(auditEntriesOf(logDir).map((e) => `${e.data.operation} ${e.data.success}`)).toEqual(['read true']);
    } finally {
      fs.chmodSync(logDir, 0o700);
      await sb.cleanup();
    }
  });

  it('a chain that cannot be begun because a full file ended the last one: the value that waited on the entry is not handed out', async () => {
    const sb = createSandbox();
    const logDir = path.join(sb.root, 'audit');
    try {
      // Every entry fills its file, so every entry has to make a file of its own.
      await startWithLog(new AuditLogger({ logDir, maxLogSizeBytes: 1, maxArchives: 0 }));
      expect((await resolveRef()).status).toBe(200);
      expect(chainFilesOf(logDir)).toHaveLength(1);

      fs.chmodSync(path.join(logDir, 'chains'), 0o500);
      const refused = await resolveRef();
      expect(refused.status).toBe(500);
      expect(refused.body).not.toContain(SECRET);
      expect(JSON.parse(refused.body).code).toBe('audit_unavailable');
      expect(chainFilesOf(logDir)).toHaveLength(1);

      fs.chmodSync(path.join(logDir, 'chains'), 0o700);
      const res = await resolveRef();
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).value).toBe(SECRET);
      expect(await reader(logDir).verifyChain()).toMatchObject({ valid: true, entries: 2 });
    } finally {
      if (fs.existsSync(path.join(logDir, 'chains'))) fs.chmodSync(path.join(logDir, 'chains'), 0o700);
      await sb.cleanup();
    }
  });

  it('an entry that could not be flushed to the disk: no value is handed out on the strength of it, the line is in the file all the same, and the log still verifies', async () => {
    const sb = createSandbox();
    try {
      const logDir = path.join(sb.root, 'audit');
      let diskFails = false;
      const flushed: number[] = [];
      const audit = new AuditLogger({
        logDir,
        flush: (fd) => {
          if (diskFails) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
          flushed.push(fd);
        },
      });
      await startWithLog(audit);
      const ok = await resolveRef();
      expect(ok.status).toBe(200);
      // The entry a value is handed out on is flushed before the answer.
      expect(flushed).toHaveLength(1);

      diskFails = true;
      const refused = await resolveRef();
      expect(refused.status).toBe(500);
      expect(refused.body).not.toContain(SECRET);
      expect(JSON.parse(refused.body)).toMatchObject({ code: 'audit_unavailable', fix: expect.stringContaining('aquaman doctor') });
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^AUDIT FAILURE: could not record BROKER github \(\/broker\/resolve\): EIO/));
      expect(auditEntriesOf(logDir)).toHaveLength(2);

      // A refusal hands nothing out, so nothing waits on its entry: it is not flushed, and it is still an answer.
      const undeclared = await udsFetch(socketPath, '/broker/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service: 'aquaman_internal', key: 'audit_anchor' }) });
      expect(undeclared.status).toBe(404);

      diskFails = false;
      const res = await resolveRef();
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).value).toBe(SECRET);
      expect(flushed).toHaveLength(2);
      const check = await reader(logDir).verifyChain();
      expect(check.valid).toBe(true);
      expect(check.chains).toHaveLength(1);
    } finally {
      await sb.cleanup();
    }
  });

  it('a chain file deleted under the proxy: the next value is handed out only with its entry on disk, in a new chain', async () => {
    const sb = createSandbox();
    try {
      const logDir = path.join(sb.root, 'audit');
      await startWithLog(new AuditLogger({ logDir }));
      expect((await resolveRef()).status).toBe(200);
      const [first] = chainFilesOf(logDir);
      fs.rmSync(first);

      const res = await resolveRef();
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).value).toBe(SECRET);
      const files = chainFilesOf(logDir);
      expect(files).toHaveLength(1);
      expect(files[0]).not.toBe(first);
      expect(auditEntriesOf(logDir).map((e) => `${e.seq} ${e.data.operation} ${e.data.success}`)).toEqual(['1 read true']);
      // Said once, and not as a failed write: the entry was written.
      const said = vi.mocked(console.error).mock.calls.map((c) => String(c[0]));
      expect(said.filter((line) => line.includes('no longer in the audit directory'))).toHaveLength(1);
      expect(said.some((line) => line.startsWith('AUDIT FAILURE'))).toBe(false);
    } finally {
      await sb.cleanup();
    }
  });
});

describe('audit failure: the OpenShell driver', () => {
  const handle = { driver: 'aquaman', handle: 'aquaman://github/token' };

  async function driver(onAccess: (event: DriverAccessEvent) => unknown) {
    const store = new MemoryStore();
    await store.set('github', 'token', SECRET);
    const scope = createBrokerScope({ configPath: '/nonexistent/config.yaml', projectsPath: '/nonexistent/projects.yaml' });
    return createOpenShellDriverCore({
      store,
      scope: { ...scope, check: () => ({ allowed: true } as const) },
      version: 'test',
      onAccess,
    });
  }

  it('Resolve returns no value when the audit entry cannot be written, and says how to fix it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const onAccess of [() => Promise.reject(new Error('ENOSPC: no space left on device')), () => { throw new Error('ENOSPC: no space left on device'); }]) {
        const core = await driver(onAccess);
        const attempt = core.resolve([{ request_id: 'r1', handle }]);
        await expect(attempt).rejects.toMatchObject({
          code: 'internal',
          message: 'aquaman: the audit log could not be written, so aquaman://github/token was not resolved. Fix: check that the audit directory (~/.aquaman/audit by default) is writable and the disk is not full, then run: aquaman doctor',
        });
      }
    } finally {
      errors.mockRestore();
    }
  });

  it('with a real audit log behind it: no value while the log cannot be written or flushed, and the value once the entry is on disk', async () => {
    const sb = createSandbox();
    const logDir = path.join(sb.root, 'audit');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let diskFails = false;
      const audit = new AuditLogger({ logDir, flush: () => { if (diskFails) throw new Error('EIO: i/o error, fsync'); } });
      await audit.initialize();
      const core = await driver((event) => auditDriverAccess(audit, event));

      // A directory nothing can be made in.
      fs.mkdirSync(logDir, { mode: 0o500 });
      await expect(core.resolve([{ request_id: 'r1', handle }])).rejects.toThrow(/audit log could not be written/);
      expect(fs.readdirSync(logDir)).toEqual([]);
      fs.chmodSync(logDir, 0o700);

      expect(await core.resolve([{ request_id: 'r2', handle }])).toEqual([{ request_id: 'r2', value: SECRET }]);
      expect(auditEntriesOf(logDir).map((e) => `${e.agentId} ${e.data.operation} ${e.data.success}`)).toEqual(['openshell read true']);

      // The same driver, the same log, on a disk that does not take the flush.
      diskFails = true;
      await expect(core.resolve([{ request_id: 'r3', handle }])).rejects.toMatchObject({ code: 'internal', message: expect.stringContaining('was not resolved') });
      diskFails = false;
      expect(await core.resolve([{ request_id: 'r4', handle }])).toEqual([{ request_id: 'r4', value: SECRET }]);
      expect((await new AuditLogger({ logDir, readOnly: true }).verifyChain()).valid).toBe(true);
    } finally {
      if (fs.existsSync(logDir)) fs.chmodSync(logDir, 0o700);
      errors.mockRestore();
      await sb.cleanup();
    }
  });
});

describe('audit failure: a real daemon whose audit directory is read-only', () => {
  let sb: Sandbox;
  const auditDir = () => path.join(sb.config, 'audit');
  const writable = () => {
    for (const dir of [auditDir(), path.join(auditDir(), 'chains')]) if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
  };
  beforeEach(() => {
    sb = createSandbox();
    sb.writeConfig('credentials:\n  backend: encrypted-file\n  proxiedServices: [anthropic, github]\n');
  });
  afterEach(async () => {
    // Writable again, or the sandbox cannot be removed.
    writable();
    await sb.cleanup();
  });

  function resolveRef(): Promise<{ status: number; body: string }> {
    const payload = JSON.stringify({ service: 'github', key: 'token' });
    return new Promise((resolve, reject) => {
      const req = http.request(
        { socketPath: sb.socket, path: '/broker/resolve', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } },
        (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  it('resolve and `aquaman get` are refused with a fix, nothing is logged or leaked, and the daemon survives', async () => {
    expect((await sb.run(['credentials', 'add', 'github', 'token', '--backend', 'encrypted-file'], { input: `${SECRET}\n` })).code).toBe(0);
    expect((await sb.run(['broker', 'allow', 'aquaman://github/token'])).code).toBe(0);
    await approveRefsInFile(sb.config, PASSWORD, 'github/token');

    // Read-only before the daemon has written anything, as after a permissions
    // mistake: the file its first entry needs cannot be made. A full disk
    // fails the same step.
    fs.mkdirSync(auditDir(), { recursive: true });
    fs.chmodSync(auditDir(), 0o500);
    const { child, output } = await startDaemon(sb);

    // The pid file is for its owner only.
    expect(fs.statSync(path.join(sb.config, 'daemon.pid')).mode & 0o777).toBe(0o600);

    const reads = () => auditEntriesOf(auditDir()).filter((e) => e.data.service === 'github' && e.data.operation === 'read' && e.data.success).length;

    const refused = await resolveRef();
    expect(refused.status).toBe(500);
    expect(refused.body).not.toContain(SECRET);
    expect(JSON.parse(refused.body)).toMatchObject({ code: 'audit_unavailable', fix: expect.stringContaining('aquaman doctor') });

    const got = await sb.run(['get', 'aquaman://github/token']);
    expect(got.code).not.toBe(0);
    expect(got.stdout).not.toContain(SECRET);
    expect(got.stderr).toContain('Error: The audit log could not be written, so github/token was not handed out');
    expect(got.stderr).toContain('Fix: Check that the audit directory');

    expect(fs.readdirSync(auditDir())).toEqual([]);

    // Still running, still answering, and it said so loudly.
    expect(child.exitCode).toBeNull();
    expect((await udsGet(sb.socket, '/_health')).status).toBe(200);
    expect(output()).toContain('AUDIT FAILURE: could not record BROKER github');

    // Writable again: the next read is served and recorded.
    writable();
    const again = await resolveRef();
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body).value).toBe(SECRET);
    expect(reads()).toBe(1);
    expect(chainFilesOf(auditDir())).toHaveLength(1);
    expect(fs.statSync(chainFilesOf(auditDir())[0]).mode & 0o777).toBe(0o600);

    // The daemon holds its chain's file open, so a directory that is made
    // read-only now does not stop the log: the value is handed out, and its
    // entry is on disk.
    fs.chmodSync(path.join(auditDir(), 'chains'), 0o500);
    fs.chmodSync(auditDir(), 0o500);
    const held = await resolveRef();
    expect(held.status).toBe(200);
    expect(reads()).toBe(2);
    expect(child.exitCode).toBeNull();
    writable();

    const verified = await sb.run(['audit', 'verify', '--chain-only']);
    expect(verified.code).toBe(0);
    expect(verified.stdout).toContain('Chains: 1');
  }, T * 3);
});
