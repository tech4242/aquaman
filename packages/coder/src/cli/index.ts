#!/usr/bin/env node
/**
 * aquaman-coder CLI.
 *
 * Subcommands:
 *   setup <agent>      Install hook configuration for a coding agent
 *                      (claude-code, codex, grok-build, antigravity)
 *   project list       List configured projects
 *   project add        Add a project (interactive or flags)
 *   project remove     Remove a project
 *   exec <cmd...>      Run a command with the matching project env injected
 *   hook               Stdio hook handler (invoked by the agent)
 *   doctor             Diagnostics
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { Command } from 'commander';
import { VERSION } from '../index.js';
import {
  defaultProjectsPath,
  loadProjects,
  saveProjects,
  ROUTE_BASE_PATH,
  defaultRouteBasePath,
  isLoaderEnvName,
  type ProjectRoute,
  findProjectForCwd,
  parseRef,
  type ProjectConfig,
} from '../projects.js';
import { BrokerClient, BrokerError, defaultSocketPath } from '../broker-client.js';
import { runHookFromStdin } from '../adapters/claude-code/hook.js';
import {
  installClaudeCodeHooks,
  claudeCodeHooksInstalled,
  uninstallClaudeCodeHooks,
  defaultSettingsPath,
  sandboxSocketStatus,
  claudeHookFailsClosed,
  versionAtLeast,
  ON_FAILURE_MIN_VERSION,
} from '../adapters/claude-code/setup.js';
import {
  installCodexHooks,
  uninstallCodexHooks,
  codexHookStatus,
  codexSandboxStatus,
  defaultCodexHooksPath,
  codexHome,
} from '../adapters/codex/setup.js';
import { grokHookPaths, grokHookStatus, grokUsed, installGrokHooks, uninstallGrokHooks } from '../adapters/grok-build/setup.js';
import { antigravityHookInstalled, antigravityHooksPath, antigravitySandboxOn, antigravitySettingsPath, installAntigravityHooks, uninstallAntigravityHooks } from '../adapters/antigravity/setup.js';
import { CODING_AGENTS, isCodingAgent, writeAgentsBlock, installSkill, type RunMode } from '../agent-setup.js';

const AGENT_LIST = CODING_AGENTS.join(', ');

/** What differs between the coding agents where the commands below treat them alike. */
const HOOKS = {
  'claude-code': { title: 'Claude Code', install: () => [installClaudeCodeHooks()], installed: () => claudeCodeHooksInstalled(defaultSettingsPath()), paths: () => [defaultSettingsPath()] },
  codex: { title: 'Codex', install: () => [installCodexHooks()], installed: () => codexHookStatus().installed, paths: () => [defaultCodexHooksPath()] },
  'grok-build': {
    title: 'Grok Build', install: () => installGrokHooks(), uninstall: () => uninstallGrokHooks(),
    installed: () => grokHookStatus().complete,
    paths: () => { const p = grokHookPaths(), used = grokUsed(p); return [...(used.terminal ? [p.terminal] : []), ...(used.app ? [p.app] : [])]; },
  },
  antigravity: { title: 'Antigravity', install: () => [installAntigravityHooks()], uninstall: () => [uninstallAntigravityHooks()], installed: () => antigravityHookInstalled(), paths: () => [antigravityHooksPath()] },
} as const;

/** Said by setup and doctor for the two whose sandbox has no setting that opens one socket. */
const SANDBOX_ASKS = (title: string): string =>
  `A command that ${title} runs in its sandbox cannot reach aquaman and stops with a message that says so. The agent can then run it outside the sandbox, which you are asked about.`;

/** Claude Code's managed (enterprise) settings file for this platform. */
function managedSettingsPath(): string {
  return process.platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode/managed-settings.json'
    : '/etc/claude-code/managed-settings.json';
}

/** One-line statement of the Linux/WSL2 sandbox limitation (README carries the same line). */
const LINUX_SANDBOX_LIMITATION =
  'On Linux/WSL2 Claude Code ignores sandbox.network.allowUnixSockets, so sandboxed commands can reach the broker only with sandbox.network.allowAllUnixSockets: true, which opens every Unix socket to them.';

/**
 * Codex runs the rewritten command inside its own sandbox, which denies AF_UNIX
 * connects by default (verified with `codex sandbox`, 0.156.1 and 0.169.0:
 * EPERM). A permissions profile with `network.enabled = true` works;
 * `unix_sockets` alone stays EPERM. 0.156.1 also needed the socket listed, and
 * 0.169.0 ignores the list once network is enabled, so the snippet carries
 * both. Setup does not edit config.toml, so it prints this instead, and
 * doctor checks the file (`codexSandboxStatus`).
 */
