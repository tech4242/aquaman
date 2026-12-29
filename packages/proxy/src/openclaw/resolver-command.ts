/**
 * Which command OpenClaw starts for aquaman's secrets resolver.
 *
 * The plugin declares the resolver as an integration, which OpenClaw starts
 * with its own Node binary. OpenClaw (2026.8.1 and later) refuses an exec
 * secrets provider whose command is not owned by the gateway's own user, and
 * a Node installed by a distribution package or the official installer is
 * root's. The provider is then unavailable and no model request leaves the
 * gateway. For that case the provider is written in its plain form with the
 * resolver script itself as the command: that file is in the user's
 * extensions directory and is theirs.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseCalendarVersion } from './integration.js';

export const RESOLVER_RELATIVE_PATH = path.join('extensions', 'aquaman-plugin', 'dist', 'secrets-resolver.mjs');

/** What the resolver reads, and `PATH` so that its `#!/usr/bin/env node` line finds Node. */
export const RESOLVER_PASS_ENV = ['HOME', 'PATH', 'AQUAMAN_CONFIG_DIR', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH'] as const;

export function resolverPath(stateDir: string): string {
  return path.join(stateDir, RESOLVER_RELATIVE_PATH);
}

/** OpenClaw from this version on accepts an exec provider's command only from the gateway's own user. */
export function requiresOwnedExecCommand(version: string | undefined | null): boolean {
  const parts = parseCalendarVersion(version);
  if (!parts) return false;
  const [y, m] = parts;
  return y > 2026 || (y === 2026 && m >= 8);
}

export interface ResolverCommandDeps {
  uid: number | undefined;
  /** The Node binary the gateway runs on, as a real path; null when none is found. */
  nodePath: string | null;
  stat: (p: string) => { uid: number; mode: number; isFile: boolean } | null;
  chmod: (p: string, mode: number) => void;
}

export type ResolverCommandDecision =
  /** OpenClaw's own Node is acceptable to it: the plugin integration is used. */
  | { form: 'integration' }
  /** The resolver script is the command. */
  | { form: 'script'; command: string; madeExecutable: boolean }
  /** Node is not the user's and the script cannot stand in for it. */
  | { form: 'integration'; problem: string; fix: string };

/**
 * Decides the form of `secrets.providers.aquaman` and, for the script form,
 * makes the resolver executable when it is the user's and is not yet.
 */
export function decideResolverCommand(
  stateDir: string,
  version: string | undefined | null,
  deps: ResolverCommandDeps
): ResolverCommandDecision {
  if (!requiresOwnedExecCommand(version) || deps.uid === undefined || deps.nodePath === null) return { form: 'integration' };
  const node = deps.stat(deps.nodePath);
  if (!node || node.uid === deps.uid) return { form: 'integration' };

  const command = resolverPath(stateDir);
  const script = deps.stat(command);
  const why = `OpenClaw does not start a secrets provider whose command is not owned by you, and ${deps.nodePath} is not`;
  if (!script || !script.isFile) {
    return { form: 'integration', problem: `${why}; the plugin's resolver was not found at ${command}; install the plugin first`, fix: 'Run: aquaman openclaw setup' };
  }
  if (script.uid !== deps.uid) {
    return { form: 'integration', problem: `${why}; neither is ${command}`, fix: 'Reinstall the plugin as the user that runs the gateway: openclaw plugins install clawhub:@tech4242/aquaman-plugin' };
  }
  let madeExecutable = false;
  if ((script.mode & 0o100) === 0 || (script.mode & 0o022) !== 0) {
    try {
      deps.chmod(command, 0o755);
      madeExecutable = true;
    } catch {
      return { form: 'integration', problem: `${why}; ${command} could not be made executable`, fix: `Run: chmod 755 ${command}` };
    }
  }
  return { form: 'script', command, madeExecutable };
}

export function resolverCommandDeps(nodePath: string | null): ResolverCommandDeps {
  return {
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    nodePath: realPathOrNull(nodePath),
    stat: (p) => {
      try {
        const s = fs.statSync(p);
        return { uid: s.uid, mode: s.mode, isFile: s.isFile() };
      } catch {
        return null;
      }
    },
    chmod: (p, mode) => fs.chmodSync(p, mode),
  };
}

function realPathOrNull(p: string | null): string | null {
  if (!p) return null;
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

export type ResolverCheck = { ok: true; detail: string } | { ok: false; problem: string; fix: string };

/** For doctor: can OpenClaw start the provider that `openclaw.json` holds? */
export function checkResolverCommand(
  provider: unknown,
  stateDir: string,
  version: string | undefined | null,
  deps: ResolverCommandDeps,
  nodeOnPath: boolean
): ResolverCheck | null {
  if (!provider || typeof provider !== 'object' || deps.uid === undefined) return null;
  const p = provider as Record<string, unknown>;
  if (typeof p['command'] === 'string') {
    const command = p['command'];
    const script = deps.stat(command);
    if (!script || !script.isFile) return { ok: false, problem: `${command} is not there`, fix: 'Run: aquaman openclaw setup' };
    if (script.uid !== deps.uid) return { ok: false, problem: `${command} is not owned by you, and OpenClaw will not start it`, fix: 'Reinstall the plugin as the user that runs the gateway, then run: aquaman openclaw setup' };
    if ((script.mode & 0o100) === 0) return { ok: false, problem: `${command} is not executable (a plugin update resets that)`, fix: 'Run: aquaman openclaw setup' };
    if ((script.mode & 0o022) !== 0) return { ok: false, problem: `${command} is writable by others, and OpenClaw will not start it`, fix: 'Run: aquaman openclaw setup' };
    if (!nodeOnPath) return { ok: false, problem: 'is started by its own first line, and no node is on PATH', fix: 'Start the gateway with a PATH that has node on it' };
    return { ok: true, detail: 'started by its own path' };
  }
  if (!requiresOwnedExecCommand(version) || deps.nodePath === null) return null;
  const node = deps.stat(deps.nodePath);
  if (!node || node.uid === deps.uid) return null;
  return {
    ok: false,
    problem: `this OpenClaw does not start a secrets provider whose command is not owned by you, and ${deps.nodePath} is not: the gateway answers model requests with "secret provider failed" and sends nothing`,
    fix: 'Run: aquaman openclaw setup   (starts the resolver by its own path instead)',
  };
}
