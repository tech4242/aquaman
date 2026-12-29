/** What the doctors say about a file they cannot read never quotes the file. */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hermesSecretSourceRefs } from '../../packages/proxy/src/hermes/config-writer.js';
import { checksIn } from '../../packages/proxy/src/cli/checks.js';

describe('a Hermes config that does not parse', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-hermes-'));
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it.each(['KEY: made-up-value: x', '→ curl made-up-value: a: b'])('is named with its line and nothing of its text: %s', (line) => {
    fs.mkdirSync(path.join(home, '.hermes'), { recursive: true });
    fs.writeFileSync(path.join(home, '.hermes', 'config.yaml'), `a: 1\n${line}\n`);
    const { error } = hermesSecretSourceRefs(home);
    expect(error).toMatch(/config\.yaml is not valid YAML, line 2$/);
  });
});

describe('a doctor taken apart', () => {
  it('keeps the marks, the headings and what to do', () => {
    expect(checksIn('  Vault\n  ✓ opens\n  ✗ No key — run: aquaman credentials add x y\n  ✗ Off\n    → Run: aquaman start\n')).toEqual([
      { section: 'Vault', result: 'ok', text: 'opens', fix: [] },
      { section: 'Vault', result: 'problem', text: 'No key', fix: ['aquaman credentials add x y'] },
      { section: 'Vault', result: 'problem', text: 'Off', fix: ['aquaman start'] },
    ]);
  });
});
