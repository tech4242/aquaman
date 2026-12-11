/**
 * Private key blocks, recognised as the text arrives.
 *
 * One reader serves both ways of redacting: `redact()` gives it a whole text
 * and a stream gives it the pieces, and because it takes its input one
 * character after another and decides only on what it has seen, the result
 * is the same however the text is cut.
 *
 * What is a block:
 *
 *   - on one line, a BEGIN marker and an END marker within SAME_LINE_MAX
 *     characters from where the BEGIN marker starts, whatever stands
 *     between them (a key in a quoted string, however its line breaks are
 *     written);
 *   - over several lines, a BEGIN marker with nothing after it on its line,
 *     then key material, then a line with an END marker. A line break is a
 *     real one or one written as `\n` in a quoted string. Key material is
 *     lines of base64 in either alphabet, with the dots somebody shortened a
 *     key with (indented or not), the header lines PEM and PGP armor
 *     use, empty lines, markers an earlier pattern left, and a further BEGIN
 *     line after key lines;
 *   - a block of the second kind that has grown past KEY_BLOCK_MAX is a
 *     block whether or not an END line follows: its marker is written then,
 *     and what continues it is dropped as it arrives, so nothing is held for
 *     it and none of it is written.
 *
 * A BEGIN marker followed by anything else is a mention of one (a log line,
 * a sentence, a JSON string) and is written as it is, with what follows it:
 * the first line that is not key material settles it, so a program that
 * answers a line at a time is never waited on for longer than that line. A
 * block with a line of other text inside it is therefore not a key block
 * here. Nor is one the text ends inside before KEY_BLOCK_MAX.
 */

const KEY_KIND = '(?:RSA |OPENSSH |EC |DSA |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?';
const BEGIN = new RegExp(`-----BEGIN ${KEY_KIND}-----`, 'g');
const END = new RegExp(`-----END ${KEY_KIND}-----`);
/** The end of a text that may be the beginning of a BEGIN marker. */
const BEGIN_ARRIVING = /-{1,5}$|-----(?:B|BE|BEG|BEGI|BEGIN(?: [A-Z ]{0,32}-{0,4})?)$/;
const BEGIN_LINE = new RegExp(`^[ \\t]*-----BEGIN ${KEY_KIND}-----[ \\t]*$`);
// One run of white space, then at most one of the two forms: written so that
// no part of a line can be matched by two parts of the pattern.
const BODY_LINE = /^[ \t]*(?:(?:[A-Za-z0-9+/=_.-]|\[REDACTED:[a-z-]+\])+[ \t]*|(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID):(?: .*)?)?$/;
/** The beginning of a line of base64 that is longer than LINE_MAX. */
const BODY_START = /^[ \t]*(?:[A-Za-z0-9+/=_.-]|\[REDACTED:[a-z-]+\])+$/;
const BLANK = /^[ \t]*$/;

/** How far apart a BEGIN and an END marker on one line may be. */
export const SAME_LINE_MAX = 4096;
/** How much of a block over several lines is held while its END line has not arrived. */
export const KEY_BLOCK_MAX = 64 * 1024;
/** The longest line that is read as anything but base64. */
export const LINE_MAX = 256;

export interface KeyBlockReader {
  /** Take the next piece; returns the text that is settled, blocks replaced by the marker. */
  push(text: string): string;
  /** The text ended; returns the rest. */
  end(): string;
  /** How many blocks were replaced. */
  count(): number;
}

interface LineEnd {
  /** Where the line's content ends. */
  at: number;
  /** The length of the line break there; 0 when the text ends first. */
  len: number;
  /** The text ended before the line did, or inside what may be a line break. */
  open: boolean;
}

/** Where the line that is being read ends, looking from `from` on. */
function lineEnd(text: string, from: number): LineEnd {
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) return { at: i, len: 1, open: false };
    if (c === 13) {
      if (i + 1 === text.length) return { at: i, len: 0, open: true };
      if (text.charCodeAt(i + 1) === 10) return { at: i, len: 2, open: false };
    } else if (c === 92) {
      const next = text.slice(i, i + 4);
      if (next.startsWith('\\n')) return { at: i, len: 2, open: false };
      if (next === '\\r\\n') return { at: i, len: 4, open: false };
      if (i + next.length === text.length && '\\r\\n'.startsWith(next)) return { at: i, len: 0, open: true };
    }
  }
  return { at: text.length, len: 0, open: true };
}

