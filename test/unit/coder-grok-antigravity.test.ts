/**
 * The Grok Build and Antigravity adapters. The events are what the two
 * terminal programs sent (`grok` 2.0.31, `agy` 1.6.5, recorded 2026-12-30)
 * and what the Grok Build app's code sends (3.36.19, read). The programs
 * themselves are run by scripts/e2e-grok-antigravity.mjs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  antigravityHookInstalled, antigravitySandboxOn, claudeHookFailsClosed, grokHookStatus, handleAntigravityHook, handleGrokHook, handlePreToolUse,
  installAntigravityHooks, installClaudeCodeHooks, installCodexHooks, installGrokHooks, uninstallAntigravityHooks, uninstallGrokHooks, sandboxSocketHint, type GrokPaths,
} from 'aquaman-coder';

const TOKEN = 'ghp_' + 'c4'.repeat(18);
let dir: string, proj: string, projectsPath: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-ga-')));
  proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  projectsPath = path.join(dir, 'projects.yaml');
  fs.writeFileSync(projectsPath, `version: 1\nprojects:\n  app:\n    paths: ["${proj}"]\n    env:\n      GITHUB_TOKEN: aquaman://github/token\n`);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const health = async () => ({ status: 'ok' });
const answers = (a: object) => ({ health, availability: async () => ({ available: [false], locked: false, ...a }) }) as any;
const UP = answers({ available: [true] });
const DOWN = { health: async () => { throw new Error('proxy down'); } } as any;
const LOCKED = answers({ locked: true });
const WAITING = answers({ unapproved: ['aquaman://github/token'] });
const EMPTY = answers({});

const CMD = `echo 'it''s' && ls`;
const WRAPPED = `aquaman-coder exec -- sh -c 'echo '\\''it'\\'''\\''s'\\'' && ls'\nexit\n${CMD}`;

const terminal = (over: object = {}) => ({ hook_event_name: 'PreToolUse', hookEventName: 'pre_tool_use', tool_name: 'run_terminal_command', tool_input: { command: CMD, description: 'x' }, cwd: proj, ...over });
const app = (over: object = {}) => ({ hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command: CMD, cwd: proj }, cursor_version: '3.36.19', workspace_roots: [proj], ...over });
const agy = (over: object = {}) => ({ hookEventName: 'PreToolUse', cwd: proj, workspacePaths: [proj], toolCall: { id: 'c1', name: 'run_command', args: { CommandLine: CMD, WaitMsBeforeAsync: 5000 } }, ...over });

describe('Grok Build, terminal program', () => {
  it('sends the whole input back with the command wrapped, and decides nothing', async () => {
    const out = (await handleGrokHook(terminal(), { broker: UP, projectsPath }) as any).hookSpecificOutput;
    expect(out.updatedInput).toEqual({ command: WRAPPED, description: 'x' });
    expect(out).not.toHaveProperty('permissionDecision');
  });
  it('refuses while aquaman is not running, with the command for this agent', async () => {
    const out = (await handleGrokHook(terminal(), { broker: DOWN, projectsPath }) as any).hookSpecificOutput;
    expect([out.permissionDecision, out.permissionDecisionReason]).toEqual(['deny', expect.stringContaining('aquaman init --agent grok-build')]);
  });
  it('replaces a token in the answer\'s own shape', async () => {
    const answer = { exit_code: 0, output_for_prompt: `t ${TOKEN}`, output: [116] };
    const out = (await handleGrokHook({ hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_response: answer })) as any;
    expect(out.hookSpecificOutput.updatedToolOutput).toEqual({ ...answer, output_for_prompt: expect.stringMatching(/^t \[REDACTED:/) });
  });
  it('the Claude Code hook, which Grok Build runs too, wraps nothing for it', async () => {
    expect(await handlePreToolUse(terminal(), { broker: UP, projectsPath })).toBeNull();
    expect(await handlePreToolUse(app(), { broker: UP, projectsPath })).toBeNull();
  });
});

describe('Grok Build, app', () => {
  /** The app blocks the call when a field has another type or name than these. */
  const FIELDS = { permission: 'string', user_message: 'string', agent_message: 'string', updated_input: 'object', additional_context: 'string' } as Record<string, string>;
  it.each([['up', () => UP], ['down', () => DOWN], ['locked', () => LOCKED], ['waiting', () => WAITING], ['empty', () => EMPTY]])('answers only fields the app takes: %s', async (_n, broker) => {
    const out = await handleGrokHook(app(), { broker: broker(), projectsPath }) as Record<string, unknown>;
    expect(Object.keys(out).length).toBeGreaterThan(0);
    for (const [k, v] of Object.entries(out)) expect(typeof v, k).toBe(FIELDS[k]);
    expect(out['permission']).toBe(_n === 'down' ? 'deny' : undefined);
  });
  it('wraps the command and keeps the rest of the input', async () => {
    expect((await handleGrokHook(app(), { broker: UP, projectsPath }) as any).updated_input).toEqual({ command: WRAPPED, cwd: proj });
  });
  it.each([
    ['working_directory', () => ({ tool_input: { command: CMD, working_directory: proj }, cwd: '/' })],
    ['the event\'s cwd', () => ({ tool_input: { command: CMD, cwd: '' }, cwd: proj })],
    ['the workspace', () => ({ tool_input: { command: CMD } })],
  ])('finds the project by %s', async (_n, over) => {
    expect(await handleGrokHook(app(over()), { broker: UP, projectsPath })).toHaveProperty('updated_input');
  });
  it('does nothing without a directory, for another tool and for another event', async () => {
    const ctx = { broker: UP, projectsPath };
    expect(await handleGrokHook(app({ tool_input: { command: CMD }, workspace_roots: null }), ctx)).toBeNull();
    expect(await handleGrokHook(app({ tool_name: 'Read' }), ctx)).toBeNull();
    expect(await handleGrokHook(app({ tool_input: undefined }), ctx)).toBeNull();
    expect(await handleGrokHook({ hook_event_name: 'stop' }, ctx)).toBeNull();
  });
  it('warns about a token it cannot take out, without repeating it', async () => {
    const out = await handleGrokHook({ hook_event_name: 'postToolUse', tool_name: 'Shell', tool_output: JSON.stringify({ output: TOKEN }) } as any) as any;
    expect(out).toEqual({ additional_context: expect.stringContaining('were not removed') });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(await handleGrokHook({ hook_event_name: 'postToolUse', tool_name: 'Shell', tool_output: 'fine' } as any)).toBeNull();
    expect(await handleGrokHook({ hook_event_name: 'postToolUse', tool_name: 'Shell' })).toBeNull();
  });
});

