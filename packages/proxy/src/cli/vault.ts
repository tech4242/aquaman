/** `aquaman vault`: which vault is used and what it holds for the person. Names and uses, never a value. */

import { printJson } from './json.js';
import type { Command } from 'commander';
import { loadConfig } from '../core/index.js';
import { VAULT_READ_CAN_PROMPT } from '../core/credentials/vault-cli.js';
import { bindings } from './agents.js';
import { activityIn, usage } from './activity.js';
import { listed, stored, type KeyCliHelpers } from './keys.js';

export function registerVaultCommand(program: Command, helpers: KeyCliHelpers): void {
  program
    .command('vault')
    .description('The vault aquaman uses, and what it holds: names and when they were used, never a key')
    .option('--json', 'Print one JSON object and nothing else')
    .action(async (opts: { json?: boolean }) => {
      const backend = loadConfig().credentials.backend;
      const r = await stored(helpers);
      if ('error' in r) {
        if (opts.json) printJson({ backend, held: [], ...r });
        else { console.error(r.error); if (r.fix) console.error(`Fix: ${r.fix.replace(/^Run: /, '')}`); }
        process.exit(r.code === 'not_running' ? 4 : 1);
      }
      const [moved, activity] = await Promise.all([listed(helpers), helpers.readLog().then(activityIn, () => [])]);
      // A key that a command was given is a use of it, as a request is.
      const uses = activity.map((a) => (a.kind === 'read' && a.result === 'ok' ? { ...a, sent: true } : a));
      const held = r.stored.map((c) => {
        const own = moved.filter((k) => k.service === c.service && k.key === c.key).map((k) => k.project);
        const named = bindings().filter((b) => b.service === c.service && b.key === c.key).map((b) => b.project);
        const projects = [...new Set([...own, ...named])];
        const callers = new Set(own.map((p) => `project:${p}`));
        return { ...c, projects, ...usage(uses, (u) => u.service === c.service && (own.length ? callers.has(u.caller) : c.shared && !u.caller.startsWith('project:'))) };
      }).sort((a, b) => a.service.localeCompare(b.service) || a.key.localeCompare(b.key));
      if (opts.json) printJson({ backend, held });
      else {
        console.log(`Vault: ${backend}${VAULT_READ_CAN_PROMPT.has(backend) ? ' (it may ask you when it is read)' : ''}`);
        if (held.length === 0) console.log('It holds no key yet.');
        for (const h of held) console.log(`  ${`${h.service}/${h.key}`.padEnd(34)} ${h.linked ? 'your own item, read only  ' : ''}${h.projects.join(', ') || (h.shared ? 'agents' : '')}${h.last_used ? `  last used ${h.last_used.slice(0, 10)}` : ''}`);
      }
      process.exit(0);
    });
}
