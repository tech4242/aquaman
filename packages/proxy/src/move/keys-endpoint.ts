/**
 * `POST /_keys`: the keys of projects, for the person and for the app that
 * shows them. Operator only, on the owner-only socket.
 *
 *   { action: "list" }                         what was moved, where it was, and whether it can work
 *   { action: "stored" }                       the names of what the vault holds, aquaman's own records left out
 *   { action: "move", items: [{file, name}], to?, remember? }  .env → vault, after a yes in the daemon's dialog
 *   { action: "take", host, profile, file }         an agent host's keys → vault, after a yes; its settings are not changed
 *   { action: "restore", ids: [id] }           vault → .env, after a yes in the daemon's dialog
 *   { action: "replace", id }                  a new key, typed into the daemon's dialog
 *   { action: "revoke", id }                   ends one token at once, and forgets one that was ended; nobody is asked, nothing is handed out
 *   { action: "agent_off", agent }            cuts one agent host off from every key at once; nobody is asked
 *   { action: "agent_on", agent }             gives it access again, after a yes in the daemon's dialog
 *   { action: "vault_add", vault }            uses another vault as well, after a yes in the daemon's dialog
 *   { action: "vault_use", vault }            stores new keys there, after a yes
 *   { action: "vault_remove", vault }         stops using an added vault; nobody is asked, and nothing in it is changed
 *   { action: "folders", vault }              the places inside a vault; the vault itself can ask the person
 *   { action: "vault_place", vault, folder, make?, project?, along? }  stores new keys in that place, and moves the ones of the present place there, after a yes; a project that is given the general place has none of its own again
 *   { action: "key_place", service, key, folder, make? }  moves one stored key to another place in its vault, after a yes
 *
 * No answer holds a key or a token. A program that sends one of these gets a
 * dialog in front of the person, never a change without one; the dialogs
 * share the limits of `/broker/request`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { clampPromptTimeout, unclearName, type CredentialPrompter, type InVault, type ProjectKeyItem, type ProjectKeyRequest, type PromptResult } from '../credential-prompt.js';
import type { PromptLimiter } from '../service-consent.js';
import type { ProjectToken, ProjectTokens } from '../core/credentials/project-tokens.js';
import type { CredentialStore } from '../core/credentials/store.js';
import type { CredentialBackend } from '../core/types.js';
import { AGENT_TITLE, isAgentHost, type AgentAccess, type AgentHost } from '../core/credentials/agent-access.js';
import { isFolderName, isVaultName, placeIn, vaultOf, VAULT_TITLE, VaultsError, type Place, type VaultsStore } from '../core/credentials/vaults.js';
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
        stored: (await ctx.store.list()).filter((c) => !isReservedService(c.service)).map((c) => ({ service: c.service, key: c.key, linked: c.linked !== undefined, ...(c.vault ? { vault: c.vault } : {}), ...(c.folder ? { folder: c.folder } : {}), ...(c.folder_id ? { folder_id: c.folder_id } : {}), shared: ctx.isShared(c.service, c.key) })),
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
      case 'folders': return reply(...await folders(body, ctx));
      case 'vault_place': return reply(...await place(body, ctx));
      case 'key_place': return reply(...await keyPlace(body, ctx));
      default: return reply(400, { error: 'Unknown action', fix: 'list, stored, move, take, restore, replace, revoke, agent_off, agent_on, vault_add, vault_use, vault_remove, folders, vault_place or key_place', code: 'action_unknown' });
    }
  } catch (err) {
    if (isVaultState(err)) return reply(503, ctx.lockedBody(err));
    if (err instanceof KeyError || err instanceof VaultsError) return reply(409, { status: 'failed', ...failure(err) });
    return reply(500, { status: 'failed', error: err instanceof Error ? err.message : 'The vault could not be used', code: 'vault_error', fix: 'Run: aquaman doctor' });
  }
}

type Reply = [number, Record<string, unknown>];
const ONE_VAULT: Reply = [404, { error: 'This proxy uses one vault only', fix: 'Run: aquaman start', code: 'vaults_unavailable' }];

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

/** Why this question cannot be asked right now, or null. `about` is what a no is remembered for, under each name it was asked by. */
function notNow(ctx: KeysContext, ...about: string[]): Reply | null {
  if (!ctx.prompter) {
    return [404, { error: 'This proxy shows no dialogs, so nobody can be asked', fix: 'Dialogs are shown by the aquaman daemon: aquaman start', code: 'broker_disabled' }];
  }
  const { limiter } = ctx;
  const now = Date.now();
  const declinedAt = Math.max(...about.map((a) => limiter.declinedAt.get(a) ?? 0));
  if (now - declinedAt < limiter.cooldownMs) {
    return [200, { status: 'declined', reason: `You said no to this a few minutes ago. It can be asked again in ${minutes(limiter.cooldownMs - (now - declinedAt))}`, again_in_seconds: Math.ceil((limiter.cooldownMs - (now - declinedAt)) / 1000) }];
  }
  limiter.setTimes(limiter.times().filter((t) => now - t < limiter.windowMs));
  if (limiter.isOpen()) return [200, { status: 'pending', reason: 'Another question is waiting for an answer', code: 'dialog_open' }];
  if (limiter.times().length >= limiter.maxPerWindow) {
    return [200, { status: 'pending', reason: 'Many questions were asked in a short time', code: 'dialog_limit', again_in_seconds: Math.ceil((limiter.windowMs - (now - limiter.times()[0]!)) / 1000) }];
  }
  return null;
}

