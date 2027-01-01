/**
 * What happens to a command and to a tool's output, for every agent alike.
 * How each agent is told is in coder-hosts.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BrokerError, clean, decide, withPermissionTail } from 'aquaman-coder';

const SHELL = ['/bin/bash', '/usr/bin/bash'].some((p) => fs.existsSync(p)) ? 'bash' : 'sh';
let dir: string, proj: string, projectsPath: string;
const write = (text: string): void => fs.writeFileSync(projectsPath, text);
const project = (env: string): string => `version: 1\nprojects:\n  app:\n    paths: ["${proj}"]\n    env: ${env}\n`;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-decide-')));
  proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  projectsPath = path.join(dir, 'projects.yaml');
  write(project('{ GITHUB_TOKEN: aquaman://github/token, OTHER: aquaman://github/other }'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const proxy = (answer: object | Error) => ({
  health: async () => ({ status: 'ok' }),
  availability: async () => { if (answer instanceof Error) throw answer; return { locked: false, ...answer }; },
}) as any;
const UP = proxy({ available: [true, true] });
const NONE = { available: [false, false] };
const DOWN = { health: async () => { throw new Error('proxy down. Start it with: aquaman daemon'); } } as any;
const ask = (command: unknown, broker = UP, cwd = proj) => decide('claude-code', command, cwd, { broker, projectsPath }) as Promise<any>;

describe('a command in a project', () => {
  it('runs under the wrapper, quoted for the shell, with the original after an exit', async () => {
    const command = `git push origin main && echo "it's done"`;
    const v = await ask(command);
    expect(v.run).toBe(`aquaman-coder exec --for claude-code -- ${SHELL} -c 'git push origin main && echo "it'"'"'s done"'\nexit\n${command}`);
    expect(v.tell).toMatch(/GITHUB_TOKEN, OTHER/);
  });

  it('the shell never runs what stands after the exit, and the wrapper\'s status is kept', () => {
    const run = (wrapped: string) => spawnSync('sh', ['-c', withPermissionTail(wrapped, 'echo TAIL-RAN')], { encoding: 'utf-8' });
    const ok = run(`sh -c 'echo wrapped; exit 7'`);
    expect([ok.stdout, ok.status]).toEqual(['wrapped\n', 7]);
    const missing = run('aquaman-no-such-binary exec -- true');
    expect([missing.stdout, missing.status]).toEqual(['', 127]);
  });

  it.each([
    ['aquaman-coder exec -- touch x', 'touch x'],
    ['aquaman coder exec -- touch x', 'touch x'],
    ['aquaman-coder exec touch x', 'touch x'],
    ['aquaman-coder exec --raw -- touch x', 'touch x'],
    ['aquaman-coder exec --for codex -- touch x', 'touch x'],
    ['aquaman-coder exec --raw --for=codex touch x', 'touch x'],
    ['cd a && aquaman-coder exec -- touch x', 'cd a && touch x'],
  ])('the agent wrote the wrapper itself: %s stays, and the host\'s rules see what is behind it', async (command, inside) => {
    expect(await ask(command)).toEqual({ run: `${command}\nexit\n${inside}`, own: inside });
    // Also outside a project and with no proxy: the rules are the person's either way.
    expect(await ask(command, DOWN, dir)).toEqual({ run: `${command}\nexit\n${inside}`, own: inside });
  });

  it('one key that is there is enough, also while the vault is locked for the rest', async () => {
    expect(await ask('ls', proxy({ available: [true, false], locked: true }))).toHaveProperty('run');
  });

  it('aquaman\'s own commands need no key and run as they are; the one that prints a value is wrapped, so that it is redacted', async () => {
    for (const command of ['aquaman start', 'aquaman request aquaman://a/b --env A --json', 'aquaman-coder doctor', 'aquaman']) expect(await ask(command), command).toBeNull();
    for (const command of ['aquaman get aquaman://github/token', 'aquaman start && npm test', 'aquaman keys | cat', 'aquaman keys $(npm test)', 'aquamanx start', 'aquaman start\nnpm test']) expect(await ask(command), command).toHaveProperty('run');
  });

  it('a cd by itself runs as it is, or the next command would run in the wrong folder', async () => {
    for (const command of ['cd sub', 'cd', 'cd "a b"', ' cd .. ']) expect(await ask(command), command).toBeNull();
    for (const command of ['cd sub && npm test', 'cd sub; ls', 'cdx']) expect(await ask(command), command).toHaveProperty('run');
  });

  it('OpenClaw\'s own proxy hands nothing out: refused with what starts the right one, which itself runs', async () => {
    const only = proxy(new BrokerError('The credential broker is disabled on this proxy', { code: 'broker_disabled', status: 404 }));
    expect((await ask('ls', only)).deny).toMatch(/serves OpenClaw only.*aquaman start/);
    expect(await ask('aquaman start', only)).toBeNull();
  });

  it('the proxy is told which of the keys the project routes', async () => {
    write(`${project('{ A: aquaman://openai/api_key, B: aquaman://github/token }')}    routes: { A: { url_env: A_URL } }\n`);
    let asked: unknown;
    await ask('ls', { health: async () => ({}), availability: async (refs: unknown) => { asked = refs; return { available: [true, true], locked: false }; } } as any);
    expect(asked).toEqual([{ service: 'openai', key: 'api_key', routed: true }, { service: 'github', key: 'token', routed: false }]);
  });

  it('a proxy that does not say which keys it has gets the wrapper, which stops by itself', async () => {
    expect(await ask('ls', proxy(new Error('HTTP 500')))).toHaveProperty('run');
  });

  it.each([
    ['nothing is stored', NONE, /none of them are in the vault yet.*aquaman request/],
    ['a person has not approved', { ...NONE, unapproved: ['aquaman://github/token'] }, /not yet approved aquaman:\/\/github\/token.*aquaman request aquaman:\/\/github\/token/],
    ['the vault is locked', { ...NONE, locked: true }, /vault is locked.*aquaman unlock/],
  ])('%s: it runs as it is, and the agent is told why it has no keys', async (_n, answer, said) => {
    expect(await ask('git push', proxy(answer))).toEqual({ tell: expect.stringMatching(said) });
    // The hook must not keep a person from unlocking.
    expect(await ask('aquaman unlock', proxy(answer))).toBeNull();
  });

  it('with no proxy it is refused, with the command an agent can start it with', async () => {
    const { deny } = await ask('ls', DOWN);
    expect(deny).toMatch(/proxy down.*aquaman init --agent claude-code/);
    expect(deny).not.toContain('Start it with: aquaman daemon');
    for (const command of ['echo aquaman init', 'aquamanx status', 'cd /tmp && aquaman status', './aquaman status']) expect(await ask(command, DOWN), command).toHaveProperty('deny');
  });

  it.each(['aquaman init --agent claude-code --json', 'aquaman-coder doctor --json', '  aquaman stop', 'aquaman'])('with no proxy `%s` runs: it is how the proxy is started', async (command) => {
    expect(await ask(command, DOWN)).toBeNull();
  });
});

describe('a command that is none of aquaman\'s business', () => {
  it('outside every project, in one without keys, and a call without a command', async () => {
    expect(await ask('ls', DOWN, dir)).toBeNull();
    for (const command of [undefined, '', 7, ['ls']]) expect(await ask(command)).toBeNull();
    write(project('{}'));
    expect(await ask('ls', DOWN)).toBeNull();
    fs.rmSync(projectsPath);
    expect(await ask('ls', DOWN)).toBeNull();
  });
});

describe('a list of projects that is not in order', () => {
  it('a broken project stops the commands in it and nowhere else', async () => {
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    write(`${project('{ X: not-a-reference }')}  fine:\n    paths: ["${other}"]\n    env: { A: aquaman://github/token, B: aquaman://github/b }\n`);
    expect((await ask('ls')).deny).toMatch(/app.*aquaman coder doctor/s);
    expect(await ask('aquaman coder project list')).toBeNull();
    expect(await ask('ls', UP, other)).toHaveProperty('run');
    expect(await ask('ls', UP, dir)).toBeNull();
  });

  it('a file that cannot be read stops nothing, and the agent is told', async () => {
    write('projects: [unclosed');
    expect(await ask('ls')).toEqual({ tell: expect.stringMatching(/cannot be read.*aquaman coder doctor/s) });
  });
});

describe('a tool\'s output', () => {
  const TOKEN = 'ghp_' + 'a'.repeat(36);
  it('text stays text, anything else keeps its shape, and what was found is named', () => {
    expect(clean(`t=${TOKEN} rest`)).toEqual({ output: 't=[REDACTED:github-token] rest', summary: 'github-token×1' });
    expect(clean({ stdout: 'K=AKIAIOSFODNN7EXAMPLE\n', lines: ['clean', TOKEN], exitCode: 0 })).toEqual({
      output: { stdout: 'K=[REDACTED:aws-access-key-id]\n', lines: ['clean', '[REDACTED:github-token]'], exitCode: 0 },
      summary: expect.stringMatching(/aws-access-key-id×1.*github-token×1|github-token×1.*aws-access-key-id×1/),
    });
  });
  it.each([[undefined], [null], ['fine'], [{ a: 1 }], [7]])('%j has nothing to take out', (output) => expect(clean(output)).toBeNull());
  it('a large file in base64 is left as it was, or a PDF would not open', () => {
    // Bytes that spell a token's shape once in a while, as those of a large file do.
    const data = (Buffer.alloc(900_000, 'x').toString('base64') + 'AKIAIOSFODNN7EXAMPLE').padEnd(1_300_000, 'A');
    expect(data.length % 4).toBe(0);
    expect(clean({ type: 'pdf', file: { base64: data } })).toBeNull();
  });
});
