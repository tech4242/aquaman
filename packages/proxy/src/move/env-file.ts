/**
 * Reading and changing a `.env` file one line at a time.
 *
 * Loaders disagree about the corners of this format (comments after a value,
 * escapes, a name set twice, values over several lines). Only an assignment
 * that every loader reads the same way is changed; `assignment()` answers with
 * a reason for the rest. A change touches the lines it names and no other
 * byte: line endings, comments, order and a missing last line break stay.
 */

import * as fs from 'node:fs';

export interface EnvLine {
  /** 1-based. */
  line: number;
  name: string;
  value: string;
  /** The text before the value: `export NAME="`, say. */
  head: string;
  /** The text after the value: the closing quote and white space, if any. */
  tail: string;
  /** `\n`, `\r\n`, or nothing on a last line without one. */
  end: string;
  /** Offset of the line in the text. */
  at: number;
}

/**
 * A plain file's text, or null. A project's folder can hold anything under
 * any name: a pipe or a device is not waited on, and nothing past `max` bytes
 * is read. Links are followed, since these files are only looked at.
 */
export function readPlain(file: string, max = 1024 * 1024): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    return st.isFile() && st.size <= max ? fs.readFileSync(fd, 'utf-8') : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Where the value of a line without quotes ends: before a comment that follows white space, or before trailing white space. */
function bareEnd(rest: string): number {
  let end = rest.trimEnd().length;
  for (let at = rest.indexOf('#'); at !== -1; at = rest.indexOf('#', at + 1)) {
    if (at === 0 || !/\s/.test(rest[at - 1]!)) continue;
    end = rest.slice(0, at).trimEnd().length;
    break;
  }
  return end;
}

const ASSIGNMENT = /^(\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=[ \t]*)(.*)$/;

/** Every one-line assignment of a file. A value over several lines is left out, and so are the lines inside it. */
export function envLines(text: string): EnvLine[] {
  const out: EnvLine[] = [];
  let at = 0;
  let inside: string | null = null;
  let number = 0;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    number += 1;
    const start = at;
    at += raw.length;
    const end = raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '';
    const body = raw.slice(0, raw.length - end.length);
    if (inside !== null) {
      if (body.includes(inside)) inside = null;
      continue;
    }
    const match = ASSIGNMENT.exec(body);
    if (!match) continue;
    let head = match[1]!;
    const rest = match[3]!;
    let value: string;
    let tail: string;
    const quote = /^["'`]/.exec(rest)?.[0];
    if (quote) {
      const close = rest.indexOf(quote, 1);
      if (close === -1) { inside = quote; continue; }
      head += quote;
      value = rest.slice(1, close);
      tail = rest.slice(close);
    } else {
      const end = bareEnd(rest);
      value = rest.slice(0, end);
      tail = rest.slice(end);
    }
    out.push({ line: number, name: match[2]!, value, head, tail, end, at: start });
  }
  return out;
}

export type EnvAssignment = { ok: true; line: EnvLine } | { ok: false; reason: 'missing' | 'twice' | 'unclear' };

/** The one assignment of `name`, or why there is not exactly one that reads the same everywhere. */
export function assignment(text: string, name: string): EnvAssignment {
  const mine = envLines(text).filter((l) => l.name === name);
  if (mine.length === 0) return { ok: false, reason: 'missing' };
  if (mine.length > 1) return { ok: false, reason: 'twice' };
  const line = mine[0]!;
  // What follows the closing quote, an escape, a `$` some loaders expand, a `#` inside a bare value: read differently from one loader to the next.
  if (!/^["'`]?\s*(?:#.*)?$/.test(line.tail) || /[\\$#"'`\s]/.test(line.value) || line.value === '') return { ok: false, reason: 'unclear' };
  return { ok: true, line };
}

/** Text a change may write as a value: nothing any loader treats specially. */
const PLAIN = /^[A-Za-z0-9._~:/@%+=,-]+$/;

/**
 * The file with `name` set to `value`, in place. With `after`, a name that is
 * not there yet is added on a line of its own below that one.
 */
export function withValue(text: string, name: string, value: string, after?: string): string {
  if (!PLAIN.test(value)) throw new Error(`not a plain value for ${name}`);
  const found = assignment(text, name);
  if (found.ok) return replaceLine(text, found.line, `${found.line.head}${value}${found.line.tail}${found.line.end}`);
  const empty = envLines(text).filter((l) => l.name === name);
  // For a name that may be missing, a line that sets nothing is as good as none, and is filled in.
  if (after !== undefined && empty.length === 1 && empty[0]!.value === '' && /^["'`]?$/.test(empty[0]!.tail)) return replaceLine(text, empty[0]!, `${empty[0]!.head}${value}${empty[0]!.tail}${empty[0]!.end}`);
  if (found.reason !== 'missing' || after === undefined) throw new Error(`${name} cannot be changed: ${found.reason}`);
  const anchor = assignment(text, after);
  if (!anchor.ok) throw new Error(`${after} cannot be changed: ${anchor.reason}`);
  const exported = /^(\s*export\s+)/.exec(anchor.line.head)?.[1] ?? '';
  const newline = anchor.line.end || (text.includes('\r\n') ? '\r\n' : '\n');
  const own = `${anchor.line.head}${anchor.line.value}${anchor.line.tail}`;
  return replaceLine(text, anchor.line, `${own}${newline}${exported}${name}=${value}${anchor.line.end}`);
}

/** The file without the line that sets `name`; unchanged when nothing sets it. */
export function withoutName(text: string, name: string): string {
  const found = assignment(text, name);
  if (!found.ok) {
    if (found.reason === 'missing') return text;
    throw new Error(`${name} cannot be changed: ${found.reason}`);
  }
  const { line } = found;
  const next = replaceLine(text, line, '');
  // The last line of a file that ends without a line break takes the break before it along.
  return line.end === '' ? next.replace(/\r?\n$/, '') : next;
}

function replaceLine(text: string, line: EnvLine, by: string): string {
  const length = line.head.length + line.value.length + line.tail.length + line.end.length;
  return text.slice(0, line.at) + by + text.slice(line.at + length);
}