/** `claude --version`, or null when Claude Code is not on PATH. */
function claudeCodeVersion(): string | null {
  try {
    const out = execFileSync('claude', ['--version'], { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return /\d+\.\d+\.\d+/.exec(out)?.[0] ?? null;
  } catch {
    return null;
  }
}

function codexSandboxNote(): string {
  return `Codex's sandbox blocks the proxy socket by default. To allow it, add to ${path.join(codexHome(), 'config.toml')}:\n` +
    `  default_permissions = "aquaman"\n` +
    `  [permissions.aquaman]\n` +
    `  extends = ":workspace"\n` +
    `  [permissions.aquaman.network]\n` +
    `  enabled = true\n` +
    `  unix_sockets = { "${defaultSocketPath()}" = "allow" }\n` +
    `Note: enabled = true also gives sandboxed commands outbound network access, and on Codex 0.169 and 0.172 every Unix socket, not only this one.`;
}

// ANSI color helpers: the aqua of the website and the banner. Mirrors packages/proxy/src/cli/index.ts
// so `aquaman coder doctor` matches `aquaman openclaw doctor`.
// Respects NO_COLOR (https://no-color.org/) and disables in piped output.
const noColor = process.env['NO_COLOR'] !== undefined ||
                (!process.stdout.isTTY && process.env['FORCE_COLOR'] === undefined);
const aqua = (s: string) => noColor ? s : `\x1b[38;2;63;193;192m${s}\x1b[0m`;

const program = new Command();
program
  .name('aquaman-coder')
  .description('Vault adapter for AI coding agents')
  .version(VERSION)
  .enablePositionalOptions();

// ---------------- setup ----------------

program
  .command('setup <agent>')
  .description(`Install hook configuration for a coding agent (${AGENT_LIST})`)
  .option('--uninstall', 'Remove aquaman hooks from the agent config', false)
  .option('--fail-closed', `claude-code: block the tool call when the hook cannot run (Claude Code >= ${ON_FAILURE_MIN_VERSION})`)
  .option('--no-fail-closed', 'claude-code: let the tool call run when the hook cannot run (the default)')
  .action((agent: string, opts: { uninstall?: boolean; failClosed?: boolean }) => {
    if (agent === 'codex') {
      const result = opts.uninstall ? uninstallCodexHooks() : installCodexHooks();
      console.log(result.changed
        ? `${opts.uninstall ? 'Removed' : 'Installed'} aquaman-coder hook -> ${result.path}`
        : `No changes needed (${result.path})`);
      if (!opts.uninstall) {
        console.log('\nCodex runs a new hook only after you approve it: start `codex` and choose to trust the aquaman hooks in the startup hook review.');
        console.log(`\n${codexSandboxNote()}`);
      }
      return;
    }
    if (agent === 'grok-build' || agent === 'antigravity') {
      const host = HOOKS[agent];
      for (const r of opts.uninstall ? host.uninstall() : host.install()) {
        console.log(r.changed ? `${opts.uninstall ? 'Removed' : 'Installed'} aquaman-coder hook -> ${r.path}` : `No changes needed (${r.path})`);
      }
      if (!opts.uninstall) console.log(`\nStart ${host.title} again if it is running.\n${SANDBOX_ASKS(host.title)}`);
      return;
    }
    if (agent !== 'claude-code') {
      console.error(`Unsupported agent "${agent}". Supported: ${AGENT_LIST}`);
      process.exit(1);
    }

    if (opts.failClosed && !opts.uninstall) {
      const version = claudeCodeVersion();
      if (version && !versionAtLeast(version, ON_FAILURE_MIN_VERSION)) {
        console.error(`--fail-closed needs Claude Code ${ON_FAILURE_MIN_VERSION} or later (found ${version}). Update Claude Code and re-run.`);
        process.exit(1);
      }
      if (!version) {
        console.log(`Could not find \`claude\` to check its version; --fail-closed needs Claude Code ${ON_FAILURE_MIN_VERSION} or later.`);
      }
    }

    const result = opts.uninstall
      ? uninstallClaudeCodeHooks()
      : installClaudeCodeHooks({ failClosed: opts.failClosed });

    if (result.changed) {
      console.log(`${opts.uninstall ? 'Removed' : 'Installed'} aquaman-coder hook -> ${result.path}`);
    } else {
      console.log(`No changes needed (${result.path})`);
    }
    switch (result.sandboxSocket) {
      case 'added':
        console.log(`Allowed the proxy socket for Claude Code's sandbox (sandbox.network.allowUnixSockets: ${defaultSocketPath()})`);
        break;
      case 'present':
        console.log('Claude Code sandbox: proxy socket already allowed');
        break;
      case 'removed':
        console.log('Removed the proxy socket from sandbox.network.allowUnixSockets');
        break;
      case 'unsupported-platform':
        if (!opts.uninstall) console.log(`Note: ${LINUX_SANDBOX_LIMITATION}`);
        break;
    }
  });

// ---------------- project ----------------

const project = program.command('project').description('Manage ~/.aquaman/projects.yaml');

project
  .command('list')
  .description('List configured projects')
  .action(() => {
    const file = loadProjects();
    const names = Object.keys(file.projects);
    if (names.length === 0) {
      console.log('No projects configured.');
      console.log('Add one with: aquaman-coder project add <name> --path . --env KEY=aquaman://service/key');
      return;
    }
    for (const name of names) {
      const cfg = file.projects[name];
      console.log(`${name}`);
      for (const p of cfg.paths) console.log(`  path: ${p}`);
      for (const [k, v] of Object.entries(cfg.env)) console.log(`  env:  ${k} = ${v}`);
    }
  });

project
  .command('add <name>')
  .description('Add a project to ~/.aquaman/projects.yaml, or add paths/env bindings to an existing one')
  .option('--path <path>', 'Filesystem path (repeat for multiple)', collect, [])
  .option('--env <name=ref>', 'Env binding (repeat for multiple)', collect, [])
  .option('--replace', 'Replace an existing project instead of merging into it', false)
  .action((name: string, opts: { path: string[]; env: string[]; replace?: boolean }) => {
    const file = loadProjects();
    const env: Record<string, string> = {};
    for (const e of opts.env) {
      const idx = e.indexOf('=');
      if (idx < 0) {
        console.error(`Bad --env "${e}". Expected NAME=aquaman://service/key`);
        process.exit(1);
      }
      const key = e.slice(0, idx);
      const ref = e.slice(idx + 1);
      if (!parseRef(ref)) {
        console.error(`Bad reference "${ref}". Expected aquaman://service/key`);
        process.exit(1);
      }
      env[key] = ref;
    }
    // An existing project is merged into, never replaced, so its other
    // bindings survive (issue #67): new paths are appended, and an env name
    // that already exists takes the new ref. --replace opts out.
    const existing = opts.replace ? undefined : file.projects[name];
    if (existing) {
      const paths = [...existing.paths];
      for (const p of opts.path) if (!paths.includes(p)) paths.push(p);
      file.projects[name] = { ...existing, paths, env: { ...existing.env, ...env } };
      saveProjects(file);
      console.log(`Updated project "${name}" -> ${defaultProjectsPath()}`);
      return;
    }
    const paths = opts.path.length > 0 ? opts.path : [process.cwd()];
    const cfg: ProjectConfig = { paths, env };
    file.projects[name] = cfg;
    saveProjects(file);
    console.log(`${opts.replace ? 'Replaced' : 'Added'} project "${name}" -> ${defaultProjectsPath()}`);
  });

project
  .command('remove <name>')
  .description('Remove a project, or only some of its env bindings with --env')
  .option('--env <name>', 'Remove only this env binding (repeat for multiple)', collect, [])
  .action((name: string, opts: { env: string[] }) => {
    const file = loadProjects();
    if (!file.projects[name]) {
      console.error(`Project "${name}" not found`);
      process.exit(1);
    }
    if (opts.env.length > 0) {
      const env = { ...file.projects[name].env };
      const missing = opts.env.filter((e) => !(e in env));
      if (missing.length > 0) {
        console.error(`Project "${name}" has no env binding: ${missing.join(', ')}`);
        process.exit(1);
      }
      for (const e of opts.env) delete env[e];
      file.projects[name] = { ...file.projects[name], env };
      saveProjects(file);
      console.log(`Removed ${opts.env.join(', ')} from project "${name}"`);
      return;
    }
    delete file.projects[name];
    saveProjects(file);
    console.log(`Removed project "${name}"`);
  });

// ---------------- exec ----------------

program
  .command('exec <cmd> [args...]')
  .description('Run a command with project env injected and stdout/stderr redacted')
  .passThroughOptions()
  .allowUnknownOption()
  .option('--raw', 'Disable stdout/stderr redaction', false)
  .action(async (cmd: string, args: string[], opts: { raw?: boolean }) => {
    // Unredacted output is for a person at a terminal. Anything that captures
    // the output instead (an agent's shell tool, a pipe) would be handed the values.
    if (opts.raw && !process.stdout.isTTY) {
      console.error('aquaman: --raw only works with a terminal on stdout; without it, output is redacted for whoever is capturing it. Drop --raw.');
      process.exit(1);
    }
    const cwd = process.cwd();
    const projects = loadProjects();
    const match = findProjectForCwd(cwd, projects);
    if (!match) {
      console.error(`No aquaman project covers ${cwd}.`);
      console.error('Add one with: aquaman-coder project add <name>');
      process.exit(1);
    }

    const broker = new BrokerClient();
    const env: Record<string, string> = { ...process.env as Record<string, string> };
    const injectedValues: string[] = [];
    for (const [envName, ref] of Object.entries(match.config.env)) {
      // loadProjects() refuses a file with a reference that does not parse.
      const parsed = parseRef(ref)!;
      const route = match.config.routes?.[envName];
      try {
        if (route) {
          // Routed: the command gets the local proxy's address and token, and
          // the proxy adds the credential on the way out. The value itself is
          // never fetched, so it is never in this process or the command.
          const target = await broker.route(parsed);
          env[envName] = target.token;
          env[route.url_env] = target.url + (route.base_path ?? '');
          // Variables the proxy says the program also needs, such as the
          // placeholder secret an AWS client will not start without. A name
          // the project binds itself is left to that binding, and one that
          // changes how programs are loaded is never set from here.
          for (const [name, value] of Object.entries(target.env)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || isLoaderEnvName(name)) continue;
            if (Object.hasOwn(match.config.env, name)) continue;
            if (Object.values(match.config.routes ?? {}).some((r) => r.url_env === name)) continue;
            env[name] = value;
          }
          injectedValues.push(target.token);
          continue;
        }
        const result = await broker.resolve({ service: parsed.service, key: parsed.key, ttlSeconds: 60 });
        env[envName] = result.value;
        injectedValues.push(result.value);
      } catch (err) {
        // One reference the daemon will not serve (not stored yet, not
        // declared) leaves that one variable unset. The command still runs:
        // most commands in a project need none of its credentials, and the
        // ones that do fail on their own with the variable named here.
        if (err instanceof BrokerError && err.status === 404 && err.code !== 'broker_disabled') {
          console.error(`aquaman: ${envName} is not set for this command: ${err.message}${route && err.fix ? `. ${err.fix}` : ''}`);
          continue;
        }
        if (err instanceof BrokerError && err.code === 'vault_locked') {
          // Not one missing credential: nothing in the vault can be read
          // until a person unlocks it, so the command is not run half-equipped.
          console.error('aquaman: the vault is locked, so the command was not run. A person unlocks it in a terminal of their own with: aquaman unlock');
          process.exit(1);
        }
        console.error(`aquaman: failed to resolve ${envName}: ${(err as Error).message}`);
        process.exit(1);
      }
    }

    // Reached with nothing to inject only when the hook could not ask the
    // proxy first. The hook's `allow` was for a command run with credentials,
    // so this one is not run under it.
    if (injectedValues.length === 0 && Object.keys(match.config.env).length > 0) {
      console.error('aquaman: none of this project\'s credentials are available, so the command was not run. Add one (aquaman request <ref> --env <NAME>) or run the command without aquaman-coder exec.');
      process.exit(1);
    }

    const stdio = opts.raw ? 'inherit' : ['inherit', 'pipe', 'pipe'] as const;
    const child = spawn(cmd, args, { env, stdio: stdio as any });

    if (!opts.raw) {
      // Value-based redaction: prepend patterns built from the exact strings
      // we just injected so they're stripped from child stdout/stderr no
      // matter what shape they happen to have. Generic BUILTIN_PATTERNS still
      // run after as defense-in-depth for any secrets the child surfaces that
      // we did NOT inject (hardcoded tokens, env vars leaked from parent, ...).
      // A value can arrive split across two chunks, so each stream goes
      // through a redactor that holds back the end of the text while it could
      // still be the start of one. A finished line that is not is written at
      // once, which is what lets a program that answers and then waits (a
      // stdio MCP server) run under exec.
      const { createStreamRedactor, buildValuePatterns, BUILTIN_PATTERNS } = await import('aquaman-proxy');
      const patterns = [...buildValuePatterns(injectedValues), ...BUILTIN_PATTERNS];
      const longestValue = injectedValues.reduce((n, v) => Math.max(n, v.length), 0);
      const pipeRedacted = (src: NodeJS.ReadableStream, dst: NodeJS.WritableStream) => {
        const redactor = createStreamRedactor(patterns, longestValue, injectedValues);
        // The reader went away (`exec ... | head -1`). That is not an error of
        // this process: the command's own pipe is closed, so it ends the way it
        // would without the wrapper, and its status is passed on.
        let readerGone = false;
        dst.on('error', () => {
          if (readerGone) return;
          readerGone = true;
          // The command's output reaches this process over a socket pair, and
          // one closed with output unread answers the next write with a reset
          // and no signal on Linux: a shell prints an error of its own and
          // goes on. The signal a closed pipe would have sent is sent first.
          try { child.kill('SIGPIPE'); } catch { /* already gone */ }
          (src as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
        });
        src.setEncoding('utf-8');
        src.on('data', (chunk: string) => {
          const out = redactor.push(chunk);
          if (readerGone) return;
          // A reader slower than the command: the command waits, so nothing
          // piles up here and nothing is lost when this process exits.
          if (out && !dst.write(out)) {
            src.pause();
            dst.once('drain', () => src.resume());
          }
        });
        src.on('end', () => {
          const out = redactor.end();
          if (out && !readerGone) dst.write(out);
        });
      };
      if (child.stdout) pipeRedacted(child.stdout, process.stdout);
      if (child.stderr) pipeRedacted(child.stderr, process.stderr);
    }

    // Whoever started this process stops it with a signal (an agent host
    // ending a server it launched), and the command is what they meant to
    // stop: without this it would be left running with the credentials.
    // A reader that stopped reading must not keep this process alive past the
    // signal: output still waiting for it is given two seconds once the
    // command is gone, and a signal that finds the command gone ends at once.
    let stopping = false;
    let gone = false;
    const statusOf = (code: number | null, signal: NodeJS.Signals | null) =>
      code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 0);
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      process.on(signal, () => {
        if (gone || stopping) process.exit(128 + os.constants.signals[signal]);
        stopping = true;
        child.kill(signal);
      });
    }
    child.on('exit', (code, signal) => {
      gone = true;
      if (stopping) setTimeout(() => process.exit(statusOf(code, signal)), 2000);
    });

    // `close` fires after the child's output streams have ended, so the held
    // back tail is written before this process exits.
    child.on('close', (code, signal) => {
      const status = statusOf(code, signal);
      // What was written is on its way to the reader, not yet with it: exit once both streams took it.
      let open = 2;
      for (const stream of [process.stdout, process.stderr]) {
        // A stream whose reader is gone reports that more than once; it counts once.
        let counted = false;
        const done = () => {
          if (counted) return;
          counted = true;
          if (--open === 0) process.exit(status);
        };
        stream.on('error', done);
        if (stream.destroyed || stream.writableEnded) done();
        else stream.write('', done);
      }
    });
    child.on('error', (err) => {
      console.error(`Failed to spawn "${cmd}": ${err.message}`);
      process.exit(1);
    });
  });


