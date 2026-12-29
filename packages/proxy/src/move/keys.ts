/**
 * Moving a key from a project's `.env` file into the vault, and back.
 *
 * The order is what keeps a key from being lost: it is stored and read back
 * from the vault first, then the token is recorded, and the file is changed
 * last, in one rename. Whatever fails before the rename leaves the file as it
 * was. The daemon reads the file itself, before it asks the person and again
 * after the answer, so the yes is for what is in the file and nothing a
 * caller sent.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CredentialStore } from '../core/credentials/store.js';
import type { ProjectToken, ProjectTokens } from '../core/credentials/project-tokens.js';
import { projectLabel, isProjectToken } from '../core/credentials/project-tokens.js';
import { isVaultLocked } from '../core/credentials/vault-lock.js';
import { isVaultToolError } from '../core/credentials/vault-cli.js';
import type { ProjectKeyItem } from '../credential-prompt.js';
import { assignment, withValue, withoutName } from './env-file.js';
import { KEY_KINDS, SWAP_TARGETS } from './kinds.js';
import { judge, projectOf } from './scan.js';

const FILE_MAX = 1024 * 1024;
const ENV_NAME = /^\.env(?:\.[A-Za-z0-9_-]+)*$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Why one key was not moved or put back. `code` is what clients read. */
export class KeyError extends Error {
  constructor(readonly code: string, message: string, readonly fix?: string) { super(message); }
}

/** A key found in a file, ready to be moved. */
export interface MovePlan extends ProjectKeyItem {
  value: string;
  address: string;
  /** What the address variable is set to. */
  url: string;
}

interface OpenFile { text: string; mode: number }

/** The file as it is, if it is one that is changed at all: a plain `.env` file of this user. */
async function openEnv(file: string): Promise<OpenFile> {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || !ENV_NAME.test(path.basename(file))) throw new KeyError('file_not_env', 'Only a .env file is changed, named by its full path');
  return openOwn(file);
}

