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
import { vaultLines } from './vaults.js';
import { bindings } from './agents.js';
import { activityIn, usage } from './activity.js';
import { listed, noAnswer, stored, type KeyCliHelpers } from './keys.js';

const plural = (n: number): string => `${n} key${n === 1 ? '' : 's'}`;

export function registerVaultCommand(program: Command, helpers: KeyCliHelpers): void {
  const vault = program
    .command('vault')
    .description('The vaults aquaman uses, and what they hold: names and when they were used, never a key')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (opts: { json?: boolean }) => {
      const backend = loadConfig().credentials.backend;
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
      // The log names the service a value was read for, not the key, so a read is counted only where there is one it can have been.
      const only = (service: string): boolean => r.stored.filter((c) => c.service === service).length === 1;
      const held = r.stored.map((c) => {
        const own = moved.filter((k) => k.service === c.service && k.key === c.key).map((k) => k.project);
        const named = bound.filter((b) => b.service === c.service && b.key === c.key).map((b) => b.project);
        const projects = [...new Set([...own, ...named])];
        const callers = new Set(own.map((p) => `project:${p}`));
        return { ...c, vault: c.vault ?? backend, projects, ...usage(uses, (u) => u.service === c.service && (u.kind !== 'read' || only(c.service)) && (own.length ? callers.has(u.caller) : c.shared && !u.caller.startsWith('project:'))) };
      }).sort((a, b) => a.service.localeCompare(b.service) || a.key.localeCompare(b.key));
      if (opts.json) printJson({ backend, vaults, held });
      else {
        for (const v of vaults.filter((v) => v.main || v.added)) {
          const mine = held.filter((h) => h.vault === v.name);
          console.log(`${v.title}${v.asks ? ' (it may ask you when it is read)' : ''}${v.new_keys && vaults.some((o) => o.added) ? '  new keys go here' : ''}`);
          if (mine.length === 0) console.log('  It holds no key yet.');
          for (const h of mine) console.log(`  ${`${h.service}/${h.key}`.padEnd(34)} ${h.linked ? 'your own item, read only  ' : ''}${h.projects.join(', ') || (h.shared ? 'agents' : '')}${h.last_used ? `  last used ${h.last_used.slice(0, 10)}` : ''}`);
        }
        const more = vaults.filter((v) => !v.main && !v.added && v.found);
        if (more.length) console.log(`\nAlso on this computer: ${more.map((v) => `${v.title} (aquaman vault add ${v.name})`).join(', ')}`);
      }
      process.exit(0);
    });

  const change = (action: 'vault_add' | 'vault_use' | 'vault_remove', said: (r: any) => string) => async (name: string, opts: { json?: boolean; timeout?: string }): Promise<void> => {
    const json = Boolean(opts.json ?? vault.opts()['json']);
    const end = (r: Record<string, any>, code: number): never => {
      if (json) printJson(r);
      else if (code === 0) console.log(said(r));
      else { console.error(r['error'] ?? r['reason'] ?? 'The daemon did not answer'); if (r['fix']) console.error(`Fix: ${String(r['fix']).replace(/^Run: /, '')}`); }
      process.exit(code);
    };
    if (!isVaultName(name)) return end({ status: 'failed', error: `aquaman does not know a vault called ${name}`, fix: `One of: ${Object.keys(VAULT_TITLE).join(', ')}` }, 1);
    const asks = action !== 'vault_remove';
    const waits = clampPromptTimeout(Number(opts.timeout ?? PROMPT_TIMEOUT_SECONDS));
    if (asks && !json) console.log('If a window opens, answer it there.');
    const r = await helpers.proxyPost(path.join(getConfigDir(), 'proxy.sock'), KEYS_PATH, { action, vault: name, ...(asks ? { timeout_seconds: waits } : {}) }, (waits + 180) * 1000);
    if ('error' in r) { const why = noAnswer(r); return end({ status: 'failed', ...why }, why.code === 'not_running' ? 4 : 1); }
    const status = r.json?.status;
    const needs = r.json?.code === 'vault_not_ready' ? vaultLines().find((v) => v.name === name)?.needs : undefined;
    return end({ ...r.json, status: status ?? 'failed', ...(needs ? { fix: `It needs: ${needs}` } : {}) }, ({ added: 0, used: 0, removed: 0, declined: 2, pending: 3 } as Record<string, number>)[status] ?? 1);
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
  vault.command('remove <name>').description('Stop using an added vault. Nothing in it is changed, and its keys work again once it is added again')
    .option('--json', 'Print one JSON object and nothing else').addHelpText('after', CODES)
    .action(change('vault_remove', (r) => `${title(r)} is no longer used.${r.keys ? ` ${plural(r.keys)} stay${r.keys === 1 ? 's' : ''} in it, and what used ${r.keys === 1 ? 'it' : 'them'} stops working until you add it again` : ''}`));
}
