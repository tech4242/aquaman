/**
 * Project resolver — maps a working directory to an aquaman project
 * config in `~/.aquaman/projects.yaml`.
 *
 * Each project declares:
 *   - one or more paths it owns (longest-prefix wins)
 *   - an env map: ENV_VAR_NAME → aquaman://service/key reference
 *
 * The resolver materializes references to real credentials by calling
 * the broker over UDS — see `./broker-client.ts`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { aquamanConfigDir } from './broker-client.js';

export interface ProjectConfig {
  /** Filesystem paths this project owns. Longest-prefix wins. */
  paths: string[];
  /** Environment-variable name → aquaman:// reference (e.g. aquaman://anthropic/api_key). */
  env: Record<string, string>;
  /**
   * Env names from `env` whose program is sent through the proxy instead of
   * being given the credential. That variable then holds the local proxy's
   * token, and `url_env` holds the proxy's URL for the service.
   */
  routes?: Record<string, ProjectRoute>;
}

export interface ProjectRoute {
  /** Variable that receives the base URL, e.g. OPENAI_BASE_URL. */
  url_env: string;
  /** Path appended to the service's proxy URL, e.g. `/v1`. */
  base_path?: string;
}

/**
 * The path a routed client expects in its base URL when `--base-path` is not
 * given. The proxy forwards the path it receives onto the upstream's origin,
 * so the base URL has to carry whatever prefix the vendor's client leaves
 * out: the OpenAI clients append `/chat/completions` to a base that ends in
 * `/v1`, and the Slack clients append the method name to one that ends in
 * `/api`.
 */
export function defaultRouteBasePath(service: string): string {
  if (service === 'openai') return '/v1';
  if (service === 'slack') return '/api';
  return '';
}

/**
 * Variables that change how the next program is loaded or run. A binding sets
 * a variable for every command in a project, so it must not be able to name
 * one of these.
 */
const LOADER_ENV = /^(PATH|ENV|BASH_ENV|IFS|SHELL|HOME|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|GIT_SSH|GIT_SSH_COMMAND|GIT_EXEC_PATH|LD_.*|DYLD_.*|(HTTPS?|ALL|NO)_PROXY)$/i;

export function isLoaderEnvName(name: string): boolean {
  return LOADER_ENV.test(name);
}

/** Plain path segments only: the proxy refuses dot segments, and a route must not be able to spell one. */
export const ROUTE_BASE_PATH = /^(\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)*$/;

export interface ProjectsFile {
  version?: number;
  projects: Record<string, ProjectConfig>;
}

// Service must be lowercase (matches the daemon's SAFE_SERVICE_NAME).
// Key allows uppercase to match the daemon's broader SAFE_KEY_NAME so
// vault entries like `aws/SECRET_ACCESS_KEY` can be referenced.
const AQUAMAN_REF = /^aquaman:\/\/([a-z0-9][a-z0-9._-]*)\/([a-zA-Z0-9][a-zA-Z0-9._-]*)$/;
const POSIX_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `<configDir>/projects.yaml`, the file the daemon's broker reads its
 * declared refs from (honors AQUAMAN_CONFIG_DIR, like the rest of aquaman).
 */
export function defaultProjectsPath(): string {
  return path.join(aquamanConfigDir(), 'projects.yaml');
}

/**
 * Expand `~` and resolve to an absolute path.
 */
function expandPath(p: string): string {
  if (p.startsWith('~/') || p === '~') {
    return path.join(os.homedir(), p.slice(1));
  }
  return path.resolve(p);
}

/** What is wrong with one project's entry, or null. */
export function projectProblem(name: string, cfg: ProjectConfig): string | null {
  if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.paths) || cfg.paths.length === 0 || !cfg.paths.every((p) => typeof p === 'string')) {
    return `Project "${name}" has no paths`;
  }
  for (const [envKey, ref] of Object.entries(cfg.env ?? {})) {
    if (!POSIX_ENV_NAME.test(envKey)) return `Project "${name}" has invalid env name "${envKey}". POSIX env names must match /^[A-Za-z_][A-Za-z0-9_]*$/`;
    if (typeof ref !== 'string' || !AQUAMAN_REF.test(ref)) return `Project "${name}" env ${envKey} has invalid reference: "${ref}". Expected aquaman://<service>/<key>`;
  }
  if (cfg.routes === undefined) return null;
  if (!cfg.routes || typeof cfg.routes !== 'object' || Array.isArray(cfg.routes)) return `Project "${name}" has an invalid routes map`;
  for (const [envKey, route] of Object.entries(cfg.routes)) {
    const r = route as ProjectRoute | null;
    if (!Object.hasOwn(cfg.env, envKey)) return `Project "${name}" routes ${envKey}, which is not in its env map`;
    if (!r || typeof r !== 'object' || typeof r.url_env !== 'string' || !POSIX_ENV_NAME.test(r.url_env) || Object.hasOwn(cfg.env, r.url_env) || isLoaderEnvName(r.url_env)) {
      return `Project "${name}" route ${envKey} needs a url_env that is an ordinary variable name not used in env`;
    }
    if (r.base_path !== undefined && (typeof r.base_path !== 'string' || !ROUTE_BASE_PATH.test(r.base_path))) {
      return `Project "${name}" route ${envKey} has an invalid base_path: "${r.base_path}"`;
    }
  }
  return null;
}