/** A plain file of this user, read whole. */
export async function openOwn(file: string): Promise<OpenFile> {
  let handle: fs.promises.FileHandle;
  try {
    // Asynchronous on purpose: the system may ask the person for access to the folder, and other requests go on meanwhile.
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new KeyError('file_missing', 'The file is not there any more');
    if (code === 'ELOOP') throw new KeyError('file_is_link', 'The file is a link to another file, which is not changed');
    if (code === 'EPERM' || code === 'EACCES') throw new KeyError('file_denied', 'macOS did not let aquaman open the file', 'Allow it in System Settings, Privacy & Security, Files and Folders');
    throw new KeyError('file_unreadable', `The file could not be opened (${code ?? 'unknown error'})`);
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink > 1) throw new KeyError('file_is_link', 'The file is not a plain file of its own, so it is not changed');
    if (process.getuid && st.uid !== process.getuid()) throw new KeyError('file_not_yours', 'The file belongs to another user');
    if (st.size > FILE_MAX) throw new KeyError('file_too_large', 'The file is larger than a .env file is');
    const bytes = await handle.readFile();
    const text = bytes.toString('utf-8');
    if (!Buffer.from(text, 'utf-8').equals(bytes)) throw new KeyError('file_not_text', 'The file is not UTF-8 text, and changing it could change other bytes');
    return { text, mode: st.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/** Puts `next` in the file's place in one step, if the file still holds `before`. */
async function replaceFile(file: string, before: string, next: string, mode: number): Promise<void> {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const out = await fs.promises.open(tmp, 'wx', 0o600);
    try {
      await out.writeFile(next, 'utf-8');
      await out.chmod(mode);
      await out.sync();
    } finally { await out.close(); }
    if ((await openEnv(file)).text !== before) throw new KeyError('file_changed', 'The file was changed meanwhile, so it was left as it is', 'Try again');
    await fs.promises.rename(tmp, file);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true });
    if (err instanceof KeyError) throw err;
    throw new KeyError('file_not_written', `The file could not be written (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  }
}

/** What moving this variable would do; throws a `KeyError` when it cannot be moved. Changes nothing. */
export async function planMove(file: string, name: string, origin: string): Promise<MovePlan> {
  if (!VARIABLE.test(name)) throw new KeyError('name_invalid', 'Not the name of a variable');
  const { text } = await openEnv(file);
  const found = assignment(text, name);
  if (!found.ok) throw new KeyError(`name_${found.reason}`, found.reason === 'missing' ? `${name} is not in the file any more` : `The line that sets ${name} is one aquaman does not change (${found.reason === 'twice' ? 'it is set twice' : 'it can be read in more than one way'})`);
  const { value } = found.line;
  if (isProjectToken(value) || value.startsWith('aqm_')) throw new KeyError('already_moved', `${name} holds a local token already`);
  const kind = KEY_KINDS.find((k) => [...value.matchAll(k.shape)].some((m) => m[0].length === value.length)) ?? null;
  const judged = judge(file, name, kind);
  if (judged.action !== 'move') throw new KeyError(judged.action === 'code' ? 'code_first' : 'not_movable', judged.why ?? 'This key cannot be moved');
  const swap = SWAP_TARGETS.get(judged.service!)!;
  return { file, name, value, service: swap.service, address: swap.address, url: `${origin}/${swap.service}${swap.path}`, project: projectLabel(projectOf(file).name) };
}

export interface KeyDeps { store: CredentialStore; tokens: ProjectTokens; credentialKey(service: string): string }

export async function fresh(store: CredentialStore, service: string, key: string): Promise<string | null> {
  const cached = store as CredentialStore & { getFresh?: (service: string, key: string) => Promise<string | null> };
  return cached.getFresh ? cached.getFresh(service, key) : store.get(service, key);
}

/**
 * Stores the value and says under which key. A stored value is never
 * replaced: when the service's own key holds another one (two projects with a
 * key each), this one is stored beside it under the project's name.
 */
async function storeKey({ store, credentialKey }: KeyDeps, plan: MovePlan): Promise<{ key: string; created: boolean }> {
  const own = credentialKey(plan.service);
  const beside = `${own}_${plan.project.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  for (let n = 0; n < 50; n++) {
    const key = n === 0 ? own : n === 1 ? beside : `${beside}_${n}`;
    const there = await fresh(store, plan.service, key);
    if (there === plan.value) return { key, created: false };
    if (there !== null) continue;
    await store.set(plan.service, key, plan.value);
    if (await fresh(store, plan.service, key) !== plan.value) {
      throw new KeyError('vault_did_not_keep', 'The vault did not give back what was stored, so the file was left as it is', 'Run: aquaman doctor');
    }
    return { key, created: true };
  }
  throw new KeyError('no_free_name', `The vault holds many keys for ${plan.service} already`);
}

/** Carries out a move the person agreed to. The plan is made again first: the file has to hold what they were asked about. */
export async function moveKey(deps: KeyDeps, plan: MovePlan, origin: string): Promise<ProjectToken> {
  const now = await planMove(plan.file, plan.name, origin);
  if (now.value !== plan.value || now.service !== plan.service) throw new KeyError('file_changed', 'The file was changed while the question was open, so it was left as it is', 'Try again');
  const { key, created } = await storeKey(deps, plan);
  let made: ProjectToken | undefined;
  try {
    made = await deps.tokens.make({ project: plan.project, service: plan.service, key, file: plan.file, name: plan.name, address: plan.address });
    const { text, mode } = await openEnv(plan.file);
    if (!text.includes(plan.value)) throw new KeyError('file_changed', 'The file was changed meanwhile, so it was left as it is', 'Try again');
    await replaceFile(plan.file, text, withValue(withValue(text, plan.name, made.token), plan.address, plan.url, plan.name), mode);
    return made;
  } catch (err) {
    // The file still holds the key, so nothing that was made for it is kept.
    if (made) await deps.tokens.remove(made.id).catch(() => { /* a token without a file opens nothing new */ });
    if (created) await deps.store.delete(plan.service, key).catch(() => { /* a second copy in the vault is no harm */ });
    throw err;
  }
}

/** The line of the file that holds this token, or a `KeyError` that says what is there instead. */
async function tokenInFile(token: ProjectToken): Promise<OpenFile> {
  const open = await openEnv(token.file);
  const found = assignment(open.text, token.name);
  if (!found.ok || found.line.value !== token.token) {
    throw new KeyError('token_not_in_file', `${token.name} in this file is not the token aquaman put there`, 'If the file is as you want it, end the token: aquaman keys revoke ' + token.id);
  }
  return open;
}

/** Whether a key can be put back right now; changes nothing. */
export async function checkRestore(token: ProjectToken): Promise<void> {
  await tokenInFile(token);
}

/** Writes the key back where the token is, takes the address line out and ends the token. The vault keeps the key. */
export async function restoreKey({ store, tokens }: KeyDeps, token: ProjectToken): Promise<void> {
  const value = await store.get(token.service, token.key);
  if (value === null) throw new KeyError('key_missing', `The vault has no ${token.service}/${token.key}`, `Run: aquaman credentials add ${token.service} ${token.key}`);
  const { text, mode } = await tokenInFile(token);
  const address = assignment(text, token.address);
  // An address the person has changed since is theirs.
  const ours = address.ok && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(address.line.value);
  let next: string;
  try {
    next = withValue(text, token.name, value);
  } catch {
    throw new KeyError('value_not_plain', 'The stored key holds characters a .env file cannot carry safely');
  }
  await replaceFile(token.file, text, ours ? withoutName(next, token.address) : next, mode);
  await tokens.remove(token.id);
}

/** Whether what went wrong is the vault's state (locked, busy), which callers answer in one common way. */
export function isVaultState(err: unknown): boolean {
  return isVaultLocked(err) || isVaultToolError(err);
}