// ---------------- init / bind (agent-run, no prompts) ----------------

/**
 * The project covering `cwd`, creating one named after the directory if none
 * does. Returns its name and whether it was created.
 */
function ensureProjectForCwd(cwd: string): { name: string; created: boolean; file: ReturnType<typeof loadProjects> } {
  const file = fs.existsSync(defaultProjectsPath()) ? loadProjects() : { version: 1, projects: {} };
  const match = findProjectForCwd(cwd, file);
  if (match) return { name: match.name, created: false, file };
  // A project's bindings reach every command under its paths. The home
  // directory, or anything above it, is never what someone meant by "this project".
  const home = fs.realpathSync(os.homedir());
  if (cwd === home || home.startsWith(cwd.endsWith(path.sep) ? cwd : cwd + path.sep)) {
    throw new Error(`${cwd} is your home directory or contains it. Run this from the project's own directory`);
  }
  const base = path.basename(cwd).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  let name = base;
  for (let n = 2; file.projects[name]; n++) name = `${base}-${n}`;
  file.projects[name] = { paths: [cwd], env: {} };
  saveProjects(file);
  return { name, created: true, file };
}

program
  .command('init')
  .description('Set up a coding agent for the current directory: project, hooks, skill, instructions block. Never prompts')
  .option('--no-hooks', 'Install no hooks; commands that need credentials are then run as `aquaman-coder exec -- <command>`')
  .requiredOption('--agent <agent>', AGENT_LIST)
  .option('--json', 'Print one JSON object and nothing else')
  .option('--no-instructions', 'Do not write the aquaman block into CLAUDE.md / AGENTS.md')
  .option('--no-skill', 'Do not install the aquaman-credentials skill')
  .action((opts: { agent: string; json?: boolean; instructions: boolean; skill: boolean; hooks: boolean }) => {
    const result: Record<string, any> = { ok: false, agent: opts.agent, human_steps: [] as string[] };
    const finish = (code: number): never => {
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.error) {
        console.error(result.error);
      } else {
        console.log(`Project "${result.project.name}" covers ${result.project.path}`);
        console.log(result.mode === 'hook' ? `Hooks: ${result.hooks.path}` : 'Hooks: none. Run commands that need credentials as: aquaman-coder exec -- <command>');
        if (result.skill) console.log(`Skill: ${result.skill.path}`);
        if (result.agents_file) console.log(`Instructions: ${result.agents_file.path}`);
        for (const step of result.human_steps) console.log(`A person needs to: ${step}`);
      }
      process.exit(code);
    };
    const agent = opts.agent;
    if (!isCodingAgent(agent)) {
      result.error = `Unsupported agent "${agent}". Supported: ${AGENT_LIST}`;
      result.fix = 'aquaman-coder init --agent claude-code   (or another of them)';
      return finish(1);
    }
    const cwd = fs.realpathSync(process.cwd());
    try {
      const project = ensureProjectForCwd(cwd);
      result.project = { name: project.name, path: cwd, created: project.created };

      if (!opts.hooks) {
        // Nothing is written to the host's settings. Hooks someone installed
        // earlier are user-level and still wrap commands here, so say so.
        result.hooks = { path: HOOKS[agent].paths()[0], installed: HOOKS[agent].installed(), changed: false };
      } else {
        const changed = HOOKS[agent].install().some((r) => r.changed);
        result.hooks = { path: HOOKS[agent].paths()[0], installed: true, changed };
        if (agent !== 'codex') {
          if (changed) result.human_steps.push(`restart ${HOOKS[agent].title} (or start a new session) so it loads the hooks`);
        } else if (!codexHookStatus().trusted) {
          result.human_steps.push('start `codex` and trust the aquaman hooks in the startup hook review');
        }
      }
      const mode: RunMode = result.hooks.installed ? 'hook' : 'exec';
      result.mode = mode;
      if (mode === 'exec') result.run = 'aquaman-coder exec -- <command>';
      if (agent === 'codex') {
        const sandbox = codexSandboxStatus(defaultSocketPath());
        if (!sandbox.ok) result.human_steps.push(`let Codex's sandbox reach the proxy socket: ${sandbox.detail}. The config.toml profile is in docs/codex.md (https://aquaman.sh/docs/codex/)`);
      }
      if (opts.skill) result.skill = installSkill(agent);
      if (opts.instructions) result.agents_file = writeAgentsBlock(agent, cwd, mode);
      result.ok = true;
    } catch (err) {
      result.error = (err as Error).message;
      finish(1);
    }
    finish(0);
  });

