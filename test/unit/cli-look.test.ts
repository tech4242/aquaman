import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** The colours are decided when the file is loaded, so each case loads it anew. */
async function look(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const name of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'COLORFGBG']) vi.stubEnv(name, env[name]);
  return import('../../packages/proxy/src/cli/look.js');
}
const DARK = { FORCE_COLOR: '1', COLORTERM: 'truecolor' };
const aqua = (t: string) => `\x1b[38;2;47;201;195m${t}\x1b[0m`;
const pink = (t: string) => `\x1b[38;2;255;95;158m${t}\x1b[0m`;
const orange = (t: string) => `\x1b[38;2;255;163;92m${t}\x1b[0m`;
const violet = (t: string) => `\x1b[1;38;2;180;140;242m${t}\x1b[0m`;

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('colours at the terminal', () => {
  it('is the same file in both packages, apart from the sentence that says so', () => {
    const [a, b] = ['proxy', 'coder'].map((p) => fs.readFileSync(path.resolve(__dirname, `../../packages/${p}/src/cli/look.ts`), 'utf-8'));
    const code = (s: string) => s.slice(s.indexOf('type Colour'));
    expect(code(a!)).toBe(code(b!));
  });

  it.each([
    ['  ✓ Config found', `  ${aqua('✓')} Config found`],
    ['  ✗ plugin not installed', `  ${pink('✗')} plugin not installed`],
    ['  ⚠ rules without a service', `  ${orange('⚠')} rules without a service`],
    ['  • not configured', `  ${orange('•')} not configured`],
    ['    → Run: aquaman openclaw setup', `    → Run: ${aqua('aquaman openclaw setup')}`],
    ['    → hermes --version', `    → ${aqua('hermes --version')}`],
    ['Next: aquaman move ~/shop/.env', `Next: ${aqua('aquaman move ~/shop/.env')}`],
    ['  ✗ stopped: aquaman start', `  ${pink('✗')} stopped: ${aqua('aquaman start')}`],
    ['Ready to move into your vault:', violet('Ready to move into your vault:')],
    ['  All checks passed.', `  ${aqua('All checks passed.')}`],
    ['  2 issues found. Fix above', `  ${pink('2 issues found')}. Fix above`],
    ['An ordinary sentence.', 'An ordinary sentence.'],
    ['OPENAI_API_KEY=x', 'OPENAI_API_KEY=x'],
    ['', ''],
  ])('%s', async (line, painted) => {
    expect((await look(DARK)).paint(line)).toBe(painted);
  });

  it('adds nothing in a pipe, or with NO_COLOR', async () => {
    for (const env of [{}, { NO_COLOR: '1', FORCE_COLOR: '1' }, { NO_COLOR: '' }]) {
      const l = await look(env);
      expect([l.paint('  ✗ broken'), l.aqua('a'), l.heading('b')]).toEqual(['  ✗ broken', 'a', 'b']);
      const print = console.log;
      l.colourConsole();
      expect(console.log).toBe(print);
    }
  });

  it('takes darker shades on a light ground, and the 256 colours where a terminal has no more', async () => {
    expect((await look({ ...DARK, COLORFGBG: '0;15' })).aqua('a')).toBe('\x1b[38;2;11;138;136ma\x1b[0m');
    expect((await look({ FORCE_COLOR: '1' })).aqua('a')).toBe('\x1b[38;5;30ma\x1b[0m');
  });

  it('leaves JSON and anything but one text as it is', async () => {
    const said: unknown[][] = [];
    const kept = { log: console.log, error: console.error };
    console.log = (...p: unknown[]) => { said.push(p); };
    try {
      (await look(DARK)).colourConsole();
      const json = JSON.stringify({ text: 'Vault:\n  ✓ aquaman' }, null, 2);
      console.log(json);
      console.log('  ✓', 'two');
      console.log('Vault:\n  ✓ open');
      expect(said).toEqual([[json], ['  ✓', 'two'], [`${violet('Vault:')}\n  ${aqua('✓')} open`]]);
    } finally { Object.assign(console, kept); }
  });

  it('changes nothing that --json takes apart', async () => {
    const { paint } = await look(DARK);
    const { checksIn } = await import('../../packages/proxy/src/cli/checks.js');
    const lines = ['  Vault', '    ✓ Mac Keychain', '    ✗ stopped', '      → Run: aquaman start'].join('\n');
    expect(checksIn(lines.split('\n').map(paint).join('\n'))).toEqual(checksIn(lines));
  });
});
