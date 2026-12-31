/**
 * `POST /_keys`: the keys of projects, for the person and for the app that
 * shows them. Operator only, on the owner-only socket.
 *
 *   { action: "list" }                         what was moved, where it was, and whether it can work
 *   { action: "stored" }                       the names of what the vault holds, aquaman's own records left out
 *   { action: "move", items: [{file, name}] }  .env → vault, after a yes in the daemon's dialog
 *   { action: "take", host, profile, file }         an agent host's keys → vault, after a yes; its settings are not changed
 *   { action: "restore", ids: [id] }           vault → .env, after a yes in the daemon's dialog
 *   { action: "replace", id }                  a new key, typed into the daemon's dialog
 *   { action: "revoke", id }                   ends one token at once, and forgets one that was ended; nobody is asked, nothing is handed out
 *   { action: "agent_off", agent }            cuts one agent host off from every key at once; nobody is asked
 *   { action: "agent_on", agent }             gives it access again, after a yes in the daemon's dialog
 *   { action: "vault_add", vault }            uses another vault as well, after a yes in the daemon's dialog
 *   { action: "vault_use", vault }            stores new keys there, after a yes
 *   { action: "vault_remove", vault }         stops using an added vault; nobody is asked, and nothing in it is changed
 *
 * No answer holds a key or a token. A program that sends one of these gets a
 * dialog in front of the person, never a change without one; the dialogs
 * share the limits of `/broker/request`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { clampPromptTimeout, type CredentialPrompter, type ProjectKeyItem, type ProjectKeyRequest, type PromptResult } from '../credential-prompt.js';
import type { PromptLimiter } from '../service-consent.js';
import type { ProjectToken, ProjectTokens } from '../core/credentials/project-tokens.js';
import type { CredentialStore } from '../core/credentials/store.js';
import { AGENT_TITLE, isAgentHost, type AgentAccess, type AgentHost } from '../core/credentials/agent-access.js';
import { isVaultName, VAULT_TITLE, VaultsError } from '../core/credentials/vaults.js';
import { isReservedService } from '../core/credentials/reserved.js';
import { OneAtATime } from '../core/credentials/one-at-a-time.js';
import { hostKeys, takeHostKey } from './hosts.js';
import { KEYS_PER_DIALOG } from './kinds.js';
import { dirname } from 'node:path';
import { KeyError, checkRestore, isVaultState, linesWith, moveKey, planTogether, restoreKey, type MovePlan } from './keys.js';
const BODY_MAX = 64 * 1024;

export interface KeysContext {
  operator: boolean;
  /** Absent on a proxy that shows no dialogs. */
  prompter: CredentialPrompter | undefined;
  limiter: PromptLimiter;
  store: CredentialStore;
  tokens: ProjectTokens | undefined;
  access: AgentAccess | undefined;
  /** Ends the requests of an agent host that are under way. */
  hangUp(host: AgentHost): void;
  /** The same for one project's token. */
  hangUpToken(id: string): void;
  /** Where programs reach the proxy, `http://127.0.0.1:<port>`; null while the listener is off. */
  origin(): string | null;
  credentialKey(service: string): string;
  /** Whether this is the key agent hosts get for the service. */
  isShared(service: string, key: string): boolean;
  /** Resolves false when the entry could not be written; nothing is changed then. */
  audit(service: string, what: string, error?: string): Promise<boolean>;
  /** Agent hosts reach this service from now on: a person agreed to that by moving its key. */
  serve(service: string): void;
  lockedBody(err: unknown): Record<string, unknown>;
}

const shown = (t: ProjectToken): Record<string, unknown> => ({ id: t.id, project: t.project, service: t.service, key: t.key, file: t.file, name: t.name, address: t.address, made: t.made, ...(t.ended ? { ended: true } : {}) });