program
  .command('bind <binding>')
  .description('Bind NAME=aquaman://service/key for the project covering the current directory')
  .option('--check', 'Only check that the binding could be made; change nothing')
  .option('--via-proxy <URL_ENV>', 'Send the program through the proxy: NAME gets the proxy token and URL_ENV the proxy URL, so the program never holds the credential')
  .option('--base-path <path>', 'With --via-proxy: path appended to the proxy URL (default /v1 for openai, /api for slack, none otherwise)')
  .option('--json', 'Print one JSON object and nothing else')
  .action((binding: string, opts: { json?: boolean; check?: boolean; viaProxy?: string; basePath?: string }) => {
    const fail = (error: string, fix?: string): never => {
      if (opts.json) console.log(JSON.stringify({ ok: false, error, fix }, null, 2));
      else { console.error(error); if (fix) console.error(`Fix: ${fix}`); }
      process.exit(1);
    };
    const idx = binding.indexOf('=');
    const name = idx < 0 ? '' : binding.slice(0, idx);
    const ref = idx < 0 ? '' : binding.slice(idx + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`Bad binding "${binding}". Expected NAME=aquaman://service/key`);
    if (isLoaderEnvName(name)) fail(`${name} controls how programs are loaded or run and cannot be bound to a credential`);
    if (!parseRef(ref)) fail(`Bad reference "${ref}". Expected aquaman://service/key`);
    let route: ProjectRoute | undefined;
    if (opts.viaProxy !== undefined) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(opts.viaProxy) || opts.viaProxy === name || isLoaderEnvName(opts.viaProxy)) {
        fail(`Bad --via-proxy "${opts.viaProxy}". Expected the name of the variable the program reads its base URL from, e.g. OPENAI_BASE_URL`);
      }
      const basePath = opts.basePath ?? defaultRouteBasePath(parseRef(ref)!.service);
      if (!ROUTE_BASE_PATH.test(basePath)) fail(`Bad --base-path "${basePath}". Expected a path such as /v1`);
      route = basePath ? { url_env: opts.viaProxy, base_path: basePath } : { url_env: opts.viaProxy };
    } else if (opts.basePath !== undefined) {
      fail('--base-path only applies with --via-proxy');
    }
    // A binding gives every command under the project's paths the value, so
    // the project is one somebody registered on purpose, never one made up
    // from wherever this happened to be run.
    const cwd = fs.realpathSync(process.cwd());
    const file = fs.existsSync(defaultProjectsPath()) ? loadProjects() : { version: 1, projects: {} };
    const match = findProjectForCwd(cwd, file);
    if (!match) {
      fail(
        `No aquaman project covers ${cwd}`,
        'Run from the project directory, after `aquaman init --agent <agent> --no-hooks` there (or: aquaman coder project add <name> --path <dir>)',
      );
    }
    const project = { name: match!.name };
    if (opts.check) {
      if (opts.json) console.log(JSON.stringify({ ok: true, project: project.name, env: name, ref, checked: true }, null, 2));
      else console.log(`${name} -> ${ref} can be bound in project "${project.name}"`);
      return;
    }
    const current = file.projects[project.name];
    if (route && Object.hasOwn(current.env, route.url_env)) {
      fail(`${route.url_env} is already bound to a credential in project "${project.name}"; pick another variable for the URL`);
    }
    // Binding a name again replaces how it is delivered: with a route, or without one.
    const routes = { ...(current.routes ?? {}) };
    if (route) routes[name] = route;
    else delete routes[name];
    file.projects[project.name] = { ...current, env: { ...current.env, [name]: ref } };
    if (Object.keys(routes).length > 0) file.projects[project.name].routes = routes;
    else delete file.projects[project.name].routes;
    saveProjects(file);
    if (opts.json) console.log(JSON.stringify({ ok: true, project: project.name, env: name, ref, ...(route ? { via_proxy: route } : {}) }, null, 2));
    else console.log(route
      ? `${name} -> ${ref} through the proxy in project "${project.name}" (${route.url_env} gets the proxy URL)`
      : `${name} -> ${ref} in project "${project.name}"`);
  });

