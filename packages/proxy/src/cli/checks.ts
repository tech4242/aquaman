/**
 * `--json` for the doctors. Each prints one line per finding, marked ✓, ✗ or
 * •, and `→` lines below it with what to do. With `--json` the same lines are
 * taken apart instead of shown, so that a program reads what a person reads.
 */

import * as fs from 'node:fs';

export interface Check { section?: string; result: 'ok' | 'problem' | 'note'; text: string; fix: string[] }

const MARK = { '✓': 'ok', '✗': 'problem', '⚠': 'problem', '•': 'note' } as const;

export function checksIn(text: string): Check[] {
  const out: Check[] = [];
  let section: string | undefined;
  // eslint-disable-next-line no-control-regex
  for (const raw of text.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const said = /^([✓✗⚠•→])\s*(.*)$/u.exec(line);
    const last = out[out.length - 1];
    if (!said) {
      // A heading stands alone; anything else goes on with the finding above it.
      if (/^ {2}\S/.test(raw) && /^[A-Z][A-Za-z ]+$/.test(line)) section = line;
      else if (last && /^ {4}/.test(raw)) last.text += ` ${line}`;
    } else if (said[1] === '→') last?.fix.push(said[2]!.replace(/^Run: /, ''));
    else out.push({ ...(section ? { section } : {}), result: MARK[said[1] as keyof typeof MARK], text: said[2]!, fix: [] });
  }
  for (const c of out) {
    // Some findings carry their fix in the same line.
    const inline = / — run: (.+)$/.exec(c.text);
    if (inline) { c.text = c.text.slice(0, inline.index); c.fix.push(inline[1]!); }
  }
  return out;
}

/** From here on nothing is printed until the process ends; then one JSON object is. */
export function printChecksAsJson(version: string): void {
  let said = '';
  const take = (...parts: unknown[]): void => { said += `${parts.join(' ')}\n`; };
  console.log = take;
  console.error = take;
  process.on('exit', (code) => {
    fs.writeSync(1, `${JSON.stringify({ v: 1, version, ok: code === 0, checks: checksIn(said) }, null, 2)}\n`);
  });
}