export async function handleKeys(req: IncomingMessage, res: ServerResponse, ctx: KeysContext): Promise<void> {
  const reply = (status: number, body: Record<string, unknown>): void => {
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = status;
    res.end(JSON.stringify(body));
  };
  if (!ctx.operator) {
    req.resume();
    reply(404, { error: 'The keys of projects are only managed over the Unix socket', fix: 'Run on the machine itself: aquaman keys', code: 'keys_socket_only' });
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_MAX) { reply(400, { error: 'Request body too large', code: 'body_too_large' }); return; }
    chunks.push(chunk as Buffer);
  }
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* answered below */ }
  if (body === null) { reply(400, { error: 'Request body is not a JSON object', code: 'body_invalid' }); return; }
  if (!ctx.tokens) {
    reply(404, { error: 'This proxy does not manage the keys of projects', fix: 'Run: aquaman start', code: 'keys_unavailable' });
    return;
  }
  const tokens = ctx.tokens;
  try {
    switch (body['action']) {
      case 'list': return reply(200, { v: 1, origin: ctx.origin(), locked: ctx.store.vaults?.sessionState() === 'locked' ? ['bitwarden'] : [], keys: (await tokens.list()).map(shown), agents_off: (await ctx.access?.list()) ?? [] });
      // Names only, for the person's own view of the vault. On some vaults the reading asks them, so nothing does this by itself.
      case 'stored': return reply(200, {
        v: 1,
        stored: (await ctx.store.list()).filter((c) => !isReservedService(c.service)).map((c) => ({ service: c.service, key: c.key, linked: c.linked !== undefined, ...(c.vault ? { vault: c.vault } : {}), shared: ctx.isShared(c.service, c.key) })),
      });
      case 'move': return reply(...await move(body, ctx, tokens));
      case 'take': return reply(...await take(body, ctx));
      case 'restore': return reply(...await restore(body, ctx, tokens));
      case 'replace': return reply(...await replace(body, ctx, tokens));
      case 'revoke': return reply(...await revoke(body, ctx, tokens));
      case 'agent_off':
      case 'agent_on': return reply(...await agent(body, ctx, body['action'] === 'agent_on'));
      case 'vault_add':
      case 'vault_use':
      case 'vault_remove': return reply(...await vault(body, ctx, body['action']));
      default: return reply(400, { error: 'Unknown action', fix: 'list, stored, move, take, restore, replace, revoke, agent_off, agent_on, vault_add, vault_use or vault_remove', code: 'action_unknown' });
    }
  } catch (err) {
    if (isVaultState(err)) return reply(503, ctx.lockedBody(err));
    if (err instanceof KeyError || err instanceof VaultsError) return reply(409, { status: 'failed', ...failure(err) });
    return reply(500, { status: 'failed', error: err instanceof Error ? err.message : 'The vault could not be used', code: 'vault_error', fix: 'Run: aquaman doctor' });
  }
}

type Reply = [number, Record<string, unknown>];

function failure(err: unknown): { code: string; error: string; fix?: string } {
  if (err instanceof KeyError || err instanceof VaultsError) return { code: err.code, error: err.message, ...(err.fix ? { fix: err.fix } : {}) };
  if (isVaultState(err)) return { code: (err as { code: string }).code, error: (err as Error).message, fix: (err as { fix?: string }).fix };
  return { code: 'vault_error', error: err instanceof Error ? err.message : 'The vault could not be used', fix: 'Run: aquaman doctor' };
}

/** Does what a person agreed to, with its entry first. One that then fails has an entry that says so: the first one alone would say it was done. */
async function recorded(ctx: KeysContext, service: string, what: string, work: () => Promise<Record<string, unknown>>): Promise<Reply> {
  if (!(await ctx.audit(service, what))) return NOT_RECORDED;
  try {
    return [200, await work()];
  } catch (err) {
    await ctx.audit(service, what, `failed: ${failure(err).code}`);
    throw err;
  }
}

const NOT_RECORDED: Reply = [500, { status: 'failed', error: 'The audit log could not be written, so nothing was changed', code: 'audit_unavailable', fix: 'Run: aquaman doctor' }];

/** One question to the person, inside the limits all dialogs share. Null means yes, a string is what they typed. */
const ask = (ctx: KeysContext, request: Omit<ProjectKeyRequest, 'timeoutSeconds'>, seconds: unknown): ReturnType<typeof question> =>
  question(ctx, `project-key:${request.action}:${request.items.map((i) => `${i.file}\n${i.name}`).sort().join('\n')}`,
    (prompter) => prompter.askProjectKey({ ...request, timeoutSeconds: clampPromptTimeout(seconds) }), request.action === 'replace' ? 'entered' : 'approved');