// ---------------- hook ----------------

program
  .command('hook')
  .description('Stdio hook handler (invoked by the coding agent, not directly)')
  .option('--host <host>', `Which agent invoked the hook: ${AGENT_LIST}`, 'claude-code')
  .action(async (opts: { host: string }) => {
    if (!isCodingAgent(opts.host)) {
      process.stderr.write(`aquaman-coder: unknown --host ${opts.host}\n`);
      process.exit(2);
    }
    const code = await runHookFromStdin(process.argv, { host: opts.host });
    process.exit(code);
  });

// ---------------- doctor ----------------

program
  .command('doctor')
  .description('Deep diagnostic for the coder integration (projects, broker, hooks, per-project vault checks)')
  .option('--json', 'Print one JSON object and nothing else')
  .action(async (doctorOpts: { json?: boolean }) => {
    const checks: Array<{ name: string; ok: boolean; detail?: string; fix?: string }> = [];

    // 1. projects.yaml exists
    const projectsPath = defaultProjectsPath();
    const projectsOk = fs.existsSync(projectsPath);
    checks.push({
      name: 'projects.yaml',
      ok: projectsOk,
      detail: projectsPath,
      fix: projectsOk ? undefined : 'aquaman-coder project add <name> --path <dir> --env NAME=aquaman://service/key',
    });

    // 2. projects.yaml parses
    let projects: ReturnType<typeof loadProjects> | null = null;
    if (projectsOk) {
      try {
        projects = loadProjects();
        const count = Object.keys(projects.projects).length;
        checks.push({ name: 'projects parsed', ok: true, detail: `${count} project(s)` });
      } catch (err) {
        checks.push({ name: 'projects parsed', ok: false, detail: (err as Error).message });
      }
    }

    // 3. Proxy running on socket
    const socketPath = defaultSocketPath();
    const broker = new BrokerClient({ socketPath, timeoutMs: 2000 });
    let brokerOk = false;
    try {
      const health = await broker.health();
      checks.push({ name: 'proxy running', ok: true, detail: `version ${health.version ?? '?'}` });
      brokerOk = true;
    } catch (err) {
      checks.push({
        name: 'proxy running',
        ok: false,
        detail: (err as Error).message,
        fix: 'aquaman init --agent <agent> --no-hooks   (or, in a terminal of your own: aquaman daemon)',
      });
    }

    // 4. Per-project: every declared aquaman:// ref resolves
    if (brokerOk && projects) {
      for (const [name, cfg] of Object.entries(projects.projects)) {
        for (const [envName, ref] of Object.entries(cfg.env)) {
          // loadProjects() refuses a file with a reference that does not parse.
          const parsed = parseRef(ref)!;
          try {
            await broker.resolve({ service: parsed.service, key: parsed.key, ttlSeconds: 1 });
            checks.push({ name: `project ${name}: ${envName}`, ok: true, detail: ref });
          } catch (err) {
            const code = err instanceof BrokerError ? err.code : undefined;
            const fix =
              code === 'broker_disabled'
                ? 'The proxy on this socket was started by the OpenClaw plugin, which never hands out credentials. Run `aquaman daemon` for coding agents.'
                : code === 'vault_locked'
                  ? 'aquaman unlock   (a person, in a terminal: the vault is locked)'
                : code === 'broker_ref_not_declared'
                  ? `aquaman broker list  (the daemon does not see this ref as declared — is it reading ${defaultProjectsPath()}?)`
                  : `aquaman credentials add ${parsed.service} ${parsed.key}`;
            checks.push({
              name: `project ${name}: ${envName}`,
              ok: false,
              detail: `${ref} — ${(err as Error).message}`,
              fix,
            });
          }
        }
      }
    }

    // 5. Agent hooks installed. At least one host must be wired; each wired
    // host is checked on its own terms.
    const settingsPath = defaultSettingsPath();
    const claudeInstalled = claudeCodeHooksInstalled(settingsPath);
    const codexHooksPath = defaultCodexHooksPath();
    const codex = codexHookStatus(codexHooksPath);
    const grok = grokHookStatus();
    if (!claudeInstalled && !codex.installed && !grok.terminal && !grok.app && !antigravityHookInstalled()) {
      checks.push({
        name: 'agent hooks',
        ok: false,
        detail: 'no coding agent is wired to aquaman',
        fix: 'aquaman coder setup claude-code   (or: codex, grok-build, antigravity)',
      });
    }
    if (claudeInstalled) {
      checks.push({
        name: 'Claude Code hooks',
        ok: true,
        detail: claudeHookFailsClosed(settingsPath)
          ? `${settingsPath} (a hook that cannot run blocks the tool call)`
          : `${settingsPath} (a hook that cannot run lets the command through without credentials; \`aquaman coder setup claude-code --fail-closed\` blocks instead)`,
      });
    }
    if (codex.installed) {
      checks.push({
        name: 'Codex hooks',
        ok: codex.trusted,
        detail: codex.trusted ? codexHooksPath : `${codexHooksPath} (installed, not yet trusted, so Codex skips them)`,
        fix: codex.trusted ? undefined : 'Start `codex` and trust the aquaman hooks in the startup hook review',
      });
      const codexSandbox = codexSandboxStatus(defaultSocketPath());
      checks.push({
        name: 'Codex sandbox',
        ok: codexSandbox.ok,
        detail: codexSandbox.detail,
        fix: codexSandbox.ok ? undefined : codexSandboxNote(),
      });
    }

    if (grok.terminal || grok.app) {
      checks.push({
        name: 'Grok Build hooks',
        ok: grok.complete,
        detail: grok.complete ? `${HOOKS['grok-build'].paths().join(', ')}. ${SANDBOX_ASKS('the Grok Build app')}` : `missing for the ${grok.terminal ? 'app' : 'terminal program'}`,
        fix: grok.complete ? undefined : 'aquaman coder setup grok-build',
      });
    }
    if (antigravityHookInstalled()) {
      checks.push({ name: 'Antigravity hooks', ok: true, detail: antigravityHooksPath() });
      const on = antigravitySandboxOn();
      checks.push({
        name: 'Antigravity sandbox',
        ok: !on,
        detail: on ? `enableTerminalSandbox is on in ${antigravitySettingsPath()}, and commands in it cannot reach aquaman` : `not switched on in the terminal program's settings. Its auto mode and the app can use it all the same. ${SANDBOX_ASKS('Antigravity')}`,
        fix: on ? `Allow the agent to run a project's commands outside the sandbox when it asks, or switch enableTerminalSandbox off` : undefined,
      });
    }

    // 6. Claude Code sandbox can reach the proxy socket. Merge user, managed,
    // and each project's .claude/settings{,.local}.json the way Claude Code
    // merges list settings.
    const settingsFiles = [defaultSettingsPath(), managedSettingsPath()];
    for (const cfg of Object.values(projects?.projects ?? {})) {
      for (const p of cfg.paths ?? []) {
        const dir = p.startsWith('~/') ? path.join(process.env['HOME'] ?? '', p.slice(2)) : p;
        settingsFiles.push(path.join(dir, '.claude', 'settings.json'), path.join(dir, '.claude', 'settings.local.json'));
      }
    }
    const sb = sandboxSocketStatus(settingsFiles);
    if (!sb.sandboxEnabled) {
      checks.push({
        name: 'Claude Code sandbox',
        ok: true,
        detail: sb.socketAllowed || process.platform !== 'darwin'
          ? 'not enabled'
          : 'not enabled (proxy socket not allowlisted yet — run `aquaman coder setup claude-code` before enabling it)',
      });
    } else if (sb.socketAllowed) {
      checks.push({ name: 'Claude Code sandbox', ok: true, detail: 'enabled; proxy socket allowed' });
    } else {
      checks.push({
        name: 'Claude Code sandbox',
        ok: false,
        detail: 'enabled, but sandboxed commands cannot connect to the proxy socket (EPERM)',
        fix: process.platform === 'darwin' ? 'aquaman coder setup claude-code' : LINUX_SANDBOX_LIMITATION,
      });
    }

    if (doctorOpts.json) {
      const failed = checks.filter((c) => !c.ok).length;
      console.log(JSON.stringify({ v: 1, ok: failed === 0, version: VERSION, issues: failed, checks }, null, 2));
      process.exit(failed > 0 ? 1 : 0);
    }

    // Render — matches `aquaman openclaw doctor` formatting.
    console.log('');
    console.log(`  \u{1F419} aquaman ${VERSION} — Welcome to the doctor’s office.`);
    console.log('');
    for (const c of checks) {
      const mark = c.ok ? '✓' : '✗';
      console.log(`  ${mark} ${aqua(c.name)}${c.detail ? '  ' + c.detail : ''}`);
      if (!c.ok && c.fix) console.log(`    → ${c.fix}`);
    }
    const issues = checks.filter((c) => !c.ok).length;
    console.log('');
    if (issues === 0) {
      console.log('  All checks passed.');
    } else {
      console.log(`  ${issues} issue${issues > 1 ? 's' : ''} found. Fix the above and re-run \`aquaman coder doctor\`.`);
    }
    console.log('');
    process.exit(issues > 0 ? 1 : 0);
  });

