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

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fresh, type CredentialStore } from '../core/credentials/store.js';
import type { ProjectToken, ProjectTokens } from '../core/credentials/project-tokens.js';
import { projectLabel, isProjectToken } from '../core/credentials/project-tokens.js';
import { isVaultLocked } from '../core/credentials/vault-lock.js';
import { isVaultToolError } from '../core/credentials/vault-cli.js';
import type { ProjectKeyItem } from '../credential-prompt.js';
import { assignment, withValue, withoutName } from './env-file.js';
import { SWAP_TARGETS, recognise } from './kinds.js';
import { companions, isOwnAddress, judge, projectOf } from './scan.js';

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
    // A copy of the file, so that what the system keeps beside its text (its group, attributes, access list) stays.
    await promisify(execFile)('/bin/cp', ['-p', file, tmp], { env: { PATH: '/usr/bin:/bin' }, timeout: 10_000 })
      .catch(() => { throw Object.assign(new Error('not copied'), { code: 'EACCES' }); });
    const out = await fs.promises.open(tmp, 'r+');
    try {
      await out.truncate(0);
      await out.writeFile(next, 'utf-8');
      await out.chmod(mode);
      await out.sync();
    } finally { await out.close(); }
    if ((await openEnv(file)).text !== before) throw new KeyError('file_changed', 'The file was changed meanwhile, so it was left as it is', 'Try again');
    await fs.promises.rename(tmp, file);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true });
    if (err instanceof KeyError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    throw new KeyError('file_not_written', code === 'EACCES' || code === 'EPERM' ? 'The file or its folder is protected against changes, so it was left as it is' : `The file could not be written (${code ?? 'unknown error'})`);
  }
}

/** The question names the file, so it is about the file's own path and no other way to it. */
async function ownPath(file: string): Promise<void> {
  const folder = await fs.promises.realpath(path.dirname(file)).catch(() => null);
  if (folder !== null && path.join(folder, path.basename(file)) !== file) throw new KeyError('file_is_link', 'The path leads through a link, or is spelled differently from the folder it names', `Name the file as ${path.join(folder, path.basename(file))}`);
}

/** What moving this variable would do; throws a `KeyError` when it cannot be moved. Changes nothing. */
export async function planMove(file: string, name: string, origin: string): Promise<MovePlan> {
  if (!VARIABLE.test(name)) throw new KeyError('name_invalid', 'Not the name of a variable');
  await ownPath(file);
  const { text } = await openEnv(file);
  const found = assignment(text, name);
  if (!found.ok) throw new KeyError(`name_${found.reason}`, found.reason === 'missing' ? `${name} is not in the file any more` : `The line that sets ${name} is one aquaman does not change (${found.reason === 'twice' ? 'it is set twice' : 'it can be read in more than one way'})`);
  const { value } = found.line;
  if (isProjectToken(value) || value.startsWith('aqm_')) throw new KeyError('already_moved', `${name} holds a local token already`);
  const judged = judge(file, name, recognise(name, value)?.kind ?? null);
  if (judged.action !== 'move') throw new KeyError(judged.action === 'code' ? 'code_first' : 'not_movable', judged.why ?? 'This key cannot be moved');
  const swap = SWAP_TARGETS.get(judged.service!)!;
  return { file, name, value, service: swap.service, address: swap.address, url: `${origin}/${swap.service}${swap.path}`, project: projectLabel(projectOf(file).name) };
}

/** The plan for this variable, and for the ones beside it that have to be moved with it. */
export async function planTogether(file: string, name: string, origin: string): Promise<MovePlan[]> {
  const plans = [await planMove(file, name, origin)];
  for (const other of companions(file, name, plans[0]!.service)) {
    try {
      plans.push(await planMove(other.file, other.name, origin));
    } catch (err) {
      // One that nothing in the project reads is sent nowhere, so it is no reason against the other.
      if (!(err instanceof KeyError) || err.code !== 'not_movable') throw err;
    }
  }
  return plans;
}

export interface KeyDeps { store: CredentialStore; tokens: ProjectTokens; credentialKey(service: string): string }

