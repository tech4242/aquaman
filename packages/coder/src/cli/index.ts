#!/usr/bin/env node
/**
 * aquaman-coder CLI.
 *
 * Subcommands:
 *   setup <agent>      Install hook configuration for a coding agent
 *                      (claude-code, codex, grok-build, antigravity, copilot)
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
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { VERSION } from '../index.js';
import {
  defaultProjectsPath,
  readProjects,
  projectAt,
  changeProjects,
  ROUTE_BASE_PATH,
  defaultRouteBasePath,
  isLoaderEnvName,
  type ProjectRoute,
  parseRef,
  type ProjectConfig,
  type ProjectsFile,
} from '../projects.js';
import { BrokerClient, BrokerError, defaultSocketPath } from '../broker-client.js';
import { runHook } from '../hook.js';
import { assertPlainFileOrAbsent, writeAgentsBlock, installSkill, removeSkill, skillPath } from '../agent-setup.js';
import type { Check } from '../adapters/host.js';
import { aqua, colourConsole } from './look.js';
import { agentChecks, agentState, CODING_AGENTS, HOSTS, isCodingAgent, type CodingAgent } from '../hosts.js';

const AGENT_LIST = CODING_AGENTS.join(', ');

colourConsole();

const program = new Command();
program
  .name('aquaman-coder')
  .description('Vault adapter for AI coding agents')
  .version(VERSION)
  .enablePositionalOptions();

// ---------------- setup ----------------

/** Whether a project is set up; a file that cannot be read may hold one. */
function anyProject(): boolean {
  try { const { file, problems } = readProjects(); return Object.keys({ ...file.projects, ...problems }).length > 0; } catch { return true; }
}

program
  .command('setup <agent>')
  .description(`Install hook configuration for a coding agent (${AGENT_LIST})`)
  .option('--uninstall', 'Remove aquaman hooks from the agent config', false)
  .option('--fail-closed', `claude-code: block the tool call when the hook cannot run`)
  .option('--no-fail-closed', 'claude-code: let the tool call run when the hook cannot run (the default)')
  .action((agent: string, opts: { uninstall?: boolean; failClosed?: boolean }) => {
    if (!isCodingAgent(agent)) {
      console.error(`Unsupported agent "${agent}". Supported: ${AGENT_LIST}`);
      process.exit(1);
    }
    if (opts.failClosed !== undefined && agent !== 'claude-code') {
      console.error(`${HOSTS[agent].title} has no setting for a hook that cannot run`);
      process.exit(1);
    }
    const host = HOSTS[agent];
    const did = opts.uninstall ? 'Removed' : 'Installed';
    // Looked at before the hook is written, so that a refusal leaves everything as it was.
    if (!opts.uninstall) assertPlainFileOrAbsent(skillPath(agent));
    for (const r of opts.uninstall ? host.uninstall() : host.install({ failClosed: opts.failClosed })) {
      console.log(r.changed ? `${did} aquaman-coder hook -> ${r.path}` : `No changes needed (${r.path})`);
    }
    // With the hook goes the skill that tells the agent how to ask for a key. Several agents read one file, and a project can use it without any hook, so the last one takes it away.
    if (!opts.uninstall || (!anyProject() && !CODING_AGENTS.some((a) => a !== agent && skillPath(a) === skillPath(agent) && HOSTS[a].installed()))) {
      const r = opts.uninstall ? removeSkill(agent) : installSkill(agent);
      if (r.changed) console.log(`${did} aquaman's skill -> ${r.path}`);
    }
    if (opts.uninstall) return;
    for (const step of host.steps({ hook: true, fresh: true })) console.log(`A person needs to: ${step}`);
    const note = host.note?.();
    if (note) console.log(`\n${note}`);
  });

// ---------------- project ----------------

const project = program.command('project').description('Manage ~/.aquaman/projects.yaml');

