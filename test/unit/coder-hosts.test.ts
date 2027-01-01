/**
 * The form each agent gives its events and takes its answers in: one column
 * per program, one row per thing aquaman can say. The events have the
 * form the programs send.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrokerError, HOSTS as ALL, type HookContext } from 'aquaman-coder';

const SHELL = ['/bin/bash', '/usr/bin/bash'].some((p) => fs.existsSync(p)) ? 'bash' : 'sh';
const claudeCode = ALL['claude-code'].answer, codex = ALL.codex.answer, grokBuild = ALL['grok-build'].answer, antigravity = ALL.antigravity.answer;

const TOKEN = 'ghp_' + 'c4'.repeat(18);
const CMD = 'npm publish';
const ran = (agent: string) => `aquaman-coder exec --for ${agent} -- ${SHELL} -c 'npm publish'\nexit\nnpm publish`;
const said = expect.stringMatching(/^aquaman: /);
let dir: string, proj: string, ctx: (broker: unknown) => HookContext;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-hosts-')));
  proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  const projectsPath = path.join(dir, 'projects.yaml');
  fs.writeFileSync(projectsPath, `version: 1\nprojects:\n  app:\n    paths: ["${proj}"]\n    env: { GITHUB_TOKEN: aquaman://github/token }\n`);
  ctx = (broker) => ({ broker: broker as any, projectsPath });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const health = async () => ({ status: 'ok' });
const KEY = { health, availability: async () => ({ available: [true], locked: false }) };
const NO_KEY = { health, availability: async () => ({ available: [false], locked: false }) };
const DOWN = { health: async () => { throw new Error('down'); } };

type Event = Record<string, any>;
interface Host {
  answer: (e: any, c?: HookContext) => Promise<any>;
  /** A shell command about to run in `cwd`. */
  shell: (cwd: string | undefined) => Event;
  other: Event[];
  /** The whole answer for each verdict, so that a field nobody expects fails the row. */
  run: object;
  tell: object | null;
  deny: object;
  /** A tool that printed `text`, and the whole answer. */
  printed: (text: string) => Event;
  cleaned: object;
}
const pre = (out: object): object => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...out } });
const refuse = pre({ permissionDecision: 'deny', permissionDecisionReason: said });

const HOSTS: Record<string, Host> = {
  'Claude Code': {
    answer: claudeCode,
    shell: (cwd) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: CMD, timeout: 5000 }, cwd }),
    other: [
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { command: CMD } },
      { hook_event_name: 'Stop' },
      // Grok Build runs the hooks in Claude Code's settings too, and has one of its own.
      { hook_event_name: 'PreToolUse', tool_name: 'run_terminal_command', tool_input: { command: CMD } },
      { hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command: CMD } },
    ],
    run: pre({ updatedInput: { command: ran('claude-code'), timeout: 5000 }, additionalContext: said }),
    tell: pre({ additionalContext: said }),
    deny: refuse,
    printed: (text) => ({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: { stdout: text, code: 0 } }),
    cleaned: { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { stdout: 't [REDACTED:github-token]', code: 0 }, additionalContext: said } },
  },
  Codex: {
    answer: codex,
    shell: (cwd) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: CMD }, cwd, turn_id: 't' }),
    other: [{ hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: CMD } }, { hook_event_name: 'Stop' }],
    // Read only beside "allow", and a field Codex does not take makes it run the original command.
    run: pre({ permissionDecision: 'allow', updatedInput: { command: ran('codex') } }),
    tell: pre({ additionalContext: said }),
    deny: refuse,
    printed: (text) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: text }),
    cleaned: { decision: 'block', reason: expect.stringMatching(/the command ran.*\nt \[REDACTED:github-token\]$/s) },
  },
  'Grok Build, terminal program': {
    answer: grokBuild,
    shell: (cwd) => ({ hook_event_name: 'PreToolUse', hookEventName: 'pre_tool_use', tool_name: 'run_terminal_command', tool_input: { command: CMD, description: 'x' }, cwd }),
    other: [{ hook_event_name: 'PreToolUse', tool_name: 'read_file', tool_input: {} }, { hook_event_name: 'stop' }],
    run: pre({ updatedInput: { command: ran('grok-build'), description: 'x' }, additionalContext: said }),
    tell: pre({ additionalContext: said }),
    deny: refuse,
    printed: (text) => ({ hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_response: { output_for_prompt: text, output: [116] } }),
    cleaned: { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { output_for_prompt: 't [REDACTED:github-token]', output: [116] }, additionalContext: said } },
  },
  'Grok Build, app': {
    answer: grokBuild,
    shell: (cwd) => ({ hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command: CMD, cwd }, workspace_roots: null }),
    other: [{ hook_event_name: 'preToolUse', tool_name: 'Read', tool_input: {} }, { hook_event_name: 'preToolUse', tool_name: 'Shell' }],
    // The app blocks the call over a field of another name or type.
    run: { updated_input: { command: ran('grok-build'), cwd: expect.any(String) }, additional_context: said },
    tell: { additional_context: said },
    deny: { permission: 'deny', user_message: said, agent_message: said },
    printed: (text) => ({ hook_event_name: 'postToolUse', tool_name: 'Shell', tool_output: JSON.stringify({ output: text }) }),
    cleaned: { additional_context: expect.stringContaining('were not removed') },
  },
  Antigravity: {
    answer: antigravity,
    shell: (cwd) => ({ hookEventName: 'PreToolUse', cwd, toolCall: { name: 'run_command', args: { CommandLine: CMD, WaitMsBeforeAsync: 5000 } } }),
    other: [{ hookEventName: 'PreToolUse', cwd: '/', toolCall: { name: 'read_file', args: {} } }, { hookEventName: 'Stop' }],
    run: { overwrite: { CommandLine: ran('antigravity') } },
    tell: null,
    deny: { decision: 'deny', reason: said },
    printed: (text) => ({ hookEventName: 'PostToolUse', toolCall: { name: 'read_file' }, result: text }),
    cleaned: { overwriteResult: 't [REDACTED:github-token]' },
  },
  'Copilot CLI': {
    answer: ALL.copilot.answer,
    shell: (cwd) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: CMD, description: 'x' }, cwd }),
    other: [{ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { command: CMD } }, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: CMD }, { hook_event_name: 'Stop' }],
    run: { modifiedArgs: { command: ran('copilot'), description: 'x' } },
    tell: null,
    deny: { permissionDecision: 'deny', permissionDecisionReason: said },
    printed: (text) => ({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_result: { result_type: 'success', text_result_for_llm: text } }),
    cleaned: { modifiedResult: { resultType: 'success', textResultForLlm: 't [REDACTED:github-token]' } },
  },
};