/** Why this question cannot be asked right now, or null. */
function notNow(ctx: KeysContext, about: string): Reply | null {
  if (!ctx.prompter) {
    return [404, { error: 'This proxy shows no dialogs, so nobody can be asked', fix: 'Dialogs are shown by the aquaman daemon: aquaman start', code: 'broker_disabled' }];
  }
  const { limiter } = ctx;
  const now = Date.now();
  const declinedAt = limiter.declinedAt.get(about);
  if (declinedAt !== undefined && now - declinedAt < limiter.cooldownMs) {
    return [200, { status: 'declined', reason: `You said no to this a few minutes ago. It can be asked again in ${minutes(limiter.cooldownMs - (now - declinedAt))}`, again_in_seconds: Math.ceil((limiter.cooldownMs - (now - declinedAt)) / 1000) }];
  }
  limiter.setTimes(limiter.times().filter((t) => now - t < limiter.windowMs));
  if (limiter.isOpen()) return [200, { status: 'pending', reason: 'Another question is waiting for an answer', code: 'dialog_open' }];
  if (limiter.times().length >= limiter.maxPerWindow) {
    return [200, { status: 'pending', reason: 'Many questions were asked in a short time', code: 'dialog_limit', again_in_seconds: Math.ceil((limiter.windowMs - (now - limiter.times()[0]!)) / 1000) }];
  }
  return null;
}

