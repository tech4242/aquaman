/**
 * E2E: the aquaman-coder CLI surfaces that had no test: `setup <agent>`,
 * `doctor`, `status`, `project list`, the stdio `hook` entry point, and the
 * human-readable (non --json) output of `init` and `bind`.
 *
 * Every run gets its own HOME, AQUAMAN_CONFIG_DIR and CODEX_HOME and a PATH
 * that holds no real `claude` or `codex`. The broker is a small HTTP server on
 * the config dir's proxy.sock, in this process, so each answer the daemon can
 * give (found, not stored, not declared, broker off) can be produced on demand.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

const SHELL = ['/bin/bash', '/usr/bin/bash'].some((p) => fs.existsSync(p)) ? 'bash' : 'sh';
const VERSION: string = JSON.parse(fs.readFileSync(path.resolve('packages/coder/package.json'), 'utf-8')).version;
const CLI_PATH = path.resolve('packages/coder/src/cli/index.ts');
const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
const T = 120_000;
const darwin = process.platform === 'darwin';

interface Run { code: number | null; stdout: string; stderr: string; out: string }

describe('aquaman-coder CLI', () => {
  let base: string;
  let home: string;
  let cfg: string;
  let codexHome: string;
  let bin: string;
  let proj: string;
  let server: http.Server | null = null;
  /** ref -> value, or a refusal `{ status, body }`. Anything missing is a plain 404. */
  let vault: Record<string, string | { status: number; body: unknown }>;
  let requests: Array<{ method: string; url: string; body: any }>;

  const sock = () => path.join(cfg, 'proxy.sock');
  const settingsPath = () => path.join(home, '.claude', 'settings.json');
  const hooksPath = () => path.join(codexHome, 'hooks.json');
  const projectsPath = () => path.join(cfg, 'projects.yaml');

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqc-')));
    home = path.join(base, 'h');
    cfg = path.join(base, 'a');
    codexHome = path.join(base, 'cx');
    bin = path.join(base, 'bin');
    proj = path.join(base, 'proj');
    for (const d of [home, cfg, codexHome, bin, proj]) fs.mkdirSync(d);
    vault = {};
    requests = [];
  });

  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    fs.rmSync(base, { recursive: true, force: true });
  });

  function run(args: string[], opts: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}): Promise<Run> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [TSX, CLI_PATH, ...args], {
        cwd: opts.cwd ?? proj,
        env: {
          ...process.env,
          HOME: home,
          AQUAMAN_CONFIG_DIR: cfg,
          CODEX_HOME: codexHome,
          // No real claude/codex: only the private bin and the system basics.
          PATH: `${bin}:/usr/bin:/bin`,
          NO_COLOR: '1',
          ...opts.env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
      child.stdin.end(opts.stdin ?? '');
    });
  }

  function startBroker(): Promise<void> {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : undefined;
        requests.push({ method: req.method!, url: req.url!, body });
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.url === '/_health') return send(200, { status: 'ok', version: VERSION });
        if (req.url === '/broker/resolve') {
          const entry = vault[`${body.service}/${body.key}`];
          if (typeof entry === 'string') return send(200, { value: entry, expires_at: new Date(Date.now() + 60_000).toISOString() });
          if (entry) return send(entry.status, entry.body);
          return send(404, { error: `Credential not found: ${body.service}/${body.key}` });
        }
        if (req.url === '/broker/available') {
          const waits = body.refs.filter((r: any) => (vault[`${r.service}/${r.key}`] as any)?.body?.code === 'broker_ref_unapproved');
          return send(200, {
            available: body.refs.map((r: any) => typeof vault[`${r.service}/${r.key}`] === 'string'),
            ...(waits.length ? { unapproved: waits.map((r: any) => `aquaman://${r.service}/${r.key}`) } : {}),
          });
        }
        send(404, { error: 'not found' });
      });
    });
    return new Promise((resolve) => server!.listen(sock(), () => resolve()));
  }

  function writeProjects(projects: Record<string, unknown>) {
    fs.writeFileSync(projectsPath(), JSON.stringify({ version: 1, projects }), { mode: 0o600 });
  }
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));

  // ---------------- no arguments ----------------

  it('prints the help when run with no arguments', async () => {
    const r = await run([]);
    expect(r.stdout).toContain('Usage: aquaman-coder');
    expect(r.stdout).toContain('doctor');
    expect(r.stdout).toContain('setup [options] <agent>');
    expect(r.code).toBe(0);
  }, T);

  // ---------------- setup ----------------

  describe('setup', () => {
    it('codex: installs the hook into $CODEX_HOME/hooks.json, prints the trust step and the sandbox profile, and uninstalls', async () => {
      const first = await run(['setup', 'codex']);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain(`Installed aquaman-coder hook -> ${hooksPath()}`);
      expect(first.stdout).toContain('trust the aquaman hooks');
      // The sandbox note names this install's config.toml, not the default one.
      expect(first.stdout).toContain(`add to ${path.join(codexHome, 'config.toml')}`);
      expect(first.stdout).toContain('enabled = true');
      const hooks = readJson(hooksPath()).hooks;
      expect(hooks.PreToolUse[0].hooks[0].command).toBe('aquaman-coder hook --host codex');
      expect(hooks.PostToolUse[0].hooks[0].command).toBe('aquaman-coder hook --host codex');
      // Setup never writes config.toml.
      expect(fs.existsSync(path.join(codexHome, 'config.toml'))).toBe(false);

      const again = await run(['setup', 'codex']);
      expect(again.stdout).toContain(`No changes needed (${hooksPath()})`);

      const removed = await run(['setup', 'codex', '--uninstall']);
      expect(removed.code).toBe(0);
      expect(removed.stdout).toContain(`Removed aquaman-coder hook -> ${hooksPath()}`);
      expect(removed.stdout).not.toContain('sandbox');
      expect(readJson(hooksPath()).hooks).toBeUndefined();
    }, T);

    it('refuses an agent it does not know and writes nothing', async () => {
      const r = await run(['setup', 'cursor']);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('Unsupported agent "cursor". Supported: claude-code, codex, grok-build, antigravity, copilot');
      expect(fs.existsSync(settingsPath())).toBe(false);
      expect(fs.existsSync(hooksPath())).toBe(false);
    }, T);

    it('claude-code: installs both hooks, reports the sandbox socket, is idempotent, and uninstalls', async () => {
      const first = await run(['setup', 'claude-code']);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain(`Installed aquaman-coder hook -> ${settingsPath()}`);
      const settings = readJson(settingsPath());
      expect(JSON.stringify(settings.hooks.PreToolUse)).toContain('aquaman-coder hook');
      expect(JSON.stringify(settings.hooks.PostToolUse)).toContain('aquaman-coder hook');
      // Fail-open unless asked.
      expect(JSON.stringify(settings)).not.toContain('onFailure');
      if (darwin) {
        expect(first.stdout).toContain(`Claude Code's sandbox lets commands reach aquaman (sandbox.network.allowUnixSockets: ${sock()})`);
        expect(settings.sandbox.network.allowUnixSockets).toEqual([sock()]);
        // Never the directory, never everything, and the sandbox itself is not switched on.
        expect(settings.sandbox.network.allowAllUnixSockets).toBeUndefined();
        expect(settings.sandbox.enabled).toBeUndefined();
      } else {
        expect(first.stdout).toContain('On Linux/WSL2 Claude Code ignores sandbox.network.allowUnixSockets');
      }

      const again = await run(['setup', 'claude-code']);
      expect(again.code).toBe(0);
      expect(again.stdout).toContain(`No changes needed (${settingsPath()})`);

      const removed = await run(['setup', 'claude-code', '--uninstall']);
      expect(removed.code).toBe(0);
      expect(removed.stdout).toContain(`Removed aquaman-coder hook -> ${settingsPath()}`);
      expect(removed.stdout).not.toContain('sandbox');
      expect(fs.readFileSync(settingsPath(), 'utf-8')).not.toContain('aquaman');
    }, T);

    it('--fail-closed sets onFailure: block on PreToolUse only, --no-fail-closed takes it off, and no other agent has it', async () => {
      expect((await run(['setup', 'claude-code', '--fail-closed'])).code).toBe(0);
      const { PreToolUse, PostToolUse } = readJson(settingsPath()).hooks;
      expect([PreToolUse[0].hooks[0].onFailure, PostToolUse[0].hooks[0].onFailure]).toEqual(['block', undefined]);
      expect((await run(['setup', 'claude-code', '--no-fail-closed'])).code).toBe(0);
      expect(fs.readFileSync(settingsPath(), 'utf-8')).not.toContain('onFailure');
      const codex = await run(['setup', 'codex', '--fail-closed']);
      expect([codex.code, codex.stderr.trim(), fs.existsSync(hooksPath())]).toEqual([1, 'Codex has no setting for a hook that cannot run', false]);
    }, T);

    it('brings the skill with the hook, and takes it away with the last agent that reads it', async () => {
      const skill = (at: string) => fs.existsSync(path.join(home, at, 'skills', 'aquaman-credentials', 'SKILL.md'));
      await run(['setup', 'claude-code']);
      await run(['setup', 'codex']);
      await run(['setup', 'antigravity']);
      expect([skill('.claude'), skill('.agents')]).toEqual([true, true]);
      await run(['setup', 'claude-code', '--uninstall']);
      await run(['setup', 'codex', '--uninstall']);
      expect([skill('.claude'), skill('.agents')]).toEqual([false, true]);
      await run(['setup', 'antigravity', '--uninstall']);
      expect(skill('.agents')).toBe(false);
    }, T);

    it('writes to the folder CLAUDE_CONFIG_DIR names, and only there', async () => {
      const own = path.join(base, 'own');
      expect((await run(['setup', 'claude-code'], { env: { CLAUDE_CONFIG_DIR: own } })).code).toBe(0);
      expect([fs.existsSync(path.join(own, 'settings.json')), fs.existsSync(path.join(own, 'skills', 'aquaman-credentials', 'SKILL.md')), fs.existsSync(path.join(home, '.claude'))]).toEqual([true, true, false]);
    }, T);
  });

  // ---------------- project ----------------

  describe('project', () => {
    it('list says how to add one when there are none, then lists paths and references', async () => {
      const empty = await run(['project', 'list']);
      expect(empty.code).toBe(0);
      expect(empty.stdout).toContain('No projects configured.');
      expect(empty.stdout).toContain('aquaman-coder project add <name> --path . --env KEY=aquaman://service/key');

      writeProjects({
        app: { paths: ['/code/app', '/code/app-wt'], env: { GITHUB_TOKEN: 'aquaman://github/token' } },
        other: { paths: ['/code/other'], env: {} },
      });
      const listed = await run(['project', 'list']);
      expect(listed.code).toBe(0);
      expect(listed.stdout.split('\n').filter(Boolean)).toEqual([
        'app',
        '  path: /code/app',
        '  path: /code/app-wt',
        '  env:  GITHUB_TOKEN = aquaman://github/token',
        'other',
        '  path: /code/other',
      ]);
    }, T);

    it('add refuses an --env without "=" or with a bad reference, and writes nothing', async () => {
      const noEq = await run(['project', 'add', 'app', '--env', 'GITHUB_TOKEN']);
      expect(noEq.code).toBe(1);
      expect(noEq.stderr).toContain('Bad --env "GITHUB_TOKEN". Expected NAME=aquaman://service/key');

      const badRef = await run(['project', 'add', 'app', '--env', 'GITHUB_TOKEN=ghp_literal']);
      expect(badRef.code).toBe(1);
      expect(badRef.stderr).toContain('Bad reference "ghp_literal". Expected aquaman://service/key');
      expect(fs.existsSync(projectsPath())).toBe(false);
    }, T);

    it('add without --path uses the current directory', async () => {
      const r = await run(['project', 'add', 'here', '--env', 'A=aquaman://a/k']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Added project "here" -> ${projectsPath()}`);
      expect(parseYaml(fs.readFileSync(projectsPath(), 'utf-8')).projects.here).toEqual({ paths: [proj], env: { A: 'aquaman://a/k' } });
    }, T);

    it('remove fails on an unknown project and deletes a known one', async () => {
      writeProjects({ app: { paths: ['/code/app'], env: {} }, keep: { paths: ['/code/keep'], env: {} } });
      const missing = await run(['project', 'remove', 'nope']);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('Project "nope" not found');

      const removed = await run(['project', 'remove', 'app']);
      expect(removed.code).toBe(0);
      expect(removed.stdout).toContain('Removed project "app"');
      expect(Object.keys(parseYaml(fs.readFileSync(projectsPath(), 'utf-8')).projects)).toEqual(['keep']);
    }, T);
  });

  // ---------------- exec ----------------

  describe('exec', () => {
    it('refuses to run outside any project', async () => {
      const marker = path.join(base, 'ran');
      const r = await run(['exec', '--', '/usr/bin/touch', marker]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`No aquaman project covers ${proj}.`);
      expect(r.stderr).toContain('aquaman');
      expect(fs.existsSync(marker)).toBe(false);
    }, T);

    it('reports a command that cannot be started', async () => {
      writeProjects({ app: { paths: [proj], env: {} } });
      const r = await run(['exec', '--', 'aquaman-no-such-command-xyz']);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('Failed to spawn "aquaman-no-such-command-xyz"');
    }, T);

    it('injects the resolved value into the command only, and redacts it from the output', async () => {
      const value = 'plain-value-with-no-known-shape-7731';
      vault['github/token'] = value;
      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token' } } });
      await startBroker();
      const r = await run(['exec', '--', '/bin/sh', '-c', 'echo "len=${#GITHUB_TOKEN} v=$GITHUB_TOKEN"; exit 7']);
      expect(r.code).toBe(7);
      expect(r.stdout).toContain(`len=${value.length} `);
      expect(r.out).not.toContain(value);
      expect(requests.find((q) => q.url === '/broker/resolve')!.body).toMatchObject({ service: 'github', key: 'token' });
    }, T);
  });

  // ---------------- init / bind, human-readable ----------------

  describe('init and bind without --json', () => {
    it('init rejects an unknown agent in plain text', async () => {
      const r = await run(['init', '--agent', 'cursor']);
      expect(r.code).toBe(1);
      expect(r.stderr.trim()).toBe('Unsupported agent "cursor". Supported: claude-code, codex, grok-build, antigravity, copilot');
      expect(r.stdout).toBe('');
      expect(fs.existsSync(projectsPath())).toBe(false);
    }, T);

    it('init --agent claude-code prints the project, hooks, skill, instructions and the restart step', async () => {
      const r = await run(['init', '--agent', 'claude-code']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Project "proj" covers ${proj}`);
      expect(r.stdout).toContain(`Hooks: ${settingsPath()}`);
      expect(r.stdout).toContain(`Skill: ${path.join(home, '.claude', 'skills', 'aquaman-credentials', 'SKILL.md')}`);
      expect(r.stdout).toContain(`Instructions: ${path.join(proj, 'CLAUDE.md')}`);
      expect(r.stdout).toContain('A person needs to: restart Claude Code');
      expect(fs.existsSync(path.join(proj, 'CLAUDE.md'))).toBe(true);
      expect(fs.readFileSync(settingsPath(), 'utf-8')).toContain('aquaman-coder hook');
    }, T);

    it('init --agent codex --no-hooks prints the exec form and the sandbox step, and installs no hook', async () => {
      const r = await run(['init', '--agent', 'codex', '--no-hooks', '--no-skill', '--no-instructions']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Hooks: none. Run commands that need credentials as: aquaman-coder exec -- <command>');
      expect(r.stdout).toContain("A person needs to: let Codex's sandbox reach the proxy socket");
      expect(r.stdout).not.toContain('Skill:');
      expect(r.stdout).not.toContain('Instructions:');
      expect(fs.existsSync(hooksPath())).toBe(false);
      expect(fs.existsSync(path.join(proj, 'AGENTS.md'))).toBe(false);
    }, T);

    it('bind prints the error and its fix on stderr, checks, and binds with and without a route', async () => {
      const bad = await run(['bind', '1BAD=aquaman://github/token']);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain('Bad binding "1BAD=aquaman://github/token". Expected NAME=aquaman://service/key');

      const nowhere = await run(['bind', 'GITHUB_TOKEN=aquaman://github/token']);
      expect(nowhere.code).toBe(1);
      expect(nowhere.stderr).toContain(`No aquaman project covers ${proj}`);
      expect(nowhere.stderr).toContain('Fix: Run from the project directory');
      // bind never creates a project.
      expect(fs.existsSync(projectsPath())).toBe(false);

      writeProjects({ app: { paths: [proj], env: {} } });
      const check = await run(['bind', 'GITHUB_TOKEN=aquaman://github/token', '--check']);
      expect(check.code).toBe(0);
      expect(check.stdout).toContain('GITHUB_TOKEN -> aquaman://github/token can be bound in project "app"');
      expect(parseYaml(fs.readFileSync(projectsPath(), 'utf-8')).projects.app.env).toEqual({});

      const plain = await run(['bind', 'GITHUB_TOKEN=aquaman://github/token']);
      expect(plain.code).toBe(0);
      expect(plain.stdout).toContain('GITHUB_TOKEN -> aquaman://github/token in project "app"');

      const routed = await run(['bind', 'OPENAI_API_KEY=aquaman://openai/api_key', '--via-proxy', 'OPENAI_BASE_URL']);
      expect(routed.code).toBe(0);
      expect(routed.stdout).toContain('OPENAI_API_KEY -> aquaman://openai/api_key through the proxy in project "app" (OPENAI_BASE_URL gets the proxy URL)');
      expect(parseYaml(fs.readFileSync(projectsPath(), 'utf-8')).projects.app).toEqual({
        paths: [proj],
        env: { GITHUB_TOKEN: 'aquaman://github/token', OPENAI_API_KEY: 'aquaman://openai/api_key' },
        routes: { OPENAI_API_KEY: { url_env: 'OPENAI_BASE_URL', base_path: '/v1' } },
      });
    }, T);
  });

  // ---------------- hook ----------------

  describe('hook (stdio)', () => {
    const pre = (command: string, extra: Record<string, unknown> = {}) => JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'd' }, cwd: proj, ...extra,
    });

    it('rejects an unknown --host with exit 2 before reading anything', async () => {
      const r = await run(['hook', '--host', 'cursor'], { stdin: pre('ls') });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('aquaman-coder: unknown --host cursor');
      expect(r.stdout).toBe('');
    }, T);

    it('exits 2 with a message on stdin that is not JSON', async () => {
      const r = await run(['hook'], { stdin: '{not json' });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('aquaman-coder: hook failed: malformed hook input');
      expect(r.stdout).toBe('');
    }, T);

    it('prints nothing and exits 0 for an event it does not handle, and for a tool it ignores', async () => {
      const other = await run(['hook'], { stdin: JSON.stringify({ hook_event_name: 'SessionStart', cwd: proj }) });
      expect(other).toMatchObject({ code: 0, stdout: '' });

      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token' } } });
      const read = await run(['hook'], { stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/x' }, cwd: proj }) });
      expect(read).toMatchObject({ code: 0, stdout: '' });
    }, T);

    it('PreToolUse: wraps a Bash command with the permission tail and prints schema-valid JSON', async () => {
      vault['github/token'] = 'v';
      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token' } } });
      await startBroker();
      const r = await run(['hook'], { stdin: pre("git push 'origin'") });
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout).hookSpecificOutput;
      expect(out.hookEventName).toBe('PreToolUse');
      expect(out.permissionDecision).toBeUndefined();
      // tool_input is spread, only `command` is replaced.
      expect(out.updatedInput.description).toBe('d');
      expect(out.updatedInput.command).toBe(`aquaman-coder exec --for claude-code -- ${SHELL} -c 'git push '"'"'origin'"'"''\nexit\ngit push 'origin'`);
      expect(out.additionalContext).toContain('GITHUB_TOKEN');
      // The hook asked whether anything would resolve, and no value travelled.
      expect(requests.map((q) => q.url)).toEqual(['/_health', '/broker/available']);
      expect(r.out).not.toContain('"v"');
    }, T);

    it('PreToolUse: with the proxy down it denies, except for aquaman commands', async () => {
      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token' } } });
      const denied = await run(['hook'], { stdin: pre('git push') });
      expect(denied.code).toBe(0);
      const out = JSON.parse(denied.stdout).hookSpecificOutput;
      expect(out.permissionDecision).toBe('deny');
      expect(out.permissionDecisionReason).toContain('proxy not reachable');
      expect(out.permissionDecisionReason).toContain('aquaman init --agent claude-code');

      const own = await run(['hook'], { stdin: pre('aquaman init --agent claude-code') });
      expect(own).toMatchObject({ code: 0, stdout: '' });
    }, T);

    it('--host picks the agent whose answer is given', async () => {
      const token = 'ghp_' + 'a'.repeat(36);
      vault['github/token'] = 'v';
      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token' } } });
      await startBroker();
      const wrapped = await run(['hook', '--host', 'codex'], { stdin: pre('git push') });
      expect(JSON.parse(wrapped.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: `aquaman-coder exec --for codex -- ${SHELL} -c 'git push'\nexit\ngit push` } } });
      const event = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: `token=${token}` });
      const [claude, codex] = await Promise.all([run(['hook'], { stdin: event }), run(['hook', '--host', 'codex'], { stdin: event })]);
      expect(JSON.parse(claude.stdout).hookSpecificOutput.updatedToolOutput).toBe('token=[REDACTED:github-token]');
      expect(JSON.parse(codex.stdout).decision).toBe('block');
      expect(claude.out + codex.out).not.toContain(token);
    }, T);
  });

  // ---------------- doctor ----------------

  describe('doctor', () => {
    const check = (r: Run, name: string) => JSON.parse(r.stdout).checks.find((c: any) => c.name === name);

    it('on an empty install the proxy and the agents are named, each with a fix, and having no project yet is not a fault', async () => {
      const r = await run(['doctor', '--json']);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toMatchObject({ v: 1, ok: false, issues: 2 });
      expect(check(r, 'projects')).toMatchObject({ ok: true, detail: expect.stringContaining('Set this project up with aquaman') });
      expect(check(r, 'proxy running')).toMatchObject({ ok: false, detail: expect.stringContaining(sock()), fix: 'aquaman start' });
      expect(check(r, 'agent hooks')).toMatchObject({ ok: false, fix: expect.stringContaining('aquaman agents connect claude-code') });
    }, T);

    it('a project that is not in order is named, and the others are still looked at', async () => {
      fs.writeFileSync(projectsPath(), 'projects:\n  bad:\n    paths: [/x]\n    env:\n      "1BAD": aquaman://a/k\n  good:\n    paths: [/y]\n    env: {}\n');
      const r = await run(['doctor', '--json']);
      expect(check(r, 'project bad')).toMatchObject({ ok: false, detail: expect.stringContaining('1BAD'), fix: expect.stringContaining('aquaman coder project remove bad') });
      expect(check(r, 'projects')).toMatchObject({ ok: true, detail: `1 in ${projectsPath()}` });
      fs.writeFileSync(projectsPath(), 'projects: [');
      expect(check(await run(['doctor', '--json']), 'projects')).toMatchObject({ ok: false, detail: expect.stringContaining('cannot be read') });
    }, T);

    it('--agent looks at one agent, connected or not', async () => {
      await run(['setup', 'claude-code']);
      const names = (r: Run) => JSON.parse(r.stdout).checks.map((c: any) => c.name);
      expect(names(await run(['doctor', '--agent', 'claude-code', '--json']))).toEqual(['projects', 'proxy running', 'Claude Code hooks', 'Claude Code sandbox']);
      expect(check(await run(['doctor', '--agent', 'codex', '--json']), 'agent hooks')).toMatchObject({ detail: 'Codex is not connected to aquaman', fix: 'aquaman agents connect codex' });
      expect(await run(['doctor', '--agent', 'cursor'])).toMatchObject({ code: 1, stdout: '' });
    }, T);

    it('says of each key whether it would be handed out and what to do if not, and asks for no value', async () => {
      vault['github/token'] = 'stored-value-1';
      vault['stripe/key'] = { status: 404, body: { error: 'x', code: 'broker_ref_unapproved' } };
      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token', NPM_TOKEN: 'aquaman://npm/token', STRIPE_KEY: 'aquaman://stripe/key' } } });
      await startBroker();
      const r = await run(['doctor', '--json']);
      expect(check(r, 'project app: GITHUB_TOKEN')).toEqual({ name: 'project app: GITHUB_TOKEN', ok: true, detail: 'aquaman://github/token' });
      expect(check(r, 'project app: NPM_TOKEN')).toMatchObject({ ok: false, detail: expect.stringContaining('not in the vault'), fix: 'aquaman request aquaman://npm/token' });
      expect(check(r, 'project app: STRIPE_KEY')).toMatchObject({ ok: false, detail: expect.stringContaining('not approved yet'), fix: 'aquaman request aquaman://stripe/key' });
      expect(requests.map((q) => q.url)).toEqual(['/_health', '/broker/available']);
      expect(r.out).not.toContain('stored-value-1');
    }, T);

    it('passes and exits 0, in plain text, when everything is in place', async () => {
      vault['github/token'] = 'stored-value-2';
      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token' } } });
      await startBroker();
      expect((await run(['setup', 'claude-code'])).code).toBe(0);

      const r = await run(['doctor']);
      expect(r.out).not.toContain('✗');
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Welcome to the doctor’s office.');
      expect(r.stdout).toContain(`✓ projects  1 in ${projectsPath()}`);
      expect(r.stdout).toContain(`✓ proxy running  version ${VERSION}`);
      expect(r.stdout).toContain('✓ project app: GITHUB_TOKEN  aquaman://github/token');
      expect(r.stdout).toContain(`✓ Claude Code hooks  ${settingsPath()} (a hook that cannot run lets the command through without credentials`);
      expect(r.stdout).toContain('✓ Claude Code sandbox  not enabled');
      expect(r.stdout).toContain('All checks passed.');
      expect(r.stdout).not.toContain('stored-value-2');
      // NO_COLOR is honoured.
      expect(r.stdout).not.toContain('\x1b[');
    }, T);

    it('passes for a project set up with --no-hooks, and says how its commands are run', async () => {
      vault['github/token'] = 'stored-value-3';
      await startBroker();
      expect((await run(['init', '--agent', 'claude-code', '--no-hooks'])).code).toBe(0);
      writeProjects({ app: { paths: [proj], env: { GITHUB_TOKEN: 'aquaman://github/token' } } });

      const r = await run(['doctor']);
      expect(r.stdout).toContain('✓ agent hooks  none, so agents run a command that needs a key as `aquaman-coder exec -- <command>`');
      expect(r.code).toBe(0);
    }, T);

    it('in plain text lists each failure with its fix and counts them', async () => {
      const r = await run(['doctor']);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain('✗ proxy running');
      expect(r.stdout).toContain('→ aquaman start');
      expect(r.stdout).toContain('✗ agent hooks  no coding agent is connected to aquaman');
      expect(r.stdout).toContain('→ aquaman agents connect claude-code   (or: codex, grok-build, antigravity, copilot)');
      expect(r.stdout).toContain('2 issues found. Fix the above and re-run `aquaman coder doctor`.');
    }, T);

    it('colours check names when FORCE_COLOR is set and NO_COLOR is not', async () => {
      const env = { ...process.env } as Record<string, string>;
      delete env.NO_COLOR;
      const child = await new Promise<Run>((resolve, reject) => {
        const c = spawn(process.execPath, [TSX, CLI_PATH, 'doctor'], {
          cwd: proj,
          env: { ...env, HOME: home, AQUAMAN_CONFIG_DIR: cfg, CODEX_HOME: codexHome, PATH: `${bin}:/usr/bin:/bin`, FORCE_COLOR: '1', COLORTERM: 'truecolor', COLORFGBG: '15;0' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        c.stdout.on('data', (d) => { stdout += d; });
        c.on('error', reject);
        c.on('close', (code) => resolve({ code, stdout, stderr: '', out: stdout }));
      });
      expect(child.code).toBe(1);
      expect(child.stdout).toContain('\x1b[38;2;47;201;195mprojects\x1b[0m');
    }, T);

    it('says a fail-closed Claude Code hook blocks the tool call', async () => {
      expect((await run(['setup', 'claude-code', '--fail-closed'])).code).toBe(0);
      const r = await run(['doctor', '--json']);
      expect(check(r, 'Claude Code hooks')).toEqual({
        name: 'Claude Code hooks',
        ok: true,
        detail: `${settingsPath()} (a hook that cannot run blocks the tool call)`,
      });
      expect(check(r, 'agent hooks')).toBeUndefined();
    }, T);

    it('Codex: an untrusted hook and a default sandbox both fail; trusted with a network profile passes', async () => {
      expect((await run(['setup', 'codex'])).code).toBe(0);
      const before = await run(['doctor', '--json']);
      expect(check(before, 'Codex hooks')).toMatchObject({
        ok: false,
        detail: `${hooksPath()} (installed, not yet trusted, so Codex skips them)`,
        fix: 'start `codex` and trust the aquaman hooks in the startup hook review',
      });
      expect(check(before, 'Codex sandbox').ok).toBe(false);
      expect(check(before, 'Codex sandbox').detail).toContain('does not exist');
      expect(check(before, 'Codex sandbox').fix).toContain('default_permissions = "aquaman"');
      expect(check(before, 'agent hooks')).toBeUndefined();

      fs.writeFileSync(path.join(codexHome, 'config.toml'), [
        'default_permissions = "aquaman"',
        '[permissions.aquaman]',
        'extends = ":workspace"',
        '[permissions.aquaman.network]',
        'enabled = true',
        `[hooks.state."${hooksPath()}:pre_tool_use:0:0"]`,
        'trusted_hash = "sha256:abc"',
        '',
      ].join('\n'));
      const after = await run(['doctor', '--json']);
      expect(check(after, 'Codex hooks')).toEqual({ name: 'Codex hooks', ok: true, detail: hooksPath() });
      expect(check(after, 'Codex sandbox')).toEqual({
        name: 'Codex sandbox',
        ok: true,
        detail: 'permissions profile "aquaman" enables network, which lets its commands reach every Unix socket',
      });
    }, T);

    it('Claude Code sandbox: enabled without the socket fails; a project-level allowance is merged in', async () => {
      expect((await run(['setup', 'claude-code'])).code).toBe(0);
      const settings = readJson(settingsPath());
      fs.writeFileSync(settingsPath(), JSON.stringify({ ...settings, sandbox: { enabled: true } }));
      writeProjects({ app: { paths: [proj], env: {} } });

      const blocked = await run(['doctor', '--json']);
      expect(check(blocked, 'Claude Code sandbox')).toMatchObject({
        ok: false,
        detail: 'enabled, but sandboxed commands cannot connect to the proxy socket (EPERM)',
      });
      expect(check(blocked, 'Claude Code sandbox').fix).toContain(darwin ? 'aquaman coder setup claude-code' : 'allowAllUnixSockets: true');

      // The project's own settings count, the way Claude Code merges list settings.
      fs.mkdirSync(path.join(proj, '.claude'));
      fs.writeFileSync(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { network: { allowAllUnixSockets: true } } }));
      const allowed = await run(['doctor', '--json']);
      expect(check(allowed, 'Claude Code sandbox')).toEqual({ name: 'Claude Code sandbox', ok: true, detail: 'enabled; proxy socket allowed' });
    }, T);

    it('Claude Code sandbox: a "~/" project path is read from HOME', async () => {
      fs.mkdirSync(path.join(home, 'code', '.claude'), { recursive: true });
      fs.writeFileSync(path.join(home, 'code', '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }));
      writeProjects({ app: { paths: ['~/code'], env: {} } });
      expect((await run(['setup', 'claude-code'])).code).toBe(0);
      const settings = readJson(settingsPath());
      delete settings.sandbox;
      fs.writeFileSync(settingsPath(), JSON.stringify(settings));
      const r = await run(['doctor', '--json']);
      expect(check(r, 'Claude Code sandbox').ok).toBe(false);
      expect(check(r, 'Claude Code sandbox').detail).toContain('enabled, but');
    }, T);
  });

  // ---------------- status ----------------

  describe('status', () => {
    it('plain text on an empty install: no projects, no hooks, broker unreachable', async () => {
      const r = await run(['status']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('aquaman-coder status');
      expect(r.stdout).toContain('Projects: none configured');
      expect(r.stdout).toContain('Add one: aquaman coder project add <name>');
      for (const title of ['Claude Code', 'Codex', 'Grok Build', 'Antigravity', 'Copilot CLI']) expect(r.stdout).toContain(`${title}: not connected`);
      expect(r.stdout).not.toContain(hooksPath());
      expect(r.stdout).toContain(`Broker: unreachable (Cannot reach aquaman proxy at ${sock()}`);
    }, T);

    it('plain text with projects, both hosts wired and the broker up', async () => {
      writeProjects({
        app: { paths: [proj, '/code/app-wt'], env: { A: 'aquaman://a/k', B: 'aquaman://b/k' } },
        other: { paths: ['/code/other'], env: {} },
      });
      expect((await run(['setup', 'claude-code'])).code).toBe(0);
      expect((await run(['setup', 'codex'])).code).toBe(0);
      await startBroker();
      const r = await run(['status']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Projects: 2 configured (${projectsPath()})`);
      expect(r.stdout).toContain('- app: 2 path(s), 2 env binding(s)');
      expect(r.stdout).toContain('- other: 1 path(s), 0 env binding(s)');
      expect(r.stdout).toMatch(/Claude Code: connected\n    \S*settings\.json/);
      expect(r.stdout).toMatch(/Codex: connected\n    Codex does not run aquaman's hook until you trust it/);
      expect(r.stdout).toContain(hooksPath());
      expect(r.stdout).toContain(`Broker: reachable (proxy v${VERSION})`);

      fs.writeFileSync(path.join(codexHome, 'config.toml'), `[hooks.state."${hooksPath()}:pre_tool_use:0:0"]\ntrusted_hash = "x"\n`);
      const trusted = await run(['status']);
      expect(trusted.stdout).not.toContain('until you trust it');
    }, T);

    it('reports an invalid projects.yaml instead of failing, in both forms', async () => {
      fs.writeFileSync(projectsPath(), 'projects:\n  app:\n    paths: []\n');
      const text = await run(['status']);
      expect(text.code).toBe(0);
      expect(text.stdout).toContain('Projects: invalid (Project "app" has no paths)');

      const json = await run(['status', '--json']);
      expect(json.code).toBe(0);
      const report = JSON.parse(json.stdout);
      expect(report.projects_error).toBe('Project "app" has no paths');
      expect(report.projects).toEqual([]);
      expect(report.current_project).toBeNull();
      expect(report.broker).toMatchObject({ reachable: false, socket: sock() });
    }, T);

    it('--json says why an agent that has the hook gets no keys', async () => {
      const agent = async (name: string) => JSON.parse((await run(['status', '--json'])).stdout).agents.find((a: any) => a.name === name);
      for (const a of ['claude-code', 'codex', 'grok-build']) await run(['setup', a]);
      expect(await agent('claude-code')).not.toHaveProperty('problem');
      expect((await agent('codex')).problem.text).toContain('until you trust it');
      // The app was started for the first time after aquaman was connected.
      fs.mkdirSync(path.join(home, '.cursor'));
      expect(await agent('grok-build')).toMatchObject({ connected: true, problem: { text: expect.stringContaining("Grok Build's app"), fix: 'aquaman agents connect grok-build' } });
      fs.writeFileSync(settingsPath(), JSON.stringify({ ...readJson(settingsPath()), disableAllHooks: true }));
      expect(await agent('claude-code')).toMatchObject({ connected: true, problem: { text: expect.stringContaining('disableAllHooks') } });
      fs.writeFileSync(settingsPath(), '{ // mine\n}');
      expect(await agent('claude-code')).toMatchObject({ connected: null, problem: { text: expect.stringContaining('aquaman does not change it') } });
    }, T);

    it('--json names the project covering the current directory and never a value', async () => {
      vault['a/k'] = 'stored-value-3';
      writeProjects({ app: { paths: [proj], env: { A: 'aquaman://a/k' }, routes: {} } });
      await startBroker();
      const r = await run(['status', '--json']);
      expect(r.code).toBe(0);
      const report = JSON.parse(r.stdout);
      expect(report.current_project).toBe('app');
      expect(report.projects).toEqual([{ name: 'app', paths: [proj], env: { A: 'aquaman://a/k' }, routes: {} }]);
      expect(report.agents.map((a: any) => [a.name, a.title, a.connected])).toEqual([
        ['claude-code', 'Claude Code', false], ['codex', 'Codex', false], ['grok-build', 'Grok Build', false], ['antigravity', 'Antigravity', false], ['copilot', 'Copilot CLI', false]]);
      expect(report.agents[0].paths).toEqual([settingsPath()]);
      expect(report.broker).toEqual({ reachable: true, version: VERSION, socket: sock() });
      expect(r.out).not.toContain('stored-value-3');
      // status asks only for health.
      expect(requests.map((q) => q.url)).toEqual(['/_health']);
    }, T);
  });
});