/**
 * Stores the value and says under which key. A stored value is never
 * replaced, and a new one never goes under the service's own key: agent hosts
 * get that one, and the person was asked about a project. Projects that had
 * one key before go on sharing it.
 */
async function storeKey({ store, tokens, credentialKey }: KeyDeps, plan: MovePlan, place: string | undefined): Promise<{ key: string; created: boolean }> {
  const own = credentialKey(plan.service);
  const used = (await tokens.list()).filter((t) => t.service === plan.service).map((t) => t.key);
  for (const key of new Set([own, ...used])) {
    if (await fresh(store, plan.service, key) === plan.value) return { key, created: false };
  }
  const beside = `${own}_${plan.project.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  for (let n = 1; n < 50; n++) {
    const key = n === 1 ? beside : `${beside}_${n}`;
    const there = await fresh(store, plan.service, key);
    if (there === plan.value) return { key, created: false };
    // Also a name that a token record has while the vault holds nothing under it (its vault was taken off): that token would open this key.
    if (there !== null || used.includes(key)) continue;
    await store.set(plan.service, key, plan.value, undefined, place);
    if (await fresh(store, plan.service, key) !== plan.value) {
      throw new KeyError('vault_did_not_keep', 'The vault did not give back what was stored, so the file was left as it is', 'Run: aquaman doctor');
    }
    return { key, created: true };
  }
  throw new KeyError('no_free_name', `The vault holds many keys for ${plan.service} already`);
}

/** Carries out a move the person agreed to. The plan is made again first: the file has to hold what they were asked about. */
export async function moveKey(deps: KeyDeps, plan: MovePlan, origin: string, place?: string): Promise<ProjectToken> {
  const now = await planMove(plan.file, plan.name, origin);
  if (now.value !== plan.value || now.service !== plan.service) throw new KeyError('file_changed', 'The file was changed while the question was open, so it was left as it is', 'Try again');
  const { key, created } = await storeKey(deps, plan, place);
  let made: ProjectToken | undefined;
  try {
    made = await deps.tokens.make({ project: plan.project, service: plan.service, key, file: plan.file, name: plan.name, address: plan.address });
    const { text, mode } = await openEnv(plan.file);
    // Storing can take a while. What the file says now is looked at in full, as before the question: another key or address there is the person's.
    const still = await planMove(plan.file, plan.name, origin).catch((err) => { if (err instanceof KeyError) throw new KeyError('file_changed', `The file was changed meanwhile, so it was left as it is: ${err.message}`, 'Try again'); throw err; });
    if (still.value !== plan.value || still.service !== plan.service) throw new KeyError('file_changed', 'The file was changed meanwhile, so it was left as it is', 'Try again');
    await replaceFile(plan.file, text, withValue(withValue(text, plan.name, made.token), plan.address, plan.url, plan.name), mode);
    return made;
  } catch (err) {
    // The file still holds the key, so nothing that was made for it is kept.
    if (made) await deps.tokens.remove(made.id).catch(() => { /* a token without a file opens nothing new */ });
    const needed = created && (await deps.tokens.list().catch(() => null))?.some((t) => t.service === plan.service && t.key === key);
    if (created && needed === false) await deps.store.delete(plan.service, key).catch(() => { /* a second copy in the vault is no harm */ });
    throw err;
  }
}

/** The lines of the file that still hold a key after it was moved: in a comment, or under another name. */
export async function linesWith(file: string, value: string): Promise<number[]> {
  const { text } = await openEnv(file);
  return text.split('\n').flatMap((line, at) => (line.includes(value) ? [at + 1] : []));
}

/** The line of the file that holds this token, or a `KeyError` that says what is there instead. */
async function tokenInFile(token: ProjectToken): Promise<OpenFile> {
  await ownPath(token.file);
  const open = await openEnv(token.file).catch((err) => {
    if (err instanceof KeyError && err.code === 'file_missing') throw new KeyError(err.code, err.message, `If its folder was moved or renamed, put it back at ${token.file} for this, then run it again`);
    throw err;
  });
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
  const ours = address.ok && isOwnAddress(address.line.value, token.service, true);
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