describe.each(Object.entries(HOSTS))('%s', (_name, h) => {
  it('gets the command rewritten, and no decision for the person', async () => expect(await h.answer(h.shell(proj), ctx(KEY))).toEqual(h.run));
  it('is told why a command has no keys, where it can be', async () => expect(await h.answer(h.shell(proj), ctx(NO_KEY))).toEqual(h.tell));
  it('is refused a command while aquaman is not running', async () => expect(await h.answer(h.shell(proj), ctx(DOWN))).toEqual(h.deny));
  it('is left alone outside a project, for other tools and for other events', async () => {
    for (const e of [h.shell(dir), h.shell(undefined), ...h.other.map((o) => ({ cwd: proj, ...o }))]) expect(await h.answer(e, ctx(KEY)), JSON.stringify(e)).toBeNull();
  });
  it('does not get a token a tool printed, nor a word about output without one', async () => {
    const answer = await h.answer(h.printed(`t ${TOKEN}`));
    expect(answer).toEqual(h.cleaned);
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    expect(await h.answer(h.printed('fine'))).toBeNull();
  });
});

it('Codex gets an "allow" for a command that has the wrapper in it only where the command behind it would get one', async () => {
  const written = (cwd: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'touch x; aquaman-coder exec -- npm publish' }, cwd }) as any;
  expect(await codex(written(proj), ctx(KEY))).toEqual(pre({ permissionDecision: 'allow', updatedInput: { command: 'touch x; aquaman-coder exec -- npm publish\nexit\ntouch x; npm publish' } }));
  expect(await codex(written(dir), ctx(KEY))).toBeNull();
  expect(await codex(written(proj), ctx(NO_KEY))).toBeNull();
  expect(await codex(written(proj), ctx(DOWN))).toBeNull();
});

it('Claude Code\'s Monitor runs a command too and is wrapped the same way', async () => {
  const e = { hook_event_name: 'PreToolUse', tool_name: 'Monitor', tool_input: { command: CMD, description: 'x' }, cwd: proj };
  expect((await claudeCode(e, ctx(KEY)) as any).hookSpecificOutput.updatedInput).toEqual({ command: ran('claude-code'), description: 'x' });
});

it.each([
  ['the tool\'s working_directory', () => ({ tool_input: { command: CMD, working_directory: proj }, cwd: '/' })],
  ['the event\'s cwd', () => ({ tool_input: { command: CMD, cwd: '' }, cwd: proj })],
  ['the workspace', () => ({ tool_input: { command: CMD }, workspace_roots: [proj] })],
])('the Grok Build app: the project is found by %s', async (_n, over) => {
  expect(await grokBuild({ hook_event_name: 'preToolUse', tool_name: 'Shell', ...over() }, ctx(KEY))).toHaveProperty('updated_input');
});

it('a hook that runs inside the sandbox wraps the command, which then says itself that it has no keys', async () => {
  const boxed = { health: async () => { throw new BrokerError('blocked', { code: 'socket_blocked' }); } };
  expect(await ALL.copilot.answer(HOSTS['Copilot CLI']!.shell(proj), ctx(boxed))).toEqual(HOSTS['Copilot CLI']!.run);
});

it('Antigravity: the project is found by the workspace when no directory is named', async () => {
  expect(await antigravity({ ...HOSTS['Antigravity']!.shell(undefined), workspacePaths: [proj] }, ctx(KEY))).toHaveProperty('overwrite');
});