/** The file as it is, entries that are not usable included. Throws only when it is not YAML. */
function readFile(projectsPath: string): ProjectsFile {
  let raw: string;
  try {
    raw = fs.readFileSync(projectsPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, projects: {} };
    throw err;
  }
  const parsed = yamlParse(raw) as ProjectsFile | null;
  if (!parsed || typeof parsed !== 'object' || !parsed.projects || typeof parsed.projects !== 'object') return { version: 1, projects: {} };
  for (const cfg of Object.values(parsed.projects)) if (cfg && typeof cfg === 'object' && (!cfg.env || typeof cfg.env !== 'object')) cfg.env = {};
  return parsed;
}

/**
 * The usable projects, and what is wrong with each of the others. One bad
 * entry takes nothing from the projects beside it.
 */
export function readProjects(projectsPath: string = defaultProjectsPath()): { file: ProjectsFile; problems: Record<string, string>; broken: ProjectsFile } {
  const all = readFile(projectsPath);
  const problems: Record<string, string> = {};
  const file: ProjectsFile = { ...all, projects: {} }, broken: ProjectsFile = { projects: {} };
  for (const [name, cfg] of Object.entries(all.projects)) {
    const problem = projectProblem(name, cfg);
    if (problem) problems[name] = problem;
    (problem ? broken : file).projects[name] = cfg;
  }
  return { file, problems, broken };
}

/** As `readProjects`, for a caller that wants every project to be usable: throws on the first that is not. */
export function loadProjects(projectsPath: string = defaultProjectsPath()): ProjectsFile {
  const { file, problems } = readProjects(projectsPath);
  const first = Object.values(problems)[0];
  if (first) throw new Error(first);
  return file;
}

/** The project a directory belongs to is not usable as it is written. */
export class ProjectError extends Error {}

/**
 * The project a directory belongs to. Throws when that project's entry is not
 * usable, also when a wider project covers the directory: the commands there
 * would otherwise run with the other project's keys.
 */
export function projectAt(cwd: string, projectsPath: string = defaultProjectsPath()): { name: string; config: ProjectConfig } | null {
  const { file, problems, broken } = readProjects(projectsPath);
  const found = findProjectForCwd(cwd, { projects: { ...file.projects, ...broken.projects } });
  if (found && problems[found.name]) throw new ProjectError(problems[found.name]);
  return found;
}

/**
 * Write projects.yaml atomically. Creates parent directory if needed.
 */
export function saveProjects(
  file: ProjectsFile,
  projectsPath: string = defaultProjectsPath()
): void {
  fs.mkdirSync(path.dirname(projectsPath), { recursive: true, mode: 0o700 });
  const yaml = yamlStringify({ version: file.version ?? 1, projects: file.projects });
  const tmp = `${projectsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, yaml, { mode: 0o600 });
  fs.renameSync(tmp, projectsPath);
}

/** A lock older than this was left by a process that ended while it held it. */
const LOCK_STALE_MS = 10_000;

/**
 * Reads the file, lets `change` alter it and writes it, one process after the
 * other. A project that `change` made or altered has to be usable; one that was
 * unusable before and was not touched stays as it is, so that it can be
 * repaired or removed one at a time.
 */
export function changeProjects<T>(change: (file: ProjectsFile) => T, projectsPath: string = defaultProjectsPath()): T {
  fs.mkdirSync(path.dirname(projectsPath), { recursive: true, mode: 0o700 });
  const lock = `${projectsPath}.lock`;
  for (const until = Date.now() + 15_000; ;) {
    try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); break; } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const held = fs.statSync(lock, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
      else if (Date.now() > until) throw new Error(`Another aquaman command is changing ${projectsPath}. Try again`);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const file = readFile(projectsPath);
    const before = new Map(Object.entries(file.projects).map(([name, cfg]) => [name, JSON.stringify(cfg)]));
    const result = change(file);
    for (const [name, cfg] of Object.entries(file.projects)) {
      const problem = JSON.stringify(cfg) === before.get(name) ? null : projectProblem(name, cfg);
      if (problem) throw new Error(problem);
    }
    saveProjects(file, projectsPath);
    return result;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Try to resolve symlinks; fall back to literal path if the target
 * does not exist. macOS's /var → /private/var symlink trips up naive
 * string matching, hence this helper.
 */
function realpathOrLiteral(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Given a working directory, return the matching project config (or
 * null if none matches). Longest-prefix wins so nested projects work.
 */
export function findProjectForCwd(
  cwd: string,
  file: ProjectsFile
): { name: string; config: ProjectConfig } | null {
  const absCwd = realpathOrLiteral(path.resolve(cwd));
  let best: { name: string; config: ProjectConfig; prefixLen: number } | null = null;

  for (const [name, cfg] of Object.entries(file.projects)) {
    for (const declaredPath of Array.isArray(cfg?.paths) ? cfg.paths : []) {
      if (typeof declaredPath !== 'string') continue;
      const abs = realpathOrLiteral(expandPath(declaredPath));
      if (absCwd === abs || absCwd.startsWith(abs + path.sep)) {
        if (!best || abs.length > best.prefixLen) {
          best = { name, config: cfg, prefixLen: abs.length };
        }
      }
    }
  }

  if (!best) return null;
  return { name: best.name, config: best.config };
}

/**
 * Parse an aquaman:// reference into (service, key).
 */
export function parseRef(ref: string): { service: string; key: string } | null {
  const m = AQUAMAN_REF.exec(ref);
  if (!m) return null;
  return { service: m[1], key: m[2] };
}
