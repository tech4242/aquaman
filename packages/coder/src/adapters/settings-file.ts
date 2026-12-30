/**
 * Reading and changing a JSON settings file that belongs to an agent host. A
 * file that is not valid JSON is never written, a change goes in by temp file
 * and rename, and a link (dotfiles kept elsewhere) stays a link.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type Json = Record<string, any>;

const HOOK_MARKS = ['aquaman coder hook', 'aquaman-coder hook'];

/** Whether a hook entry runs aquaman, in either spelling and also behind a wrapper of the person's. */
export const runsAquaman = (h: unknown): boolean => {
  const command = (h as { command?: unknown } | null)?.command;
  return typeof command === 'string' && HOOK_MARKS.some((m) => command.includes(m));
};

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function readSettings(file: string): Json | null {
  if (!fs.existsSync(file)) return null;
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new Error(`Existing ${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(data)) throw new Error(`Existing ${file} does not hold a JSON object`);
  return data as Json;
}

/** The file behind a link, also one that is not there yet. */
function targetOf(file: string): string {
  let at = file;
  for (let hops = 0; hops < 40; hops++) {
    let next: string;
    try { next = fs.readlinkSync(at); } catch { break; }
    at = path.resolve(path.dirname(at), next);
  }
  try { return fs.realpathSync(at); } catch { return at; }
}

const isLink = (file: string): boolean => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };

export function writeSettings(file: string, data: unknown): void {
  const target = targetOf(file);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, target);
}

export interface FileChange { path: string; changed: boolean }

/** Applies `change` to the file's content and writes it only if that made a difference. A file left empty by it is removed when `whole` says it was aquaman's alone. */
export function changeSettings(file: string, change: (data: Json) => void, whole = false): FileChange {
  const before = readSettings(file);
  const data: Json = before ? structuredClone(before) : {};
  change(data);
  if (JSON.stringify(before ?? {}) === JSON.stringify(data)) return { path: file, changed: false };
  // Behind a link is a file the person keeps elsewhere, so it is emptied and not taken away.
  if (whole && Object.keys(data).length === 0 && !isLink(file)) fs.rmSync(file);
  else writeSettings(file, data);
  return { path: file, changed: true };
}

/** Adds aquaman's entry to an event unless it is there, whatever stands beside it. */
export function addHook(events: Json, event: string, entry: object): void {
  if (!isObject(events) || !Array.isArray(events[event] ?? [])) throw new Error('Its hooks are not in the form the agent reads, so they were left as they are');
  if (!hasAquaman(events[event])) (events[event] ??= []).push(entry);
}

/** Takes aquaman's handlers out of one event's groups (`[{ matcher, hooks: [...] }]`) and drops what that emptied. */
export function withoutAquaman(events: Json): void {
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) continue;
    const left = groups
      .map((g) => (Array.isArray(g?.hooks) && g.hooks.some(runsAquaman) ? { ...g, hooks: g.hooks.filter((h: unknown) => !runsAquaman(h)) } : g))
      .filter((g) => !(Array.isArray(g?.hooks) && g.hooks.length === 0) && !runsAquaman(g));
    if (left.length === groups.length && left.every((g, i) => g === groups[i])) continue;
    if (left.length > 0) events[event] = left;
    else delete events[event];
  }
}

/** Whether an event has aquaman's handler, in a group or listed directly. */
export const hasAquaman = (groups: unknown): boolean =>
  Array.isArray(groups) && groups.some((g) => runsAquaman(g) || (Array.isArray(g?.hooks) && g.hooks.some(runsAquaman)));
