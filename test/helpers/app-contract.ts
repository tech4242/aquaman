/**
 * The form of what the commands print with `--json`, which the Mac app reads.
 * One file per answer in test/fixtures/app-contract, from real output; the
 * app's own tests read the same files. A field that is added, goes away or
 * changes its type fails here first. After a change that is meant:
 * UPDATE_APP_CONTRACT=1 npx vitest run test/e2e/cli-keys.test.ts test/e2e/cli-agents.test.ts test/e2e/cli-vaults.test.ts
 */
import { expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const DIR = path.resolve(import.meta.dirname, '../fixtures/app-contract');

/** Every field with its type; the entries of a list count as one. */
function form(value: unknown, at = '', out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) { out.add(`${at}: list`); for (const v of value) form(v, `${at}[]`, out); }
  else if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) form(v, `${at}.${k}`, out);
  else out.add(`${at}: ${value === null ? 'null' : typeof value}`);
  return out;
}

export function expectAppContract(name: string, answer: unknown, home: string): void {
  const file = path.join(DIR, `${name}.json`);
  if (process.env['UPDATE_APP_CONTRACT']) {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(answer, null, 2).replaceAll(home, '/Users/ada')}\n`);
  }
  expect([...form(answer)].sort()).toEqual([...form(JSON.parse(fs.readFileSync(file, 'utf-8')))].sort());
}
