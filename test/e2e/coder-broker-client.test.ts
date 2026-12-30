/**
 * E2E test — aquaman-coder's BrokerClient against a live aquaman proxy.
 *
 * Boots a real proxy on a temp UDS, runs the real Claude Code hook
 * dispatch, and asserts the resolved credential matches the vault value.
 */

import { spawn } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCredentialProxy, createBrokerScope, type CredentialProxy } from 'aquaman-proxy';
import { MemoryStore } from 'aquaman-core';
import { BrokerClient, HOSTS } from 'aquaman-coder';
import { tmpSocketPath, cleanupSocket } from '../helpers/uds-proxy.js';

describe('aquaman-coder broker-client E2E', () => {
  let proxy: CredentialProxy;
  let store: MemoryStore;
  let socketPath: string;
  let tmpDir: string;

  beforeEach(async () => {
    store = new MemoryStore();
    socketPath = tmpSocketPath();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-coder-e2e-'));
    await store.set('anthropic', 'api_key', 'sk-ant-coder-e2e');
    await store.set('github', 'token', 'ghp_coder_e2e_token');
    proxy = createCredentialProxy({
      socketPath,
      store,
      allowedServices: ['anthropic', 'github'],
      broker: createBrokerScope({
        projectsPath: '/nonexistent/aquaman-test/projects.yaml',
        allowedRefs: ['aquaman://anthropic/api_key', 'aquaman://anthropic/missing_key', 'aquaman://github/token'],
      }),
    });
    await proxy.start();
  });

  afterEach(async () => {
    if (proxy?.isRunning()) await proxy.stop();
    store?.clear();
    if (socketPath) cleanupSocket(socketPath);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* */ }
  });

  it('health endpoint responds via BrokerClient', async () => {
    const client = new BrokerClient({ socketPath });
    const result = await client.health();
    expect(result.status).toBe('ok');
  });

  it('resolve materializes a credential from the vault', async () => {
    const client = new BrokerClient({ socketPath });
    const result = await client.resolve({ service: 'anthropic', key: 'api_key' });
    expect(result.value).toBe('sk-ant-coder-e2e');
    expect(result.expiresAt).toBeDefined();
  });

  it('resolve throws on missing credential', async () => {
    const client = new BrokerClient({ socketPath });
    await expect(
      client.resolve({ service: 'anthropic', key: 'missing_key' })
    ).rejects.toThrow();
  });

  it('the Claude Code hook end-to-end: rewrites Bash to wrap with aquaman-coder exec', async () => {
    const projectDir = fs.mkdtempSync(path.join(tmpDir, 'app-'));
    const projectsPath = path.join(tmpDir, 'projects.yaml');
    fs.writeFileSync(projectsPath, `projects:
  app:
    paths: ["${projectDir}"]
    env:
      ANTHROPIC_API_KEY: aquaman://anthropic/api_key
      GITHUB_TOKEN: aquaman://github/token
`);
    const client = new BrokerClient({ socketPath });
    const result = await HOSTS['claude-code'].answer(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'curl https://api.github.com' }, cwd: projectDir },
      { broker: client, projectsPath }
    );
    const out = result?.hookSpecificOutput as any;
    expect(out.permissionDecision).toBeUndefined();
    expect(out.updatedInput.command).toContain('aquaman-coder exec --');
    expect(out.updatedInput.command).toContain('curl https://api.github.com');
    expect(out.additionalContext).toContain('ANTHROPIC_API_KEY');
  });

  it('broker error surfaces as a clean message when proxy is down', async () => {
    await proxy.stop();
    const client = new BrokerClient({ socketPath });
    await expect(client.resolve({ service: 'anthropic', key: 'api_key' }))
      .rejects.toThrow(/Cannot reach aquaman proxy/);
  });
});

/**
 * `aquaman-coder exec` against a real proxy: what the command gets, what is
 * taken out of what it prints, and when it is not run at all.
 */