export function createKeyBlockReader(marker: string): KeyBlockReader {
  /**
   * 'normal': looking for a BEGIN marker; `buf` is what could still be the
   * start of one. 'line': `buf` begins with a BEGIN marker and its line is
   * being read. 'body': the lines after it; `buf` begins with the BEGIN
   * marker, or, once the block is `long`, with the line being read.
   */
  let mode: 'normal' | 'line' | 'body' = 'normal';
  let buf = '';
  let markerLen = 0;
  /** In 'body': where the line being read begins, and how far it has been searched for its end. */
  let scan = 0;
  let seen = 0;
  let keyLines = 0;
  let long = false;
  /** The block is long and the line being read is base64: its characters are dropped as they arrive. */
  let skipping = false;
  let found = 0;
  let out = '';
  let ending = false;

  const toNormal = (rest: string) => {
    buf = rest;
    mode = 'normal';
    long = false;
    skipping = false;
  };

  /** One step; false when nothing more can be decided with what has arrived. */
  const step = (): boolean => {
    if (mode === 'normal') {
      BEGIN.lastIndex = 0;
      const begin = BEGIN.exec(buf);
      if (!begin) {
        let hold = buf.length;
        if (!ending) {
          const tail = buf.slice(-64);
          const arriving = BEGIN_ARRIVING.exec(tail);
          if (arriving) hold = buf.length - (tail.length - arriving.index);
        }
        out += buf.slice(0, hold);
        buf = buf.slice(hold);
        return false;
      }
      out += buf.slice(0, begin.index);
      buf = buf.slice(begin.index);
      markerLen = begin[0].length;
      mode = 'line';
      seen = 0;
      return true;
    }

    if (mode === 'line') {
      // The line the marker stands on, as far as an END marker on it counts.
      const from = Math.max(markerLen, seen);
      const newline = buf.indexOf('\n', from);
      seen = newline === -1 ? buf.length : newline;
      const lineStop = Math.min(newline === -1 ? buf.length : newline, SAME_LINE_MAX);
      const end = END.exec(buf.slice(markerLen, lineStop));
      if (end) {
        found++;
        out += marker;
        toNormal(buf.slice(markerLen + end.index + end[0].length));
        return true;
      }
      if (newline === -1 && buf.length < SAME_LINE_MAX && !ending) return false;
      // No END marker on this line. A block over several lines begins with
      // nothing between the marker and the first line break, real or written.
      // The line break has to stand, whole, within the length a line is read
      // to: a stream decides at that length, and a whole text decides the same.
      const le = lineEnd(buf, markerLen);
      if (!le.open && le.at + 4 <= SAME_LINE_MAX && BLANK.test(buf.slice(markerLen, le.at))) {
        mode = 'body';
        scan = le.at + le.len;
        seen = scan;
        keyLines = 0;
        long = false;
        skipping = false;
        return true;
      }
      // A mention: the marker is ordinary text, and what follows is read for another.
      out += buf.slice(0, markerLen);
      toNormal(buf.slice(markerLen));
      return true;
    }

    // mode === 'body'
    const le = lineEnd(buf, Math.max(scan, seen - 3));
    const open = le.open && !ending;
    const stop = open || !le.open ? le.at : buf.length;
    seen = stop;

    if (skipping) {
      // The rest of a long line of base64 in a long block.
      if (open) {
        // Keep only what may be the start of a line break.
        buf = buf.slice(stop);
        scan = 0;
        seen = 0;
        return false;
      }
      buf = buf.slice(stop + le.len);
      scan = 0;
      seen = 0;
      skipping = false;
      keyLines++;
      return true;
    }

    /** The block is not one, or a long one ends here: what was held is ordinary text. */
    const leave = (): boolean => {
      if (!long) out += buf.slice(0, scan);
      toNormal(buf.slice(scan));
      return true;
    };
    const accept = (): boolean => {
      scan = stop + le.len;
      seen = scan;
      if (long) {
        buf = buf.slice(scan);
        scan = 0;
        seen = 0;
      }
      return true;
    };

    // The block passes the most that is held for one while this line is read.
    if (!long && stop > KEY_BLOCK_MAX) {
      const prefix = buf.slice(scan, KEY_BLOCK_MAX + 1);
      if (prefix.length > LINE_MAX && !BODY_START.test(prefix.slice(0, LINE_MAX + 1))) return leave();
      found++;
      out += marker;
      long = true;
      buf = buf.slice(scan);
      seen -= scan;
      scan = 0;
      return true;
    }

    const length = stop - scan;
    if (length > LINE_MAX) {
      // Judged by its beginning: base64 that goes on, or something else.
      if (!BODY_START.test(buf.slice(scan, scan + LINE_MAX + 1))) return leave();
      if (long) {
        skipping = true;
        return true;
      }
      if (open) return false;
      keyLines++;
      return accept();
    }
    if (open) return false;

    const content = buf.slice(scan, stop);
    const end = END.exec(content);
    if (end) {
      if (!long) {
        found++;
        out += marker;
      }
      toNormal(buf.slice(scan + end.index + end[0].length));
      return true;
    }
    if (ending && stop === buf.length && le.len === 0 && content === '') {
      // The text ended inside the block.
      return leave();
    }
    if (BEGIN_LINE.test(content)) {
      // BEGIN lines with nothing between them are a search for the header, not a key.
      if (keyLines === 0) return leave();
      keyLines = 0;
      return accept();
    }
    if (BODY_LINE.test(content)) {
      if (!BLANK.test(content)) keyLines++;
      return accept();
    }
    return leave();
  };

  const run = (): string => {
    while (step()) { /* until nothing more can be decided */ }
    const settled = out;
    out = '';
    return settled;
  };

  return {
    push(text) {
      if (text === '') return '';
      buf += text;
      return run();
    },
    end() {
      ending = true;
      let settled = run();
      // Whatever is left belongs to a block the text ended inside.
      if (mode === 'body' && !long) settled += buf;
      else if (mode !== 'body') settled += buf;
      buf = '';
      mode = 'normal';
      long = false;
      skipping = false;
      ending = false;
      return settled;
    },
    count: () => found,
  };
}

/** A whole text with its private key blocks replaced by `marker`. */
export function replaceKeyBlocks(text: string, marker: string): { output: string; count: number } {
  // Nothing to do for a text without a BEGIN marker, which is nearly every text.
  if (!text.includes('-----BEGIN ')) return { output: text, count: 0 };
  const reader = createKeyBlockReader(marker);
  const output = reader.push(text) + reader.end();
  return { output, count: reader.count() };
}
