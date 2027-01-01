/** The settings files of Grok Build and Antigravity. What their hooks answer is in coder-hosts.test.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  antigravityHookInstalled, antigravitySandboxOn, claudeHookFailsClosed, grokHookStatus, installAntigravityHooks, installClaudeCodeHooks, installCodexHooks, installGrokHooks, uninstallAntigravityHooks, uninstallGrokHooks, sandboxSocketHint, type GrokPaths,
} from 'aquaman-coder';

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-ga-'))); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('their settings files', () => {
  const read = (f: string): any => JSON.parse(fs.readFileSync(f, 'utf-8'));
  let paths: GrokPaths, agyFile: string, keptPath: string | undefined;
  beforeEach(() => {
    paths = { terminal: path.join(dir, '.grok/hooks/aquaman.json'), app: path.join(dir, '.cursor/hooks.json') };
    agyFile = path.join(dir, '.gemini/config/hooks.json');
    keptPath = process.env['PATH'];
    process.env['PATH'] = '/usr/bin:/bin';
  });
  afterEach(() => { process.env['PATH'] = keptPath; });

  it('writes the file of each Grok Build program that is used here, once', () => {
    expect(installGrokHooks(paths).map((r) => [r.path, r.changed])).toEqual([[paths.terminal, true]]);
    expect(grokHookStatus(paths)).toEqual({ terminal: true, app: false, complete: true });
    fs.mkdirSync(path.dirname(paths.app));
    expect(grokHookStatus(paths).complete).toBe(false);
    expect(installGrokHooks(paths).map((r) => r.changed)).toEqual([false, true]);
    expect(installGrokHooks(paths).map((r) => r.changed)).toEqual([false, false]);
    expect(grokHookStatus(paths)).toEqual({ terminal: true, app: true, complete: true });
    const command = 'aquaman-coder hook --host grok-build';
    expect(read(paths.terminal).hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 30 }] }]);
    expect(read(paths.app)).toEqual({ version: 1, hooks: { preToolUse: [{ command, matcher: 'Shell', timeout: 30 }], postToolUse: [{ command, matcher: 'Shell', timeout: 30 }] } });
    expect(uninstallGrokHooks(paths).map((r) => r.changed)).toEqual([true, true]);
    expect([paths.terminal, paths.app].map((f) => fs.existsSync(f))).toEqual([false, false]);
    expect(uninstallGrokHooks(paths).map((r) => r.changed)).toEqual([false, false]);
  });
  it('with only the app here, writes only the app\'s file', () => {
    fs.mkdirSync(path.dirname(paths.app));
    expect(installGrokHooks(paths).map((r) => r.path)).toEqual([paths.app]);
    fs.writeFileSync(path.join(dir, 'grok'), '');
    process.env['PATH'] = dir;
    expect(installGrokHooks(paths).map((r) => r.path)).toEqual([paths.terminal, paths.app]);
  });
  it('leaves the person\'s own hooks as they were, before and after', () => {
    const mine = { version: 1, hooks: { preToolUse: [{ command: './mine.sh' }], stop: [{ command: './bye.sh' }] }, other: true };
    fs.mkdirSync(path.dirname(paths.app));
    fs.writeFileSync(paths.app, JSON.stringify(mine));
    installGrokHooks(paths);
    expect(read(paths.app).hooks.preToolUse).toHaveLength(2);
    uninstallGrokHooks(paths);
    expect(read(paths.app)).toEqual(mine);

    const theirs = { lint: { PreToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] }, empty: {} };
    fs.mkdirSync(path.dirname(agyFile), { recursive: true });
    fs.writeFileSync(agyFile, JSON.stringify(theirs));
    expect(installAntigravityHooks(agyFile).changed).toBe(true);
    expect(installAntigravityHooks(agyFile).changed).toBe(false);
    expect([read(agyFile).lint, antigravityHookInstalled(agyFile)]).toEqual([theirs.lint, true]);
    uninstallAntigravityHooks(agyFile);
    expect([read(agyFile), antigravityHookInstalled(agyFile)]).toEqual([theirs, false]);
  });
  it('takes only aquaman\'s handler out of a group a person shares with it', () => {
    fs.mkdirSync(path.dirname(agyFile), { recursive: true });
    fs.writeFileSync(agyFile, JSON.stringify({ mine: { PreToolUse: [{ matcher: 'x', hooks: [{ command: './a.sh' }, { command: 'aquaman coder hook' }] }] } }));
    uninstallAntigravityHooks(agyFile);
    expect(read(agyFile)).toEqual({ mine: { PreToolUse: [{ matcher: 'x', hooks: [{ command: './a.sh' }] }] } });
  });
  it.each(['{ not json', '[]', 'null'])('a file that holds %s is refused, and the other file is not written either', (text) => {
    fs.mkdirSync(path.join(dir, '.grok'));
    fs.mkdirSync(path.dirname(paths.app));
    fs.writeFileSync(paths.app, text);
    expect(() => installGrokHooks(paths)).toThrow(paths.app);
    expect(() => uninstallGrokHooks(paths)).toThrow(paths.app);
    expect([fs.readFileSync(paths.app, 'utf-8'), fs.existsSync(paths.terminal)]).toEqual([text, false]);
    expect(grokHookStatus(paths).app).toBe(false);
  });
  it('a settings file that is a link stays one, for every agent', () => {
    const kept = path.join(dir, 'dotfiles');
    fs.mkdirSync(kept);
    const link = (name: string): string => {
      fs.writeFileSync(path.join(kept, name), '{}');
      fs.symlinkSync(path.join(kept, name), path.join(dir, name));
      return path.join(dir, name);
    };
    const files = ['claude.json', 'codex.json', 'agy.json'].map(link);
    installClaudeCodeHooks({ settingsPath: files[0]!, failClosed: true });
    installCodexHooks({ hooksPath: files[1]! });
    installAntigravityHooks(files[2]!);
    for (const f of files) {
      expect(fs.lstatSync(f).isSymbolicLink(), f).toBe(true);
      expect(fs.readFileSync(path.join(kept, path.basename(f)), 'utf-8')).toContain('aquaman-coder hook');
    }
    expect(claudeHookFailsClosed(files[0]!)).toBe(true);
  });
  it('a linked file that held nothing else is emptied, and the link stays; a link to a file that is not there yet makes it', () => {
    const link = agyFile, kept = path.join(dir, 'dotfiles/hooks.json');
    fs.mkdirSync(path.dirname(link), { recursive: true }); fs.mkdirSync(path.dirname(kept));
    fs.symlinkSync(kept, link);
    installAntigravityHooks(link);
    expect(antigravityHookInstalled(kept)).toBe(true);
    uninstallAntigravityHooks(link);
    expect([fs.lstatSync(link).isSymbolicLink(), JSON.parse(fs.readFileSync(kept, 'utf-8'))]).toEqual([true, {}]);
  });

  it('knows a sandbox that is switched on, and says what to do in one', () => {
    const settings = path.join(dir, 's.json');
    expect(antigravitySandboxOn(settings)).toBe(false);
    fs.writeFileSync(settings, '{"enableTerminalSandbox":true}');
    expect(antigravitySandboxOn(settings)).toBe(true);
    fs.writeFileSync(settings, '{');
    expect(antigravitySandboxOn(settings)).toBe(false);
    expect(sandboxSocketHint('/s')).toMatch(/BypassSandbox: true/);
  });
});