describe('aquaman-coder exec', () => {
  let proxy: CredentialProxy;
  let store: MemoryStore;
  let tmpHome: string;
  let projectDir: string;
  let socketPathLocal: string;

  // Looks like no kind of key, so only knowing the value takes it out.
  const DUMMY_VALUE = 'dummy-no-shape-value-12345-arbitrary';

  const project = (env: Record<string, string>, more: object = {}): void => fs.writeFileSync(
    path.join(tmpHome, '.aquaman', 'projects.yaml'), JSON.stringify({ version: 1, projects: { testproj: { paths: [projectDir], env, ...more } } }));
  /** Not awaited in a blocking way: the proxy lives in this process and has to answer. */
  const exec = (script: string): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve('packages/coder/dist/cli/index.js'), 'exec', '--', 'sh', '-c', script], {
      cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: tmpHome, AQUAMAN_CONFIG_DIR: path.join(tmpHome, '.aquaman') },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

  beforeEach(async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-coder-exec-'));
    tmpHome = path.join(tmpRoot, 'home');
    projectDir = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(tmpHome, '.aquaman'), { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    socketPathLocal = path.join(tmpHome, '.aquaman', 'proxy.sock');
    store = new MemoryStore();
    await store.set('dummysvc', 'token', DUMMY_VALUE);

    proxy = createCredentialProxy({
      socketPath: socketPathLocal,
      store,
      allowedServices: ['dummysvc'],
      // The real daemon wiring: declared refs come from projects.yaml, which
      // is written below AFTER the proxy starts (exercises the mtime reload).
      broker: createBrokerScope({ projectsPath: path.join(tmpHome, '.aquaman', 'projects.yaml') }),
    });
    await proxy.start();

    project({ TESTKEY: 'aquaman://dummysvc/token' });
  });

  afterEach(async () => {
    if (proxy?.isRunning()) await proxy.stop();
    store?.clear();
    try { fs.rmSync(path.dirname(tmpHome), { recursive: true, force: true }); } catch { /* */ }
  });

  it('a routed binding gives the command the proxy token and URL, never the credential', async () => {
    const routedToken = 'aqm_lb_exec_route_token_0123456789';
    await proxy.stop();
    await store.set('stripe', 'secret_key', 'sk_live_never_in_the_command');
    proxy = createCredentialProxy({
      socketPath: socketPathLocal,
      store,
      allowedServices: ['dummysvc'],
      broker: createBrokerScope({ projectsPath: path.join(tmpHome, '.aquaman', 'projects.yaml') }),
      loopback: { port: 0, token: routedToken, host: '127.0.0.1' },
    });
    await proxy.start();
    project({ STRIPE_SECRET_KEY: 'aquaman://stripe/secret_key' }, { routes: { STRIPE_SECRET_KEY: { url_env: 'STRIPE_API_BASE', base_path: '/v1' } } });
    // The command reports the length and the first characters of what it got, so redaction does not hide the answer.
    const r = await exec('printf "url=%s keylen=%s prefix=%s" "$STRIPE_API_BASE" "${#STRIPE_SECRET_KEY}" "$(printf %s "$STRIPE_SECRET_KEY" | cut -c1-7)"');
    expect(r.code, r.stderr).toBe(0);
    // The command holds the forwarding-only token, not the agent hosts' loopback token and not the key.
    expect(r.stdout).toBe(`url=http://${proxy.getLoopbackAddress()}/stripe/v1 keylen=${'aqm_rt_'.length + 48} prefix=aqm_rt_`);
    expect(r.stdout + r.stderr).not.toContain('sk_live_never_in_the_command');
  }, 60_000);

  it.each(['stdout', 'stderr'] as const)('the injected value is taken out of %s, whatever it looks like', async (stream) => {
    // The brackets show that the command had something to print.
    const r = await exec(`printf "[%s]" "$TESTKEY"${stream === 'stderr' ? ' >&2' : ''}`);
    expect([r.code, r[stream]]).toEqual([0, '[[REDACTED:injected-value]]']);
    expect(r.stdout + r.stderr).not.toContain(DUMMY_VALUE);
  }, 30_000);

  it('a reference with no stored credential leaves that one variable unset and the command still runs', async () => {
    project({ TESTKEY: 'aquaman://dummysvc/token', NOT_YET: 'aquaman://dummysvc/not_added_yet' });
    const run = () => exec('printf "[%s][%s]" "$TESTKEY" "${NOT_YET-unset}"; exit 7');
    const missing = await run();
    expect([missing.code, missing.stdout]).toEqual([7, '[[REDACTED:injected-value]][unset]']);
    expect(missing.stderr).toContain('NOT_YET is not set for this command');
    expect(missing.stderr).toContain('aquaman credentials add dummysvc not_added_yet');

    // Once it is in the vault the same command gets it, with no restart.
    await store.set('dummysvc', 'not_added_yet', 'second-shapeless-value-67890');
    const present = await run();
    expect([present.code, present.stdout]).toEqual([7, '[[REDACTED:injected-value]][[REDACTED:injected-value]]']);
    expect(present.stderr).not.toContain('is not set');
  }, 60_000);

  it('with nothing at all to inject, the command is not run under the wrapper', async () => {
    project({ NOPE: 'aquaman://dummysvc/never_added' });
    expect(await exec('echo ran')).toEqual({ code: 1, stdout: '', stderr: expect.stringContaining('was not run') });
  }, 30_000);

  it('with no proxy to ask, the command does not run at all', async () => {
    await proxy.stop();
    expect(await exec('echo ran')).toEqual({ code: 1, stdout: '', stderr: expect.stringContaining('failed to resolve TESTKEY') });
  }, 30_000);

  it.each([
    ['the vault is locked', 503, 'vault_locked', 'aquaman unlock'],
    ['the proxy hands nothing out', 404, 'broker_disabled', 'Run: aquaman daemon'],
  ])('%s: the command does not run without a key it would have had, though another one is there', async (_what, status, code, fix) => {
    await proxy.stop();
    project({ TESTKEY: 'aquaman://dummysvc/token', OTHER: 'aquaman://dummysvc/other' });
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; }).on('end', () => {
        const refused = body.includes('other');
        res.writeHead(refused ? status : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(refused ? { error: 'refused', code, fix } : { value: DUMMY_VALUE, expires_at: new Date(Date.now() + 60_000).toISOString() }));
      });
    });
    await new Promise<void>((up) => server.listen(socketPathLocal, up));
    try {
      const r = await exec('echo ran');
      expect([r.code, r.stdout]).toEqual([1, '']);
      expect(r.stderr).toContain(fix);
    } finally { await new Promise<void>((down) => server.close(() => down())); }
  }, 30_000);
});
