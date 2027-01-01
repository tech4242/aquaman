/**
 * `aquaman vault`: the vaults aquaman uses and what they hold for the person
 * (names and uses, never a value), and adding another one, storing new keys
 * in it, or taking it off again.
 */

import * as path from 'node:path';
import type { Command } from 'commander';
import { printJson } from './json.js';
import { getConfigDir, loadConfig } from '../core/index.js';
import { KEYS_PATH } from '../caller.js';
import { clampPromptTimeout, PROMPT_TIMEOUT_SECONDS } from '../credential-prompt.js';
import { isVaultName, VAULT_TITLE } from '../core/credentials/vaults.js';
import { homeFolderName } from '../core/credentials/store.js';
import type { CredentialBackend } from '../core/types.js';
import { vaultLines } from './vaults.js';
import { bindings } from './agents.js';
import { activityIn, usage } from './activity.js';
import { listed, noAnswer, plain, stored, type KeyCliHelpers } from './keys.js';

/** Seconds that moving the stored keys may take after the answer: the tools of some vaults need several for each. */
const MOVES = 1800;
const plural = (n: number): string => `${n} key${n === 1 ? '' : 's'}`;

export function registerVaultCommand(program: Command, helpers: KeyCliHelpers): void {
  const vault = program
    .command('vault')
    .description('The vaults aquaman uses, and what they hold: names and when they were used, never a key')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (opts: { json?: boolean }) => {
      const { credentials } = loadConfig();
      const { backend } = credentials;
      const vaults = vaultLines();
      const r = await stored(helpers);
      if ('error' in r) {
        if (opts.json) printJson({ backend, vaults, held: [], ...r });
        else { console.error(r.error); if (r.fix) console.error(`Fix: ${r.fix.replace(/^Run: /, '')}`); }
        process.exit(r.code === 'not_running' ? 4 : 1);
      }
      const [moved, activity] = await Promise.all([listed(helpers), helpers.readLog().then(activityIn, () => [])]);
      // A key that a command was given is a use of it, as a request is.
      const uses = activity.map((a) => (a.kind === 'read' && a.result === 'ok' ? { ...a, sent: true } : a));
      const bound = bindings();
      // An entry without the key's name is counted only where there is one key it can have been.
      const only = (service: string): boolean => r.stored.filter((c) => c.service === service).length === 1;
      const held = r.stored.map((c) => {
        const own = moved.filter((k) => k.service === c.service && k.key === c.key).map((k) => k.project);
        const named = bound.filter((b) => b.service === c.service && b.key === c.key).map((b) => b.project);
        const projects = [...new Set([...own, ...named])];
        const callers = new Set(own.map((p) => `project:${p}`));
        const at = c.vault ?? backend;
        const folder = c.linked ? '' : c.folder ?? homeFolderName(at as CredentialBackend, credentials);
        return { ...c, vault: at, ...(folder ? { folder } : {}), projects, ...usage(uses, (u) => u.service === c.service && (u.kind !== 'read' || (u.keys ? u.keys.includes(c.key) : only(c.service))) && (own.length ? callers.has(u.caller) : c.shared && !u.caller.startsWith('project:'))) };
      }).sort((a, b) => a.service.localeCompare(b.service) || a.key.localeCompare(b.key));
      if (opts.json) printJson({ backend, vaults, held });
      else {
        for (const v of vaults.filter((v) => v.main || v.added)) {
          const mine = held.filter((h) => h.vault === v.name);
          console.log(`${v.title}${v.asks ? ' (it may ask you when it is read)' : ''}${v.new_keys && vaults.some((o) => o.added) ? '  new keys go here' : ''}`);
          if (mine.length === 0) console.log('  It holds no key yet.');
          // Which place inside the vault, once there is more than one.
          const places = new Set(mine.map((h) => h.folder ?? '')).size > 1 || (v.folder !== undefined && mine.some((h) => (h.folder ?? '') !== '' && h.folder !== v.folder));
          for (const h of mine) console.log(`  ${`${h.service}/${h.key}`.padEnd(34)} ${h.linked ? 'your own item, read only  ' : ''}${h.projects.join(', ') || (h.shared ? 'agents' : '')}${h.last_used ? `  last used ${h.last_used.slice(0, 10)}` : ''}${places ? `  in ${plain(h.folder ?? v.folder ?? `the ${v.word ?? 'one'} in your settings`)}` : ''}`);
        }
        const more = vaults.filter((v) => !v.main && !v.added && v.found);
        if (more.length) console.log(`\nAlso on this computer: ${more.map((v) => `${v.title} (aquaman vault add ${v.name})`).join(', ')}`);
      }
      process.exit(0);
    });

  const ending = (json: boolean, said: (r: any) => string) => (r: Record<string, any>, code: number): never => {
    if (json) printJson(r);
    else if (code === 0) console.log(said(r));
    else { console.error(plain(String(r['error'] ?? r['reason'] ?? 'The daemon did not answer'))); if (r['fix']) console.error(`Fix: ${plain(String(r['fix']).replace(/^Run: /, ''))}`); }
    process.exit(code);
  };
  const post = async (body: Record<string, unknown>, seconds: number, end: (r: Record<string, any>, code: number) => never): Promise<any> => {
    const r = await helpers.proxyPost(path.join(getConfigDir(), 'proxy.sock'), KEYS_PATH, body, seconds * 1000);
    if ('error' in r) { const why = noAnswer(r); return end({ status: 'failed', ...why }, why.code === 'not_running' ? 4 : 1); }
    return r.json ?? {};
  };

  const change = (action: 'vault_add' | 'vault_use' | 'vault_remove', said: (r: any) => string) => async (name: string, opts: { json?: boolean; timeout?: string }): Promise<void> => {
    const json = Boolean(opts.json ?? vault.opts()['json']);
    const end = ending(json, said);
    if (!isVaultName(name)) return end({ status: 'failed', error: `aquaman does not know a vault called ${name}`, fix: `One of: ${Object.keys(VAULT_TITLE).join(', ')}` }, 1);
    const asks = action !== 'vault_remove';
    const waits = clampPromptTimeout(Number(opts.timeout ?? PROMPT_TIMEOUT_SECONDS));
    if (asks && !json) console.log('If a window opens, answer it there.');
    const r = await post({ action, vault: name, ...(asks ? { timeout_seconds: waits } : {}) }, waits + 180, end);
    const needs = r.code === 'vault_not_ready' ? vaultLines().find((v) => v.name === name)?.needs : undefined;
    return end({ ...r, status: r.status ?? 'failed', ...(needs ? { fix: `It needs: ${needs}` } : {}) }, ({ added: 0, used: 0, removed: 0, declined: 2, pending: 3 } as Record<string, number>)[r.status] ?? 1);
  };
  const title = (r: any): string => VAULT_TITLE[r.vault as keyof typeof VAULT_TITLE];
  const CODES = '\nExit codes: 0 done, 1 not possible, 2 a person said no, 3 nobody answered, 4 the daemon is not running.';
  vault.command('add <name>').description('Use another vault as well. Keys aquaman stored there before are used again. A person approves it in a dialog')
    .option('--timeout <seconds>', 'How long the dialog waits for an answer', String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else').addHelpText('after', CODES)
    .action(change('vault_add', (r) => `${title(r)} is added${r.found ? `, with ${plural(r.found)} aquaman stored there before` : ''}.${r.left ? ` ${plural(r.left)} there ${r.left === 1 ? 'has' : 'have'} the name of a key in another vault, and ${r.left === 1 ? 'is' : 'are'} not used.` : ''} To store new keys there: aquaman vault use ${r.vault}`));
  vault.command('use <name>').description('Store new keys in this vault. Keys that are stored already stay where they are. A person approves it in a dialog')
    .option('--timeout <seconds>', 'How long the dialog waits for an answer', String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else').addHelpText('after', CODES)
    .action(change('vault_use', (r) => `New keys go to ${title(r)} now`));
  const moved = (r: any): string[] => (r.results ?? [r]).flatMap((one: any) => (one.copy_left ? [`  • ${one.name}: a copy stayed at the old place, because the vault did not delete it. Delete it there yourself.`] : one.status === 'failed' ? [`  ✗ ${plain(String(one.name))} stays where it is: ${plain(String(one.error))}`] : []));
  vault.command('place [folder]').description('Choose the 1Password vault, the Bitwarden or Keeper folder, or the HashiCorp secrets engine that new keys go to, and move the stored ones there. Without a name: list them')
    .option('--vault <name>', 'In which vault, when it is not the one new keys go to')
    .option('--keep-stored', 'Leave the stored keys where they are')
    .option('--project <name>', 'Only for new keys of this project. Give the place all new keys go to, and it has none of its own again')
    .option('--create', 'Make it first')
    .option('--timeout <seconds>', 'How long the dialog waits for an answer', String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else').addHelpText('after', CODES)
    .action(async (folder: string | undefined, opts: { vault?: string; keepStored?: boolean; project?: string; create?: boolean; json?: boolean; timeout: string }) => {
      const json = Boolean(opts.json ?? vault.opts()['json']);
      const name = opts.vault ?? vaultLines().find((v) => v.new_keys)!.name;
      const end = ending(json, (r) => r.folders
        ? [`In ${title(r)}:`, ...r.folders.map((f: any) => `  ${plain(f.name)}${f.now ? '  new keys go here' : ''}${r.folders.some((o: any) => o !== f && o.name === f.name) && f.id ? `  ID ${f.id}` : ''}`), ...(r.projects ?? []).map((p: any) => `  New keys of the project ${plain(p.project)} go to ${plain(p.folder || 'a place that is no longer there')}`), `To choose one: aquaman vault place <name>${name === vaultLines().find((v) => v.new_keys)!.name ? '' : ` --vault ${name}`}`].join('\n')
        : [`New keys${r.project ? ` of ${plain(r.project)}` : ''} go to ${plain(r.folder)} in ${title(r)} now.${r.results?.length ? ` ${plural(r.results.filter((o: any) => o.status === 'moved').length)} moved there.` : ''}`, ...moved(r)].join('\n'));
      if (!isVaultName(name)) return end({ status: 'failed', error: `aquaman does not know a vault called ${name}`, fix: `One of: ${Object.keys(VAULT_TITLE).join(', ')}` }, 1);
      if (folder === undefined) {
        if (opts.project !== undefined || opts.create || opts.keepStored) return end({ status: 'failed', error: 'Name the place as well', fix: 'To see them: aquaman vault place' }, 1);
        const r = await post({ action: 'folders', vault: name }, 180, end);
        return end(r.folders ? r : { ...r, status: 'failed' }, r.folders ? 0 : 1);
      }
      const waits = clampPromptTimeout(Number(opts.timeout));
      if (!json) console.log('If a window opens, answer it there.');
      const r = await post({ action: 'vault_place', vault: name, folder, along: opts.keepStored !== true, ...(opts.create ? { make: true } : {}), ...(opts.project === undefined ? {} : { project: opts.project }), timeout_seconds: waits }, waits + MOVES, end);
      if (r.status === 'partly' && !json) { console.error(`New keys go to ${plain(r.folder)} now.`); for (const line of moved(r)) console.error(line); process.exit(1); }
      return end({ ...r, status: r.status ?? 'failed' }, ({ placed: 0, declined: 2, pending: 3 } as Record<string, number>)[r.status] ?? 1);
    });
  vault.command('move <key> <folder>').description('Move one stored key, <service>/<key>, to another place in its vault. What uses it goes on. A person approves it in a dialog')
    .option('--create', 'Make that place first')
    .option('--timeout <seconds>', 'How long the dialog waits for an answer', String(PROMPT_TIMEOUT_SECONDS))
    .option('--json', 'Print one JSON object and nothing else').addHelpText('after', CODES)
    .action(async (name: string, folder: string, opts: { create?: boolean; json?: boolean; timeout: string }) => {
      const json = Boolean(opts.json ?? vault.opts()['json']);
      const end = ending(json, (r) => [`${plain(r.name)} is in ${plain(r.folder)} now`, ...moved(r)].join('\n'));
      const at = name.indexOf('/');
      if (at < 1) return end({ status: 'failed', error: 'Give the key as <service>/<key>', fix: 'To see them: aquaman vault' }, 1);
      const waits = clampPromptTimeout(Number(opts.timeout));
      if (!json) console.log('If a window opens, answer it there.');
      const r = await post({ action: 'key_place', service: name.slice(0, at), key: name.slice(at + 1), folder, ...(opts.create ? { make: true } : {}), timeout_seconds: waits }, waits + MOVES, end);
      return end({ ...r, status: r.status ?? 'failed' }, ({ moved: 0, declined: 2, pending: 3 } as Record<string, number>)[r.status] ?? 1);
    });
  vault.command('remove <name>').description('Stop using an added vault. Nothing in it is changed, and its keys work again once it is added again')
    .option('--json', 'Print one JSON object and nothing else').addHelpText('after', CODES)
    .action(change('vault_remove', (r) => `${title(r)} is no longer used.${r.keys ? ` ${plural(r.keys)} stay${r.keys === 1 ? 's' : ''} in it, and what used ${r.keys === 1 ? 'it' : 'them'} stops working until you add it again` : ''}`));
}