project
  .command('list')
  .description('List configured projects')
  .action(() => {
    const { file, problems } = readProjects();
    const names = Object.keys(file.projects);
    for (const problem of Object.values(problems)) console.error(`✗ ${problem}`);
    if (Object.keys(problems).length > 0) process.exitCode = 1;
    else if (names.length === 0) {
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
    const done = changeProjects((file) => {
      const existing = opts.replace ? undefined : file.projects[name];
      if (existing) {
        const paths = [...existing.paths ?? []];
        for (const p of opts.path) if (!paths.includes(p)) paths.push(p);
        file.projects[name] = { ...existing, paths, env: { ...existing.env, ...env } };
        return 'Updated';
      }
      file.projects[name] = { paths: opts.path.length > 0 ? opts.path : [process.cwd()], env };
      return opts.replace ? 'Replaced' : 'Added';
    });
    console.log(`${done} project "${name}" -> ${defaultProjectsPath()}`);
  });

project
  .command('remove <name>')
  .description('Remove a project, or only some of its env bindings with --env')
  .option('--env <name>', 'Remove only this env binding (repeat for multiple)', collect, [])
  .action((name: string, opts: { env: string[] }) => {
    changeProjects((file) => {
      const project = file.projects[name];
      if (!project) throw new Error(`Project "${name}" not found`);
      if (opts.env.length === 0) { delete file.projects[name]; return; }
      const missing = opts.env.filter((e) => !Object.hasOwn(project.env, e) && !Object.hasOwn(project.routes ?? {}, e));
      if (missing.length > 0) throw new Error(`Project "${name}" has no env binding: ${missing.join(', ')}`);
      // A route is how its variable is delivered, so it goes with it.
      for (const e of opts.env) { delete project.env[e]; delete project.routes?.[e]; }
      if (project.routes && Object.keys(project.routes).length === 0) delete project.routes;
    });
    console.log(opts.env.length > 0 ? `Removed ${opts.env.join(', ')} from project "${name}"` : `Removed project "${name}"`);
  });

// ---------------- exec ----------------

program
  .command('exec <cmd> [args...]')
  .description('Run a command with project env injected and stdout/stderr redacted')
  .passThroughOptions()
  .allowUnknownOption()
  .option('--raw', 'Disable stdout/stderr redaction', false)
  .option('--for <agent>', 'The coding agent that runs the command, for the log (the hook sets it)')
  .action(async (cmd: string, args: string[], opts: { raw?: boolean; for?: string }) => {
    // Unredacted output is for a person at a terminal. Anything that captures
    // the output instead (an agent's shell tool, a pipe) would be handed the values.
    if (opts.raw && !process.stdout.isTTY) {
      console.error('aquaman: --raw only works with a terminal on stdout; without it, output is redacted for whoever is capturing it. Drop --raw.');
      process.exit(1);
    }
    const cwd = process.cwd();
    const match = projectAt(cwd);
    if (!match) {
      console.error(`No aquaman project covers ${cwd}.`);
      console.error('Add one, in the project directory, with: aquaman init --agent <agent> --no-hooks');
      process.exit(1);
    }

    const broker = new BrokerClient();
    // Claude Code marks the shells it starts; a command it wrapped itself has no --for.
    const agent = opts.for ?? (process.env['CLAUDECODE'] === '1' ? 'claude-code' : undefined);
    const by = { ...(agent && isCodingAgent(agent) ? { agent } : {}), project: match.name, run: randomUUID() };
    const env: Record<string, string> = { ...process.env as Record<string, string> };
    const injectedValues: string[] = [];
    let boxed = false;
    const locked: string[] = [];
    for (const [envName, ref] of Object.entries(match.config.env)) {
      // projectAt() refuses a project with a reference that does not parse.
      const parsed = parseRef(ref)!;
      const route = match.config.routes?.[envName];
      try {
        if (route) {
          // Routed: the command gets the local proxy's address and token, and
          // the proxy adds the credential on the way out. The value itself is
          // never fetched, so it is never in this process or the command.
          const target = await broker.route({ ...parsed, by });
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
        const result = await broker.resolve({ service: parsed.service, key: parsed.key, ttlSeconds: 60, by });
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
        if (err instanceof BrokerError && err.code === 'socket_blocked') {
          // The hook wraps every command of a project, and most need no key: `ls` in a sandbox still runs.
          console.error(`aquaman: the sandbox keeps this command from aquaman, so ${Object.keys(match.config.env).join(', ')} ${Object.keys(match.config.env).length > 1 ? 'are' : 'is'} not set. If it needs that, run it outside the sandbox. More: aquaman coder doctor`);
          boxed = true;
          break;
        }
        if (err instanceof BrokerError && err.code === 'vault_locked') {
          // One of several vaults, maybe: what is in the others is set all the same.
          locked.push(envName);
          continue;
        }
        console.error(`aquaman: failed to resolve ${envName}: ${(err as Error).message}`);
        process.exit(1);
      }
    }

    if (locked.length > 0) {
      const how = 'A person unlocks it in a terminal of their own with: aquaman unlock';
      if (injectedValues.length === 0) {
        console.error(`aquaman: the vault is locked, so the command was not run. ${how}`);
        process.exit(1);
      }
      console.error(`aquaman: ${locked.join(', ')} ${locked.length > 1 ? 'are' : 'is'} not set for this command, because the vault that holds ${locked.length > 1 ? 'them' : 'it'} is locked. ${how}`);
    }

    // Reached with nothing to inject only when the hook could not ask the
    // proxy first.
    if (!boxed && injectedValues.length === 0 && Object.keys(match.config.env).length > 0) {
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
function ensureProjectForCwd(cwd: string): { name: string; root: string; created: boolean } {
  const match = projectAt(cwd);
  if (match) return { name: match.name, root: projectRoot(cwd, match.config), created: false };
  // A project's bindings reach every command under its paths. The home
  // directory, or anything above it, is never what someone meant by "this project".
  const home = fs.realpathSync(os.homedir());
  if (cwd === home || home.startsWith(cwd.endsWith(path.sep) ? cwd : cwd + path.sep)) {
    throw new Error(`${cwd} is your home directory or contains it. Run this from the project's own directory`);
  }
  const base = path.basename(cwd).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  return changeProjects((file) => {
    let name = base;
    for (let n = 2; file.projects[name]; n++) name = `${base}-${n}`;
    file.projects[name] = { paths: [cwd], env: {} };
    return { name, root: cwd, created: true };
  });
}

/** The project's own folder that holds `cwd`, where its instructions file belongs. */
function projectRoot(cwd: string, config: ProjectConfig): string {
  const real = (p: string): string => { try { return fs.realpathSync(p.replace(/^~(?=\/|$)/, os.homedir())); } catch { return p; } };
  return config.paths.map(real).filter((p) => cwd === p || cwd.startsWith(p + path.sep)).sort((a, b) => b.length - a.length)[0] ?? cwd;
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
        if (result.agents_file) console.log(result.agents_file.reason ? `Instructions: not written. ${result.agents_file.reason}` : `Instructions: ${result.agents_file.path}`);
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
      result.project = { name: project.name, path: project.root, created: project.created };

      if (!opts.hooks) {
        // Nothing is written to the host's settings. Hooks someone installed
        // earlier are user-level and still wrap commands here, so say so.
        result.hooks = { path: HOSTS[agent].paths()[0], installed: HOSTS[agent].installed(), changed: false };
      } else {
        const changed = HOSTS[agent].install().some((r) => r.changed);
        result.hooks = { path: HOSTS[agent].paths()[0], installed: true, changed };
      }
      const mode = result.hooks.installed ? 'hook' : 'exec';
      result.mode = mode;
      if (mode === 'exec') result.run = 'aquaman-coder exec -- <command>';
      result.human_steps.push(...HOSTS[agent].steps({ hook: opts.hooks, fresh: result.hooks.changed }));
      if (opts.skill) result.skill = installSkill(agent);
      if (opts.instructions) result.agents_file = writeAgentsBlock(agent, project.root);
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
    let match: ReturnType<typeof projectAt> = null;
    try { match = projectAt(cwd); } catch (err) { fail((err as Error).message, 'aquaman coder doctor'); }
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
    try {
      changeProjects((file) => {
        const current = file.projects[project.name];
        if (!current) throw new Error(`Project "${project.name}" was removed meanwhile`);
        if (route && Object.hasOwn(current.env, route.url_env)) {
          throw new Error(`${route.url_env} is already bound to a credential in project "${project.name}"; pick another variable for the URL`);
        }
        // Binding a name again replaces how it is delivered: with a route, or without one.
        const routes = { ...(current.routes ?? {}) };
        if (route) routes[name] = route;
        else delete routes[name];
        file.projects[project.name] = { ...current, env: { ...current.env, [name]: ref } };
        if (Object.keys(routes).length > 0) file.projects[project.name].routes = routes;
        else delete file.projects[project.name].routes;
      });
    } catch (err) { fail((err as Error).message); }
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
    const code = await runHook(opts.host);
    process.exit(code);
  });

// ---------------- doctor ----------------

program
  .command('doctor')
  .description('Deep diagnostic for the coder integration (projects, broker, hooks, per-project vault checks)')
  .option('--agent <agent>', `Look at one agent only (${AGENT_LIST})`)
  .option('--json', 'Print one JSON object and nothing else')
  .action(async (doctorOpts: { json?: boolean; agent?: string }) => {
    const only = doctorOpts.agent;
    if (only !== undefined && !isCodingAgent(only)) {
      console.error(`Unsupported agent "${only}". Supported: ${AGENT_LIST}`);
      process.exit(1);
    }
    const checks: Check[] = [];

    // Projects. None yet is where everyone starts, not something broken.
    const projectsPath = defaultProjectsPath();
    let projects: ProjectsFile | null = null;
    try {
      const read = readProjects(projectsPath);
      projects = read.file;
      const count = Object.keys(projects.projects).length;
      for (const [name, problem] of Object.entries(read.problems)) {
        checks.push({ name: `project ${name}`, ok: false, detail: problem, fix: `Correct it in ${projectsPath}, or take it out: aquaman coder project remove ${name}` });
      }
      if (count > 0) checks.push({ name: 'projects', ok: true, detail: `${count} in ${projectsPath}` });
      else if (Object.keys(read.problems).length === 0) checks.push({ name: 'projects', ok: true, detail: 'none yet. To set one up, tell your agent in its folder: Set this project up with aquaman' });
    } catch (err) {
      checks.push({ name: 'projects', ok: false, detail: `${projectsPath} cannot be read: ${(err as Error).message.split('\n')[0]}`, fix: 'Correct the file, or move it away to start again' });
    }

    const socketPath = defaultSocketPath();
    const broker = new BrokerClient({ socketPath, timeoutMs: 2000 });
    let brokerOk = false;
    try {
      const health = await broker.health();
      const same = !health.version || health.version === VERSION;
      checks.push({ name: 'proxy running', ok: same, detail: `version ${health.version ?? '?'}${same ? '' : `, and this is ${VERSION}`}`, ...(same ? {} : { fix: 'aquaman start' }) });
      brokerOk = true;
    } catch (err) {
      checks.push({
        name: 'proxy running',
        ok: false,
        detail: (err as Error).message,
        fix: 'aquaman start',
      });
    }

    // Per project: whether each reference would be handed out. No value is asked for.
    const bound = Object.entries(projects?.projects ?? {}).flatMap(([name, cfg]) => Object.entries(cfg.env).map(([env, ref]) => ({ name: `project ${name}: ${env}`, ref, routed: cfg.routes?.[env] !== undefined, ...parseRef(ref)! })));
    const vault = new BrokerClient({ socketPath, timeoutMs: 120_000 });
    for (let i = 0; brokerOk && i < bound.length; i += 64) {
      const some = bound.slice(i, i + 64);
      try {
        const answer = await vault.availability(some.map(({ service, key, routed }) => ({ service, key, routed })));
        some.forEach(({ name, ref }, n) => {
          if (answer.available[n]) checks.push({ name, ok: true, detail: ref });
          else if (answer.unapproved?.includes(ref)) checks.push({ name, ok: false, detail: `${ref} is not approved yet`, fix: `aquaman request ${ref}` });
          else if (answer.locked) checks.push({ name, ok: false, detail: `${ref} cannot be read while the vault is locked`, fix: 'aquaman unlock' });
          else checks.push({ name, ok: false, detail: `${ref} is not in the vault`, fix: `aquaman request ${ref}` });
        });
      } catch (err) {
        const off = err instanceof BrokerError && err.code === 'broker_disabled';
        checks.push({
          name: 'keys of projects', ok: false, detail: (err as Error).message,
          fix: off ? 'aquaman start' : (err instanceof BrokerError && err.fix) || 'aquaman doctor',
        });
        break;
      }
    }

    // Each connected agent, on its own terms.
    const folders = Object.values(projects?.projects ?? {}).flatMap((cfg) => cfg.paths ?? []).map((p) => p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
    checks.push(...agentChecks(only ? [only] : CODING_AGENTS, folders));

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
    let current: string | null = null;
    try {
      const { file, problems } = readProjects(projectsPath);
      projects = Object.entries(file.projects).map(([name, cfg]) => ({ name, paths: cfg.paths, env: cfg.env, ...(cfg.routes ? { routes: cfg.routes } : {}) }));
      projectsError = Object.values(problems)[0];
      current = projectAt(process.cwd(), projectsPath)?.name ?? null;
    } catch (err) {
      projectsError ??= (err as Error).message;
    }

    const agents = CODING_AGENTS.map(agentState);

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
        agents,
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
    for (const a of agents) {
      console.log(`  ${a.title}: ${a.connected === null ? 'unknown' : a.connected ? 'connected' : 'not connected'}`);
      if (a.problem) console.log(`    ${a.problem.text}`);
      if (a.connected !== false) for (const p of a.paths) console.log(`    ${p}`);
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