async function question(ctx: KeysContext, about: string | string[], put: (prompter: CredentialPrompter) => Promise<PromptResult>, yes: 'approved' | 'entered'): Promise<{ yes: true; value?: string } | { yes: false; reply: Reply }> {
  const no = (body: Record<string, unknown>): { yes: false; reply: Reply } => ({ yes: false, reply: [200, body] });
  const topics = [about].flat();
  const before = notNow(ctx, ...topics);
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
    for (const topic of topics) limiter.declinedAt.set(topic, Date.now());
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

/** A place for a question: the vault, and where in it unless that is what the settings say. Its name is the one it had when a person agreed to it. */
export async function placeSaid(vaults: VaultsStore, place: Place): Promise<{ vault: string; into?: InVault }> {
  const vault = vaultOf(place);
  if (place === vault) return { vault: vaults.called(vault) };
  const folder = await vaults.nameOf(place);
  return { vault: vaults.called(vault, true), into: { word: 'place', folder, id: place.slice(vault.length + 1), unclear: unclearName(folder, []) } };
}

/** A place somebody asked for, as the vault has it now. */
interface Chosen { place: Place; vault: CredentialBackend; to: InVault }
/** How a place is written in the audit log. */
const logged = (place: Place): string => { const vault = vaultOf(place); return place === vault ? vault : `${vault} ${encodeURIComponent(place.slice(vault.length + 1))}`; };

/** The place somebody asked for, by its id or its name. Names come from the vault, so two that are alike are told apart by their id. */
async function chosen(vaults: VaultsStore, vault: CredentialBackend, wanted: unknown, make: boolean, from?: Place): Promise<Chosen & { from: string; home: string }> {
  if (typeof wanted !== 'string' || wanted.length > 200) throw new VaultsError('folder_invalid', 'Give the place by its name or its ID');
  const { word, can_make, folders: all } = await vaults.foldersIn(vault);
  const same = (name: string): string => name.normalize('NFKC').toLowerCase();
  const named = all.filter((f) => f.name === wanted);
  const alike = named.length ? named : all.filter((f) => same(f.name) === same(wanted));
  const found = all.find((f) => f.id === wanted) ?? (alike.length === 1 ? alike[0] : undefined);
  const about = { vault, from: all.find((f) => f.place === from)?.name ?? `its present ${word}`, home: all[0]!.name };
  if (make) {
    if (!can_make) throw new VaultsError('folder_not_made', `aquaman cannot make a ${word} in ${VAULT_TITLE[vault]}`, `Make it in ${VAULT_TITLE[vault]}, then choose it here`);
    if (!isFolderName(wanted)) throw new VaultsError('folder_invalid', 'A new name has 1 to 60 letters, digits, spaces or . _ - ( ) & + \'');
    if (found || alike.length) throw new VaultsError('folder_taken', `${VAULT_TITLE[vault]} has a ${word} with that name already`, 'Choose it in the list, or take another name');
    return { ...about, place: placeIn(vault, 'new'), to: { word, folder: wanted, id: '', make } };
  }
  if (alike.length > 1 && !found) throw new VaultsError('folder_ambiguous', `${VAULT_TITLE[vault]} has ${alike.length} called ${wanted}`, `Give its ID: ${alike.map((f) => f.id).filter(Boolean).join(', ')}`);
  if (!found) throw new VaultsError('folder_unknown', `${VAULT_TITLE[vault]} has no ${word} with that name or ID`, `To see them: aquaman vault place --vault ${vault}`);
  const unclear = unclearName(found.name, all.filter((f) => f !== found).map((f) => f.name));
  return { ...about, place: found.place, to: { word, folder: found.name, id: found.id, unclear } };
}

/** After the yes: the place itself, made now if it is a new one. */
async function settled(vaults: VaultsStore, { vault, place, to }: Chosen): Promise<Place> {
  return to.make ? placeIn(vault, (await vaults.makeFolder(vault, to.folder)).id) : place;
}

async function move(body: Record<string, unknown>, ctx: KeysContext, tokens: ProjectTokens): Promise<Reply> {
  const items = body['items'];
  const valid = Array.isArray(items) && items.length > 0 && items.length <= KEYS_PER_DIALOG
    && items.every((i) => i !== null && typeof i === 'object' && typeof i.file === 'string' && typeof i.name === 'string');
  if (!valid) return [400, { error: `Give 1 to ${KEYS_PER_DIALOG} items: { "file": "<full path>", "name": "<variable>" }`, code: 'items_invalid' }];
  const origin = ctx.origin();
  if (origin === null) return [409, { status: 'failed', error: 'The address programs send their requests to is not switched on', fix: 'Run: aquaman start', code: 'listener_off' }];
  const { to, remember } = body as { to?: { vault?: unknown; folder?: unknown }; remember?: unknown };
  const { vaults } = ctx.store;
  let goes: Chosen | undefined, place: Place | undefined;
  if (to !== undefined) {
    if (to === null || typeof to !== 'object' || !isVaultName(to.vault) || !vaults) return [400, { error: 'Give the vault as { "vault": "<name>", "folder": "<name or ID>" }', code: 'vault_invalid' }];
    const not = notNow(ctx, 'folders');
    if (not) return not;
    if (to.folder !== undefined) goes = await chosen(vaults, to.vault, to.folder, false);
    place = goes?.place ?? await vaults.within(to.vault);
    await vaults.sure(place);
  }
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
  // A project can have a place of its own. The keys of one question go to one place, so that it can name it.
  const own = vaults && place === undefined ? [...new Set(await Promise.all(plans.map((p) => vaults.placeForNew(p.project))))] : [];
  if (own.length > 1) return [409, { status: 'failed', error: 'These projects keep their new keys in different places', code: 'places_differ', fix: 'Move the keys of one project at a time' }];
  const named = place !== undefined;
  place ??= own[0];
  const projects = named && remember === true ? [...new Set(plans.map((p) => p.project))] : [];
  const into = place === undefined ? {} : goes ? { vault: vaults!.called(goes.vault, true), into: goes.to } : await placeSaid(vaults!, place);
  const answer = await ask(ctx, { action: 'move', items: asked, ...into, ...(projects.length ? { remember: projects } : {}) }, body['timeout_seconds']);
  if (!answer.yes) {
    for (const p of asked) await ctx.audit(p.service, `move ${p.project}`, `${answer.reply[1]['status'] ?? 'refused'}: move ${p.name}`);
    return answer.reply;
  }
  if (named) {
    const choose = async (): Promise<Record<string, unknown>> => { await vaults!.choose(place!, goes?.to.folder ?? await vaults!.nameOf(place!), projects); return {}; };
    const agreed = projects.length ? await recorded(ctx, 'aquaman-vault', `vault place ${logged(place!)}`, choose) : [200, await choose()] as Reply;
    if (agreed[0] !== 200) return agreed;
  }
  const where = place === undefined || place === vaults!.main ? '' : ` ${logged(place)}`;
  await changes.run(async () => {
    for (const plan of plans) {
      const { file, name } = plan;
      if (!(await ctx.audit(plan.service, `move ${plan.project}${where}`))) { results.push({ file, name, status: 'failed', ...NOT_RECORDED[1] }); continue; }
      try {
        const made = await moveKey({ store: ctx.store, tokens, credentialKey: ctx.credentialKey }, plan, origin, place);
        results.push({ file, name, status: 'moved', id: made.id, project: made.project, service: made.service });
      } catch (err) {
        const why = failure(err);
        await ctx.audit(plan.service, `move ${plan.project}${where}`, `failed: ${why.code}`);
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

async function folders(body: Record<string, unknown>, ctx: KeysContext): Promise<Reply> {
  const { vaults } = ctx.store;
  if (!isVaultName(body['vault'])) return [400, { error: `Give a vault: ${Object.keys(VAULT_TITLE).join(', ')}`, code: 'vault_invalid' }];
  if (!vaults) return ONE_VAULT;
  const { word, can_make, folders: all, projects } = await vaults.foldersIn(body['vault']);
  const now = all.find((f) => f.now);
  const keys = now ? (await vaults.keysAt(now.place)).length : 0;
  return [200, {
    v: 1, vault: body['vault'], word, can_make, folders: all.map(({ id, name, now }) => ({ id, name, now, ...(now ? { keys } : {}) })),
    projects: projects.map(({ project, place }) => ({ project, folder: all.find((f) => f.place === place)?.name ?? '' })),
  }];
}

const NOT_TRIED = { status: 'failed', code: 'not_tried', error: 'The vault did not open for the key before it, so this one was not tried', fix: 'Open the vault, then run the command again' };

/** Moves stored keys a person agreed to, each with its entry first. A vault that does not open is not asked again for each of them: it may ask the person every time. */
async function carry(ctx: KeysContext, names: string[], to: Place): Promise<Array<Record<string, unknown>>> {
  const results: Array<Record<string, unknown>> = [];
  let shut = false;
  for (const name of names) {
    if (shut) { results.push({ name, ...NOT_TRIED }); continue; }
    const [service, key] = [name.slice(0, name.indexOf('/')), name.slice(name.indexOf('/') + 1)];
    const what = `place ${key} ${logged(to)}`;
    if (!(await ctx.audit(service, what))) { results.push({ name, ...NOT_RECORDED[1] }); continue; }
    try {
      const { left } = await ctx.store.vaults!.moveTo(name, to);
      if (left) await ctx.audit(service, what, 'copy_left: the old place still has a copy');
      results.push({ name, status: 'moved', ...(left ? { copy_left: true } : {}) });
    } catch (err) {
      const why = failure(err);
      await ctx.audit(service, what, `failed: ${why.code}`);
      results.push({ name, ...why, status: 'failed' });
      shut = isVaultState(err);
    }
  }
  return results;
}

async function place(body: Record<string, unknown>, ctx: KeysContext): Promise<Reply> {
  const { vault: name, project } = body;
  const { vaults } = ctx.store;
  if (!isVaultName(name)) return [400, { error: `Give a vault: ${Object.keys(VAULT_TITLE).join(', ')}`, code: 'vault_invalid' }];
  if (project !== undefined && (typeof project !== 'string' || project === '' || project.length > 200)) return [400, { error: 'Give a project by its name', code: 'project_invalid' }];
  if (!vaults) return ONE_VAULT;
  const topic = (place: string): string => `vault_place:${name}:${place}:${project ?? ''}`;
  const spelled = topic(`?${String(body['folder'])}`);
  // Before the vault is read, which can ask the person by itself.
  const not = notNow(ctx, spelled);
  if (not) return not;
  const from = await vaults.within(name);
  const goes = await chosen(vaults, name, body['folder'], body['make'] === true, from);
  const { to } = goes;
  const changed = await vaults.changed(goes.place);
  const done = { vault: name, folder: to.folder, word: to.word, ...(project === undefined ? {} : { project }) };
  // A place that is chosen already gets what stayed behind when its keys were moved along and one could not be.
  const source = from === goes.place ? name : from;
  const along = body['along'] === true && project === undefined && source !== goes.place ? await vaults.keysAt(source) : [];
  const now = await vaults.placeForNew(project);
  if (now === goes.place && !changed && along.length === 0) return [200, { status: 'placed', ...done, results: [] }];
  const answer = await question(ctx, [topic(to.make ? `+${to.folder}` : goes.place), spelled], (p) => p.askVault({
    action: 'place', vault: vaults.called(name, true), to, from: source === from ? goes.from : goes.home, ...(project === undefined ? {} : { project }), ...(changed ? { changed } : {}),
    ...(along.length ? { keys: along } : {}), timeoutSeconds: clampPromptTimeout(body['timeout_seconds']),
  }), 'approved');
  const what = `vault place ${logged(goes.place)}`;
  if (!answer.yes) {
    await ctx.audit('aquaman-vault', what, `${answer.reply[1]['status'] ?? 'refused'}: vault place`);
    return answer.reply;
  }
  return changes.run(() => recorded(ctx, 'aquaman-vault', what, async () => {
    const at = await settled(vaults, goes);
    await vaults.choose(at, to.folder, project === undefined ? undefined : [project], changed);
    const results = await carry(ctx, along, at);
    return { status: results.every((r) => r['status'] === 'moved') ? 'placed' : 'partly', ...done, results };
  }));
}

async function keyPlace(body: Record<string, unknown>, ctx: KeysContext): Promise<Reply> {
  const { service, key } = body;
  const { vaults } = ctx.store;
  if (typeof service !== 'string' || typeof key !== 'string') return [400, { error: 'Give the service and the key', code: 'key_invalid' }];
  if (!vaults) return ONE_VAULT;
  const name = `${service}/${key}`;
  const topic = (place: string): string => `key_place:${name}:${place}`;
  const spelled = topic(`?${String(body['folder'])}`);
  const not = notNow(ctx, spelled);
  if (not) return not;
  const from = await vaults.whereIs(service, key);
  // Only what aquaman stored: an item of the person's own stays where they have it.
  if (isReservedService(service) || !(await vaults.holds(from, name))) return [404, { status: 'failed', error: `aquaman has not stored a key ${name}`, fix: 'To see them: aquaman vault', code: 'key_missing' }];
  const goes = await chosen(vaults, vaultOf(from), body['folder'], body['make'] === true, from);
  const { to } = goes;
  const done = { vault: goes.vault, folder: to.folder, word: to.word, name };
  if (!to.make && goes.place === from) return [200, { status: 'moved', ...done }];
  await vaults.sure(goes.place);
  const answer = await question(ctx, [topic(to.make ? `+${to.folder}` : goes.place), spelled], (p) => p.askVault({ action: 'move', key: name, vault: vaults.called(goes.vault, true), to, from: goes.from, timeoutSeconds: clampPromptTimeout(body['timeout_seconds']) }), 'approved');
  if (!answer.yes) {
    await ctx.audit(service, `place ${key} ${logged(goes.place)}`, `${answer.reply[1]['status'] ?? 'refused'}: move ${key}`);
    return answer.reply;
  }
  return changes.run(async () => {
    if (to.make && !(await ctx.audit('aquaman-vault', `vault make ${goes.vault}`))) return NOT_RECORDED;
    const at = await settled(vaults, goes);
    await vaults.choose(at, to.folder, []);
    const [one] = await carry(ctx, [name], at);
    return [200, { ...done, ...one! }] as Reply;
  });
}

async function take(body: Record<string, unknown>, ctx: KeysContext): Promise<Reply> {
  const { host, profile, file } = body;
  if (!isAgentHost(host) || (profile !== undefined && typeof profile !== 'string') || typeof file !== 'string') return [400, { error: 'Give a host, hermes or openclaw, and the file its settings are in', code: 'host_invalid' }];
  const read = (): ReturnType<typeof hostKeys> => hostKeys(host, profile, file);
  const found = await read();
  if (found.length === 0) return [200, { status: 'nothing', results: [] }];
  const answer = await ask(ctx, { action: 'move', items: found.map(({ name, file, project, service }) => ({ name, file, project, service })), ...(ctx.store.vaults ? await placeSaid(ctx.store.vaults, await ctx.store.vaults.placeForNew()) : {}) }, body['timeout_seconds']);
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
  if (!vaults) return ONE_VAULT;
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
  const { vault: said, into } = action === 'vault_use' ? await placeSaid(vaults, await vaults.within(name)) : { vault: vaults.called(name), into: undefined };
  const shared = { vault: said, timeoutSeconds: clampPromptTimeout(body['timeout_seconds']) };
  const answer = await question(ctx, topic, (p) => p.askVault(into ? { action: 'place', to: into, from: '', ...shared } : { action: action === 'vault_add' ? 'add' : 'use', ...shared }), 'approved');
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
