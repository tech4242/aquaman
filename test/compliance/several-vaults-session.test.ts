/**
 * Conformance: Bitwarden as an added vault, with the real stores. Its session
 * reaches it through `aquaman unlock`, its lock is its own, and the main
 * vault's keys go on while it is locked.
 *
 * `bw` is the stand-in from test/helpers/fake-bw.ts. The real CLI is never run.
 * NIST SP 800-53 IA-5, AC-3, SC-28.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const cp = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock('../../packages/proxy/src/core/credentials/vault-cli.js', async (original) =>
  (await import('../../test/helpers/tool-runner.js')).withScriptedRunner(original));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawnSync: cp.spawnSync }));

import { createCredentialProxy, createServiceRegistry, ServiceRegistry, type CredentialProxy } from 'aquaman-proxy';
import { createCredentialStore, wrapWithCache, type CredentialStore } from 'aquaman-core';
import { VAULT_UNLOCK_PATH, VAULT_LOCK_PATH } from '../../packages/proxy/src/vault-session.js';
import { createFakeBw, fakeSession, type FakeBw } from '../helpers/fake-bw.js';
import { tmpSocketPath, cleanupSocket, udsFetch } from '../helpers/uds-proxy.js';

const SESSION = fakeSession('a-person-unlocked-this');

describe('Bitwarden beside another vault', () => {
  let bw: FakeBw, dir: string, store: CredentialStore, proxy: CredentialProxy, socketPath: string;
  const open = async (): Promise<CredentialStore> => wrapWithCache(await createCredentialStore({ backend: 'encrypted-file', encryptionPassword: 'a-test-password-of-some-length', serving: true, services: ServiceRegistry.getBuiltinServiceNames(), cacheTtl: () => 900 }), 0);
  beforeEach(async () => {
    vi.stubEnv('BW_SESSION', undefined);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-sv-'));
    vi.stubEnv('AQUAMAN_CONFIG_DIR', dir);
    bw = createFakeBw({ dataFile: true });
    cp.spawnSync.mockReset();
    cp.spawnSync.mockImplementation(bw.spawnSync);
    bw.state.items.set('aquaman::github::token', 'made-up-github');
    store = await open();
    await store.set('anthropic', 'api_key', 'made-up-anthropic');
    socketPath = tmpSocketPath();
    proxy = createCredentialProxy({ socketPath, store, serviceRegistry: createServiceRegistry({ configPath: '/nonexistent' }), allowedServices: [], onRequest: () => {} });
    await proxy.start();
  });
  afterEach(async () => { await proxy.stop(); cleanupSocket(socketPath); fs.rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); });
  const post = (where: string, body: unknown) => udsFetch(socketPath, where, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.status);
  const health = async (): Promise<string | undefined> => JSON.parse((await udsFetch(socketPath, '/_health', {})).body).vault;

  it('added while locked, it is unlocked by `aquaman unlock` and its keys are found then', async () => {
    expect(await health()).toBeUndefined();
    await store.vaults!.add('bitwarden');
    await vi.waitFor(async () => expect(await health()).toBe('locked'));
    expect(await store.get('github', 'token')).toBe(null);
    expect(await post(VAULT_UNLOCK_PATH, { session: fakeSession('nobody-unlocked-this') })).toBe(403);
    bw.unlockElsewhere(SESSION);
    expect(await post(VAULT_UNLOCK_PATH, { session: SESSION })).toBe(200);
    await vi.waitFor(async () => expect(await store.get('github', 'token')).toBe('made-up-github'));
    expect(await health()).toBe('unlocked');
  });

  it('locked again, its keys are refused as locked, and the others are answered', async () => {
    bw.unlockElsewhere(SESSION);
    await store.vaults!.add('bitwarden');
    await post(VAULT_UNLOCK_PATH, { session: SESSION });
    await vi.waitFor(async () => expect(await store.get('github', 'token')).toBe('made-up-github'));
    expect(await post(VAULT_LOCK_PATH, {})).toBe(200);
    await expect(store.get('github', 'token')).rejects.toMatchObject({ code: 'vault_locked' });
    expect(await store.get('anthropic', 'api_key')).toBe('made-up-anthropic');
  });

  it('new keys go there, survive a restart, and nothing of them is in the main vault', async () => {
    vi.stubEnv('BW_SESSION', SESSION);
    bw.unlockElsewhere(SESSION);
    await store.vaults!.add('bitwarden');
    await store.vaults!.use('bitwarden');
    await store.set('stripe', 'secret_key', 'made-up-stripe');
    expect(bw.state.items.get('aquaman::stripe::secret_key')).toBe('made-up-stripe');
    const again = await open();
    expect([await again.get('stripe', 'secret_key'), await again.get('github', 'token'), await again.get('anthropic', 'api_key')]).toEqual(['made-up-stripe', 'made-up-github', 'made-up-anthropic']);
    fs.rmSync(path.join(dir, 'vaults.json'));
    expect(await (await open()).get('stripe', 'secret_key')).toBe(null);
    // The names are in a file for display; no value is.
    expect(fs.readdirSync(dir).some((f) => fs.statSync(path.join(dir, f)).isFile() && fs.readFileSync(path.join(dir, f), 'utf-8').includes('made-up'))).toBe(false);
  });
});