async function question(ctx: KeysContext, about: string, put: (prompter: CredentialPrompter) => Promise<PromptResult>, yes: 'approved' | 'entered'): Promise<{ yes: true; value?: string } | { yes: false; reply: Reply }> {
  const no = (body: Record<string, unknown>): { yes: false; reply: Reply } => ({ yes: false, reply: [200, body] });
  const before = notNow(ctx, about);
  if (before) return { yes: false, reply: before };
  const { limiter } = ctx;
  const now = Date.now();
  limiter.setOpen(true);
  limiter.times().push(now);
  limiter.saved?.();
  let result: PromptResult;
  try {
    result = await put(ctx.prompter!);
  } catch (err) {
    result = { outcome: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
  } finally {
    limiter.setOpen(false);
  }
  if (result.outcome === yes) {
    // The number of questions is limited so that nobody is buried in them. One a person said yes to was theirs, and somebody who moves many keys goes on.
    limiter.setTimes(limiter.times().filter((t) => t !== now));
    limiter.saved?.();
    return { yes: true, ...(result.outcome === 'entered' ? { value: result.value } : {}) };
  }
  if (result.outcome === 'declined') {
    limiter.declinedAt.set(about, Date.now());
    limiter.saved?.();
    return no({ status: 'declined', reason: 'You said no' });
  }
  return no({
    status: 'pending',
    reason: result.outcome === 'timeout' ? 'Nobody answered the dialog' : result.outcome === 'unavailable' ? result.reason : 'The dialog did not return an answer',
    code: result.outcome === 'timeout' ? 'dialog_timeout' : 'prompt_unavailable',
    ...(result.outcome === 'unavailable' && result.fix ? { fix: result.fix } : {}),
  });
}

/** How the parts of a request that changes several keys add up. */
function together(results: Array<Record<string, unknown>>, done: string): Reply {
  const good = results.filter((r) => r['status'] === done).length;
  return [200, { status: good === results.length ? done : good > 0 ? 'partly' : 'failed', results }];
}

const minutes = (ms: number): string => { const n = Math.ceil(ms / 60_000); return `${n} minute${n === 1 ? '' : 's'}`; };
const TOO_MANY = { error: `Together with the keys beside them that is more than ${KEYS_PER_DIALOG}, the most one question can show`, code: 'items_too_many', fix: 'Name fewer keys at once' };

/** Carries out what was approved, one approval after the other: two that ran together could each take the same free place in the vault. */
const changes = new OneAtATime();

/** The vault a new key goes to, as the question names it. */
async function vaultFor({ store: { vaults } }: KeysContext): Promise<string | undefined> {
  return vaults?.called((await vaults.names()).newKeys);
}

async function move(body: Record<string, unknown>, ctx: KeysContext, tokens: ProjectTokens): Promise<Reply> {
  const items = body['items'];
  const valid = Array.isArray(items) && items.length > 0 && items.length <= KEYS_PER_DIALOG
    && items.every((i) => i !== null && typeof i === 'object' && typeof i.file === 'string' && typeof i.name === 'string');
  if (!valid) return [400, { error: `Give 1 to ${KEYS_PER_DIALOG} items: { "file": "<full path>", "name": "<variable>" }`, code: 'items_invalid' }];
  const origin = ctx.origin();
  if (origin === null) return [409, { status: 'failed', error: 'The address programs send their requests to is not switched on', fix: 'Run: aquaman start', code: 'listener_off' }];
  const plans: MovePlan[] = [];
  const results: Array<Record<string, unknown>> = [];
  for (const { file, name } of items as Array<{ file: string; name: string }>) {
    if (plans.some((p) => p.file === file && p.name === name)) continue;
    try {
      for (const p of await planTogether(file, name, origin)) if (!plans.some((q) => q.file === p.file && q.name === p.name)) plans.push(p);
    } catch (err) { results.push({ file, name, status: 'failed', ...failure(err) }); }
  }
  if (plans.length === 0) return together(results, 'moved');
  if (plans.length > KEYS_PER_DIALOG) return [409, { status: 'failed', ...TOO_MANY }];
  const asked: ProjectKeyItem[] = plans.map(({ name, file, project, service }) => ({ name, file, project, service }));
  const answer = await ask(ctx, { action: 'move', items: asked, vault: await vaultFor(ctx) }, body['timeout_seconds']);
  if (!answer.yes) {
    for (const p of asked) await ctx.audit(p.service, `move ${p.project}`, `${answer.reply[1]['status'] ?? 'refused'}: move ${p.name}`);
    return answer.reply;
  }
  await changes.run(async () => {
    for (const plan of plans) {
      const { file, name } = plan;
      if (!(await ctx.audit(plan.service, `move ${plan.project}`))) { results.push({ file, name, status: 'failed', ...NOT_RECORDED[1] }); continue; }
      try {
        const made = await moveKey({ store: ctx.store, tokens, credentialKey: ctx.credentialKey }, plan, origin);
        results.push({ file, name, status: 'moved', id: made.id, project: made.project, service: made.service });
      } catch (err) {
        const why = failure(err);
        await ctx.audit(plan.service, `move ${plan.project}`, `failed: ${why.code}`);
        results.push({ file, name, ...why, status: 'failed' });
      }
    }
    for (const plan of plans) {
      const mine = results.find((r) => r['file'] === plan.file && r['name'] === plan.name && r['status'] === 'moved');
      const still = mine ? await linesWith(plan.file, plan.value).catch(() => []) : [];
      if (still.length) mine!['still'] = still;
    }
  });
  return together(results, 'moved');
}

async function take(body: Record<string, unknown>, ctx: KeysContext): Promise<Reply> {
  const { host, profile, file } = body;
  if (!isAgentHost(host) || (profile !== undefined && typeof profile !== 'string') || typeof file !== 'string') return [400, { error: 'Give a host, hermes or openclaw, and the file its settings are in', code: 'host_invalid' }];
  const read = (): ReturnType<typeof hostKeys> => hostKeys(host, profile, file);
  const found = await read();
  if (found.length === 0) return [200, { status: 'nothing', results: [] }];
  const answer = await ask(ctx, { action: 'move', items: found.map(({ name, file, project, service }) => ({ name, file, project, service })), vault: await vaultFor(ctx) }, body['timeout_seconds']);
  if (!answer.yes) {
    for (const k of found) await ctx.audit(k.service, `move ${host}`, `${answer.reply[1]['status'] ?? 'refused'}: move ${k.name}`);
    return answer.reply;
  }
  const results: Array<Record<string, unknown>> = [];
  await changes.run(async () => {
    // The yes was for the keys that were there then.
    const now = await read();
    for (const k of found) {
      const about = { name: k.name, file: k.file, service: k.service };
      if (now.find((n) => n.name === k.name)?.value !== k.value) { results.push({ ...about, status: 'failed', code: 'file_changed', error: 'The setting was changed while the question was open', fix: 'Try again' }); continue; }
      if (!(await ctx.audit(k.service, `move ${host}`))) { results.push({ ...about, ...NOT_RECORDED[1] }); continue; }
      try {
        await takeHostKey(ctx.store, ctx.credentialKey(k.service), k);
        ctx.serve(k.service);
        results.push({ ...about, status: 'stored' });
      } catch (err) {
        const why = failure(err);
        await ctx.audit(k.service, `move ${host}`, `failed: ${why.code}`);
        results.push({ ...about, ...why, status: 'failed' });
      }
    }
  });
  return together(results, 'stored');
}

/** The records of these ids, or null when one of them is unknown. */
async function byId(tokens: ProjectTokens, ids: unknown): Promise<ProjectToken[] | null> {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > KEYS_PER_DIALOG) return null;
  const all = await tokens.list();
  const found = [...new Set(ids)].map((id) => all.find((t) => t.id === id));
  return found.every((t) => t !== undefined) ? (found as ProjectToken[]) : null;
}
const UNKNOWN: Reply = [404, { status: 'failed', error: 'There is no moved key with this id', fix: 'Run: aquaman keys', code: 'id_unknown' }];
const item = (t: ProjectToken): ProjectKeyItem => ({ name: t.name, file: t.file, project: t.project, service: t.service });

