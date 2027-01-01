/**
 * What aquaman wrote into the settings of other programs, for a person to
 * see: the file and each entry, named by where it stands in it. Read from the
 * file as it is now. Everything else in these files is the person's and can
 * hold keys, so an entry is shown only in a form this file spells out, and a
 * value in any other form is described, never repeated.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfigDir, isAquamanPlaceholder } from '../core/index.js';
import { findOnPath } from '../core/credentials/vault-cli.js';
import type { HermesStoredValue } from '../hermes/config-writer.js';
import { isOurAddress } from '../move/openclaw-routes.js';
import { isAquamanRef, isAquamanSecretsProvider } from '../openclaw/secretref.js';

export interface Wrote { file: string; lines: string[] }
export type CodingAgent = 'claude-code' | 'codex' | 'grok-build' | 'antigravity' | 'copilot';

interface Coding { title: string; command: string; /** The macOS app's folder name. */ app?: string; /** What it calls itself, where another program has the same command. */ says?: RegExp; files: () => string[]; /** Where it finds skills. */ skills: () => string }
const home = (...p: string[]): string => path.join(os.homedir(), ...p);

/** The coding agents, and the files `aquaman-coder setup` writes for each. */
const shared = (): string => home('.agents', 'skills');
export const CODING: Record<CodingAgent, Coding> = {
  'claude-code': { title: 'Claude Code', command: 'claude', files: () => [path.join(process.env['CLAUDE_CONFIG_DIR'] || home('.claude'), 'settings.json')], skills: () => path.join(process.env['CLAUDE_CONFIG_DIR'] || home('.claude'), 'skills') },
  codex: { title: 'Codex', command: 'codex', files: () => [path.join(process.env['CODEX_HOME'] || home('.codex'), 'hooks.json')], skills: shared },
  'grok-build': { title: 'Grok Build', command: 'grok', app: 'Grok Build.app', files: () => [path.join(process.env['GROK_HOME'] || home('.grok'), 'hooks', 'aquaman.json'), home('.cursor', 'hooks.json')], skills: shared },
  antigravity: { title: 'Antigravity', command: 'agy', app: 'Antigravity.app', files: () => [home('.gemini', 'config', 'hooks.json')], skills: shared },
  copilot: { title: 'Copilot CLI', command: 'copilot', says: /GitHub Copilot/, files: () => [path.join(process.env['COPILOT_HOME'] || home('.copilot'), 'hooks', 'aquaman.json')], skills: shared },
};
export const isCoding = (name: string): name is CodingAgent => Object.hasOwn(CODING, name);

/** Where a coding agent is installed: its command, or its app, which names no version. */
export function codingProgram(name: CodingAgent): { command: string | null } | null {
  const { command, app } = CODING[name];
  const program = findOnPath(command);
  if (program) return { command: program };
  return app && ['/Applications', path.join(os.homedir(), 'Applications')].some((d) => fs.existsSync(path.join(d, app))) ? { command: null } : null;
}

const readJson = (file: string): unknown => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } };

const HOOK = /aquaman[- ]coder hook/;
const PLAIN_HOOK = /^aquaman[- ]coder hook(?: --host [a-z-]+)?(?: \|\| true)?$/;

/** The hooks and the sandbox's socket entry in an agent's settings, wherever they stand. */
export function hookLines(settings: unknown, socket: string): string[] {
  const out: string[] = [];
  const walk = (value: unknown, at: string[]): void => {
    if (typeof value === 'string') {
      if (at.at(-1) === 'command' && HOOK.test(value)) out.push(`${at.slice(0, -1).filter((k, i) => k !== 'hooks' || i === 0).join(' › ')}: ${PLAIN_HOOK.test(value) ? value : 'a command that runs aquaman'}`);
      else if (value === socket) out.push(`${at.join(' › ')}: ${value}`);
    } else if (Array.isArray(value)) for (const v of value) walk(v, at);
    else if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, [...at, /^[\w.-]{1,60}$/.test(k) ? k : '…']);
  };
  walk(settings, []);
  return [...new Set(out)];
}

export function wroteForCoding(agent: CodingAgent): Wrote[] {
  let socket = path.join(getConfigDir(), 'proxy.sock');
  // The entry is the real path; the socket itself is there only while aquaman runs.
  try { socket = path.join(fs.realpathSync(getConfigDir()), 'proxy.sock'); } catch { /* as it is spelled */ }
  const skill = path.join(CODING[agent].skills(), 'aquaman-credentials', 'SKILL.md');
  return [
    ...CODING[agent].files().map((file) => ({ file, lines: hookLines(readJson(file), socket) })),
    { file: skill, lines: fs.existsSync(skill) ? ['how to ask you for a key, and never to write one into a file or a chat'] : [] },
  ].filter((w) => w.lines.length > 0);
}

export function wroteForOpenClaw(file: string, config: any): Wrote[] {
  const lines: string[] = [];
  const REF = 'a reference to aquaman, not the key';
  if (isAquamanSecretsProvider(config?.secrets?.providers?.aquaman)) lines.push('secrets › providers › aquaman: the program that answers those references');
  if (config?.plugins?.entries?.['aquaman-plugin']) lines.push('plugins › entries › aquaman-plugin: ' + (pluginOff(config) ? 'switched off' : 'switched on'));
  for (const s of ['anthropic', 'openai']) {
    const p = config?.models?.providers?.[s];
    if (isOurAddress(p?.baseUrl, p?.apiKey)) lines.push(`models › providers › ${s} › baseUrl: ${p.baseUrl}`);
    if (isAquamanRef(p?.apiKey)) lines.push(`models › providers › ${s} › apiKey: ${REF}`);
  }
  const t = config?.channels?.telegram;
  if (isOurAddress(t?.apiRoot, t?.botToken)) lines.push(`channels › telegram › apiRoot: ${t.apiRoot}`);
  if (isAquamanRef(t?.botToken)) lines.push(`channels › telegram › botToken: ${REF}`);
  return lines.length ? [{ file, lines }] : [];
}

/** Whether the person's settings keep aquaman's plugin switched off. */
export const pluginOff = (config: any): boolean => config?.plugins?.entries?.['aquaman-plugin']?.enabled === false;

export const valueOf = (have: HermesStoredValue | undefined): string | undefined => (have?.state === 'set' ? have.value : undefined);

/** The settings `aquaman hermes setup` can store. */
export const HERMES_SETTINGS = ['AQUAMAN_LOOPBACK_URL', 'AQUAMAN_LOOPBACK_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_KEY'] as const;

/** From what Hermes itself answered about those names; its file is not opened. */
export function wroteForHermes(file: string, stored: Record<string, HermesStoredValue>): Wrote[] {
  const lines = HERMES_SETTINGS.flatMap((name) => {
    const have = stored[name];
    if (have?.state !== 'set') return [];
    if (name.endsWith('_URL')) return isOurAddress(have.value, valueOf(stored[name.replace('_BASE_URL', '_API_KEY')])) || (name === 'AQUAMAN_LOOPBACK_URL' && /^http:\/\/127\.0\.0\.1:\d+$/.test(have.value)) ? [`${name}: ${have.value}`] : [];
    return isAquamanPlaceholder(have.value) ? [`${name}: a local token, not the key`] : [];
  });
  return lines.length ? [{ file, lines }] : [];
}