// ---------------- status ----------------

program
  .command('status')
  .description('Show coder configuration and broker connectivity')
  .option('--json', 'Print one JSON object and nothing else')
  .action(async (statusOpts: { json?: boolean }) => {
    // Gather first, then print in one of two forms.
    const projectsPath = defaultProjectsPath();
    let projects: Array<{ name: string; paths: string[]; env: Record<string, string>; routes?: Record<string, ProjectRoute> }> = [];
    let projectsError: string | undefined;
    if (fs.existsSync(projectsPath)) {
      try {
        const file = loadProjects();
        projects = Object.entries(file.projects).map(([name, cfg]) => ({ name, paths: cfg.paths, env: cfg.env, ...(cfg.routes ? { routes: cfg.routes } : {}) }));
      } catch (err) {
        projectsError = (err as Error).message;
      }
    }
    let current: string | null = null;
    try {
      current = findProjectForCwd(process.cwd(), loadProjects())?.name ?? null;
    } catch { /* no projects file, or invalid */ }

    const settingsPath = defaultSettingsPath();
    const claudeInstalled = claudeCodeHooksInstalled(settingsPath);
    const codexStatus = codexHookStatus();

    const socketPath = defaultSocketPath();
    let broker: { reachable: boolean; version?: string; error?: string };
    try {
      const health = await new BrokerClient({ socketPath, timeoutMs: 2000 }).health();
      broker = { reachable: true, version: health.version };
    } catch (err) {
      broker = { reachable: false, error: (err as Error).message };
    }

    if (statusOpts.json) {
      console.log(JSON.stringify({
        version: VERSION,
        // Env maps hold references (aquaman://service/key), never values.
        current_project: current,
        projects,
        projects_error: projectsError,
        hooks: {
          claude_code: { installed: claudeInstalled, path: settingsPath },
          codex: { installed: codexStatus.installed, trusted: codexStatus.trusted, path: defaultCodexHooksPath() },
          grok_build: { installed: HOOKS['grok-build'].installed(), paths: HOOKS['grok-build'].paths() },
          antigravity: { installed: antigravityHookInstalled(), path: antigravityHooksPath() },
        },
        broker: { ...broker, socket: socketPath },
      }, null, 2));
      return;
    }

    console.log('\n  aquaman-coder status\n');
    if (projectsError) {
      console.log(`  Projects: invalid (${projectsError})`);
    } else if (projects.length === 0) {
      console.log('  Projects: none configured');
      console.log('  Add one: aquaman coder project add <name>\n');
    } else {
      console.log(`  Projects: ${projects.length} configured (${projectsPath})`);
      for (const p of projects) {
        console.log(`    - ${p.name}: ${p.paths.length} path(s), ${Object.keys(p.env).length} env binding(s)`);
      }
    }
    console.log('');
    console.log(`  Claude Code hooks: ${claudeInstalled ? 'installed' : 'not configured'}`);
    console.log(`    ${settingsPath}`);
    console.log(`  Codex hooks: ${codexStatus.installed ? (codexStatus.trusted ? 'installed, trusted' : 'installed, not yet trusted') : 'not configured'}`);
    if (codexStatus.installed) console.log(`    ${defaultCodexHooksPath()}`);
    for (const host of [HOOKS['grok-build'], HOOKS.antigravity]) {
      console.log(`  ${host.title} hooks: ${host.installed() ? 'installed' : 'not configured'}`);
      if (host.installed()) for (const p of host.paths()) console.log(`    ${p}`);
    }
    console.log('');
    console.log(broker.reachable ? `  Broker: reachable (proxy v${broker.version ?? '?'})` : `  Broker: unreachable (${broker.error})`);
    console.log('');
  });

// ---------------- helpers ----------------

function collect(value: string, prev: string[]): string[] {
  prev.push(value);
  return prev;
}

if (process.argv.length <= 2) {
  program.help();
}

program.parseAsync().catch((err: Error) => {
  console.error(err.message || err);
  process.exit(1);
});