async function restore(body: Record<string, unknown>, ctx: KeysContext, tokens: ProjectTokens): Promise<Reply> {
  const wanted = await byId(tokens, body['ids']);
  if (!wanted) return UNKNOWN;
  const ready: ProjectToken[] = [];
  const results: Array<Record<string, unknown>> = [];
  const failed = (t: ProjectToken, err: unknown): void => { results.push({ id: t.id, file: t.file, name: t.name, ...failure(err), status: 'failed' }); };
  for (const t of wanted) {
    try { await checkRestore(t); ready.push(t); } catch (err) { failed(t, err); }
  }
  if (ready.length === 0) return together(results, 'restored');
  // Keys of one folder that share an address go back together: once the address is gone, a token left behind reaches nothing.
  for (const t of await tokens.list()) {
    if (t.ended || ready.includes(t) || !ready.some((r) => r.address === t.address && dirname(r.file) === dirname(t.file))) continue;
    try { await checkRestore(t); ready.push(t); } catch { /* its file holds something else, which stays as it is */ }
  }
  if (ready.length > KEYS_PER_DIALOG) return [409, { status: 'failed', ...TOO_MANY }];
  const answer = await ask(ctx, { action: 'restore', items: ready.map(item) }, body['timeout_seconds']);
  if (!answer.yes) {
    for (const t of ready) await ctx.audit(t.service, `restore ${t.project}`, `${answer.reply[1]['status'] ?? 'refused'}: restore ${t.name}`);
    return answer.reply;
  }
  await changes.run(async () => {
    for (const t of ready) {
      // The entry comes first: a key is about to be written where it can be read.
      if (!(await ctx.audit(t.service, `restore ${t.project}`))) { results.push({ id: t.id, file: t.file, name: t.name, ...NOT_RECORDED[1] }); continue; }
      try {
        await restoreKey({ store: ctx.store, tokens, credentialKey: ctx.credentialKey }, t);
        results.push({ id: t.id, file: t.file, name: t.name, status: 'restored' });
      } catch (err) {
        await ctx.audit(t.service, `restore ${t.project}`, `failed: ${failure(err).code}`);
        failed(t, err);
      }
    }
  });
  return together(results, 'restored');
}

async function replace(body: Record<string, unknown>, ctx: KeysContext, tokens: ProjectTokens): Promise<Reply> {
  const wanted = await byId(tokens, [body['id']]);
  if (!wanted) return UNKNOWN;
  const one = wanted[0]!;
  // Everything that gets this stored key gets the new one, so all of it is named.
  const sharing = (await tokens.list()).filter((t) => t.service === one.service && t.key === one.key);
  const answer = await ask(ctx, { action: 'replace', items: [one, ...sharing.filter((t) => t.id !== one.id)].map(item) }, body['timeout_seconds']);
  if (!answer.yes) {
    await ctx.audit(one.service, `replace ${one.key}`, `${answer.reply[1]['status'] ?? 'refused'}: replace ${one.key}`);
    return answer.reply;
  }
  const value = answer.value!.trim();
  // A key is one word of plain characters; anything else is a slip of the clipboard.
  if (!/^[\x21-\x7e]{8,8192}$/.test(value)) return [200, { status: 'failed', error: 'What was typed is not a key: it is too short or holds white space', code: 'value_invalid' }];
  if (value.startsWith('aqm_')) return [200, { status: 'failed', error: 'That is a local token of aquaman, not a key', code: 'value_invalid' }];
  return recorded(ctx, one.service, `replace ${one.key}`, async () => {
    await changes.run(() => ctx.store.set(one.service, one.key, value));
    return { status: 'replaced', service: one.service, projects: [...new Set(sharing.map((t) => t.project))] };
  });
}

async function revoke(body: Record<string, unknown>, ctx: KeysContext, tokens: ProjectTokens): Promise<Reply> {
  const wanted = await byId(tokens, [body['id']]);
  if (!wanted) return UNKNOWN;
  const one = wanted[0]!;
  // Recorded, but not waited for: ending a token hands nothing out and has to work when the log does not.
  void ctx.audit(one.service, `revoke ${one.project}`);
  // The record of an ended token says where its key goes back to. Ending it once more takes it off the list.
  const ended = one.ended ? tokens.remove(one.id) : tokens.end(one.id);
  // What was asked for with it before is not delivered either.
  ctx.hangUpToken(one.id);
  await ended;
  return [200, { status: one.ended ? 'removed' : 'revoked', id: one.id, project: one.project, service: one.service }];
}

