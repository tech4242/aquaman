/**
 * What the daemon records once a person agreed, in its dialog, to a reference
 * being handed out: done here by the test, on a store over the same vault,
 * because a test never raises that dialog on a child daemon.
 */
import type { CredentialStore } from 'aquaman-core';
import { RefApprovals } from '../../packages/proxy/src/core/credentials/ref-approvals.js';
import { EncryptedFileStore } from '../../packages/proxy/src/core/credentials/store.js';
import * as path from 'node:path';

export async function approveRefs(store: CredentialStore, ...refs: string[]): Promise<void> {
  const approvals = new RefApprovals(store);
  for (const ref of refs) {
    const m = /^(?:aquaman:\/\/)?([^/]+)\/(.+)$/.exec(ref);
    if (!m) throw new Error(`not a reference: ${ref}`);
    await approvals.approve(m[1], m[2]);
  }
}

/** For a config directory on the encrypted-file backend. */
export async function approveRefsInFile(configDir: string, password: string, ...refs: string[]): Promise<void> {
  await approveRefs(new EncryptedFileStore(password, path.join(configDir, 'credentials.enc')), ...refs);
}