describe('Antigravity', () => {
  it('overwrites the command line only, and decides nothing', async () => {
    expect(await handleAntigravityHook(agy(), { broker: UP, projectsPath })).toEqual({ overwrite: { CommandLine: WRAPPED } });
    expect(await handleAntigravityHook(agy({ cwd: undefined }), { broker: UP, projectsPath })).toHaveProperty('overwrite');
  });
  it('refuses while aquaman is not running', async () => {
    expect(await handleAntigravityHook(agy(), { broker: DOWN, projectsPath })).toEqual({ decision: 'deny', reason: expect.stringContaining('aquaman init --agent antigravity') });
  });
  it.each([['locked', () => LOCKED], ['waiting', () => WAITING], ['empty', () => EMPTY]])('says nothing when there is no key to give: %s', async (_n, broker) => {
    expect(await handleAntigravityHook(agy(), { broker: broker(), projectsPath })).toBeNull();
  });
  it('does nothing for another tool, another event and outside a project', async () => {
    const ctx = { broker: UP, projectsPath };
    expect(await handleAntigravityHook(agy({ toolCall: { name: 'read_file', args: {} } }), ctx)).toBeNull();
    expect(await handleAntigravityHook(agy({ toolCall: { name: 'run_command' } }), ctx)).toBeNull();
    expect(await handleAntigravityHook(agy({ hookEventName: 'Stop' }), ctx)).toBeNull();
    expect(await handleAntigravityHook(agy({ cwd: dir, workspacePaths: [dir] }), ctx)).toBeNull();
    expect(await handleAntigravityHook(agy({ cwd: '', workspacePaths: undefined }), ctx)).toBeNull();
  });
  it('replaces a token in any tool\'s output, unless rewriting is switched off', async () => {
    const event = { hookEventName: 'PostToolUse', toolCall: { name: 'read_file' }, result: `t ${TOKEN}` };
    expect(await handleAntigravityHook(event)).toEqual({ overwriteResult: expect.stringMatching(/^t \[REDACTED:/) });
    expect(await handleAntigravityHook({ ...event, result: 'fine' })).toBeNull();
    expect(await handleAntigravityHook({ ...event, result: undefined })).toBeNull();
    process.env['AQUAMAN_DISABLE_OUTPUT_REWRITE'] = '1';
    try { expect(await handleAntigravityHook(event)).toBeNull(); } finally { delete process.env['AQUAMAN_DISABLE_OUTPUT_REWRITE']; }
  });
});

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