async function vault(body: Record<string, unknown>, ctx: KeysContext, action: 'vault_add' | 'vault_use' | 'vault_remove'): Promise<Reply> {
  const name = body['vault'];
  if (!isVaultName(name)) return [400, { error: `Give a vault: ${Object.keys(VAULT_TITLE).join(', ')}`, code: 'vault_invalid' }];
  const { vaults } = ctx.store;
  if (!vaults) return [404, { error: 'This proxy uses one vault only', fix: 'Run: aquaman start', code: 'vaults_unavailable' }];
  const about = action.replace('_', ' ');
  if (action === 'vault_remove') {
    const keys = await vaults.remove(name);
    // It takes away and gives nothing, so it works when the log does not.
    void ctx.audit('aquaman-vault', `${about} ${name}`);
    return [200, { status: 'removed', vault: name, keys }];
  }
  const { added, newKeys } = await vaults.names();
  if (action === 'vault_use' && newKeys === name) return [200, { status: 'used', vault: name }];
  const add = (): Promise<Reply> => recorded(ctx, 'aquaman-vault', `${about} ${name}`, async () => ({ status: 'added', vault: name, ...await vaults.add(name) }));
  // Said before anybody is asked. One that is added is looked through again: it may have been locked, or empty, the first time.
  if (name !== vaults.main && (added.includes(name) && !(await vaults.moved(name))) === (action === 'vault_add')) {
    return action === 'vault_add' ? add() : [409, { status: 'failed', error: `${VAULT_TITLE[name]} was not added`, code: 'vault_not_added', fix: `aquaman vault add ${name}` }];
  }
  if (name === vaults.main && action === 'vault_add') return [200, { status: 'added', vault: name, found: 0, left: 0 }];
  const topic = `${action}:${name}`;
  if (action === 'vault_add') {
    // Before the vault is opened: that can start its tool, which may ask the person by itself.
    const not = notNow(ctx, topic);
    if (not) return not;
    await vaults.check(name);
  }
  const answer = await question(ctx, topic, (p) => p.askVault({ action: action === 'vault_add' ? 'add' : 'use', vault: vaults.called(name), timeoutSeconds: clampPromptTimeout(body['timeout_seconds']) }), 'approved');
  if (!answer.yes) {
    await ctx.audit('aquaman-vault', `${about} ${name}`, `${answer.reply[1]['status'] ?? 'refused'}: ${about}`);
    return answer.reply;
  }
  return action === 'vault_add' ? add() : recorded(ctx, 'aquaman-vault', `${about} ${name}`, async () => { await vaults.use(name); return { status: 'used', vault: name }; });
}

async function agent(body: Record<string, unknown>, ctx: KeysContext, on: boolean): Promise<Reply> {
  const host = body['agent'];
  if (!isAgentHost(host) || !ctx.access) return [400, { error: 'Give an agent: openclaw or hermes', code: 'agent_invalid' }];
  if (!on) {
    // Not waited for, like the end of a token: it has to work when the log does not.
    void ctx.audit('aquaman-proxy', `agent off ${host}`);
    const stored = ctx.access.set(host, false);
    ctx.hangUp(host);
    try { await stored; } catch (err) {
      const why = failure(err);
      return [200, { status: 'off', agent: host, note: `${AGENT_TITLE[host]} is cut off until aquaman is restarted. The vault did not take the change, so do this again once it opens: ${why.error}` }];
    }
    return [200, { status: 'off', agent: host }];
  }
  if (!(await ctx.access.list()).includes(host)) return [200, { status: 'on', agent: host }];
  const answer = await question(ctx, `agent-on:${host}`, (p) => p.askAgent({ agent: AGENT_TITLE[host], timeoutSeconds: clampPromptTimeout(body['timeout_seconds']) }), 'approved');
  if (!answer.yes) {
    await ctx.audit('aquaman-proxy', `agent on ${host}`, `${answer.reply[1]['status'] ?? 'refused'}: agent on`);
    return answer.reply;
  }
  return recorded(ctx, 'aquaman-proxy', `agent on ${host}`, async () => { await ctx.access!.set(host, true); return { status: 'on', agent: host }; });
}
