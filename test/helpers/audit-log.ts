/**
 * Reading an audit directory in tests: `chains/<id>.jsonl`, one file per
 * writing process, and the log an earlier version wrote (`current.jsonl`,
 * `archive/`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** The chain files of an audit directory, oldest first. */
export function chainFilesOf(auditDir: string): string[] {
  const dir = path.join(auditDir, 'chains');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort().map((name) => path.join(dir, name));
}

/** The entries of one file, as parsed lines. */
export function entriesOfFile(file: string): any[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

/** Every entry of every chain, in the order of their times (entries of one chain keep their order). */
export function auditEntriesOf(auditDir: string): any[] {
  const all = chainFilesOf(auditDir).flatMap((file, chain) => entriesOfFile(file).map((entry, n) => ({ entry, chain, n })));
  all.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime() || a.chain - b.chain || a.n - b.n);
  return all.map((item) => item.entry);
}

/** The whole text of every chain file, for searching what was written to disk. */
export function auditTextOf(auditDir: string): string {
  return chainFilesOf(auditDir).map((file) => fs.readFileSync(file, 'utf-8')).join('');
}
