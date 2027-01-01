/** A file somebody else wrote does not hold a scan up. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { scanForKeys } from '../../packages/proxy/src/move/scan.js';
import { looksMadeUp } from '../../packages/proxy/src/move/kinds.js';
import { planTogether } from '../../packages/proxy/src/move/keys.js';
import { BUILTIN_PATTERNS, createStreamRedactor, redact } from 'aquaman-proxy';

let dir: string;
const hex = (n: number): string => { for (;;) { const t = randomBytes(n * 2).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n); if (t.length === n && !/(.)\1{3}|your|fake|demo|xxxx/i.test(t)) return t; } };
const many = (n: number): string => Array.from({ length: n }, (_, i) => `OPENAI_KEY_${i}=${'sk-' + 'proj-' + hex(60)}\n`).join('') + `OPENAI_API_KEY=${'sk-' + 'proj-' + hex(60)}\n`;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-many-'))); fs.writeFileSync(path.join(dir, 'package.json'), '{}'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('hundreds of keys in one file: the scan ends, lists all of them and offers none to move', async () => {
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, many(400));
  const from = Date.now();
  const found = scanForKeys({ envs: [file], home: dir });
  expect(Date.now() - from).toBeLessThan(8000);
  expect(found.keys).toHaveLength(401);
  expect(found.keys.some((k) => k.action === 'move')).toBe(false);
  await expect(planTogether(file, 'OPENAI_API_KEY', 'http://127.0.0.1:8585')).rejects.toMatchObject({ code: 'not_movable', message: expect.stringContaining('more than 10 keys') });
});

it('out of time: every key is listed, what was not looked at is said, and so is the time', () => {
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, many(3));
  const found = scanForKeys({ envs: [file], home: dir, budgetMs: -1 });
  expect(found.unread.time).toBe(true);
  expect(found.keys.every((k) => k.action === 'stays' && /ran out of time/.test(k.why!))).toBe(true);
});

it('every kind of key that a scan finds is taken out of output, also when it arrives in pieces', () => {
  const kinds: Record<string, string> = {
    'telegram-token': '1234567890' + ':AA' + hex(33), 'huggingface-token': 'hf' + '_' + hex(34), 'groq-key': 'gsk' + '_' + hex(52),
    'xai-key': 'xai' + '-' + hex(80), 'perplexity-key': 'pplx' + '-' + hex(48), 'sendgrid-key': 'SG' + '.' + hex(22) + '.' + hex(43),
  };
  for (const [kind, value] of Object.entries(kinds)) {
    const text = `KEY=${value}\nnext line\n`;
    const clean = `KEY=[REDACTED:${kind}]\nnext line\n`;
    expect(redact(text).output).toBe(clean);
    for (const size of [1, 7, 13]) {
      const r = createStreamRedactor(BUILTIN_PATTERNS);
      let out = '';
      for (let i = 0; i < text.length; i += size) out += r.push(text.slice(i, i + size));
      expect(out + r.end()).toBe(clean);
    }
  }
});

it('a word of four letters in the middle of a random key is chance, and at its start or in a short one it is not', () => {
  const real = 'gsk' + '_' + `Zq7Lx2Vb9N${'dEmO'}${hex(38)}`;
  expect(looksMadeUp(real)).toBe(false);
  for (const made of ['gsk' + '_' + `demo${hex(48)}`, 'sk-' + 'your-key-goes-here-Zq7Lx2']) expect(looksMadeUp(made)).toBe(true);
});
