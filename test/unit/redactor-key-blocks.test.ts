/**
 * The private key block reader: what counts as a block, and that the answer
 * does not depend on how the text is cut.
 *
 * Short texts are cut in two at every position; texts around the reader's
 * bounds (64 KiB of block, 4096 characters on one line, 256 characters of a
 * line) are cut at seeded random places, many times.
 */

import { describe, it, expect } from 'vitest';
import { createKeyBlockReader, replaceKeyBlocks, KEY_BLOCK_MAX, SAME_LINE_MAX, LINE_MAX } from '../../packages/proxy/src/core/redactor/key-blocks.js';

const M = '[REDACTED:private-key]';
const BEGIN = '-----BEGIN PRIVATE KEY-----';
const END = '-----END PRIVATE KEY-----';
const whole = (text: string) => replaceKeyBlocks(text, M).output;

function pieces(text: string, cuts: number[]): string {
  const reader = createKeyBlockReader(M);
  let out = '';
  let at = 0;
  for (const cut of [...cuts, text.length]) {
    out += reader.push(text.slice(at, cut));
    at = cut;
  }
  return out + reader.end();
}

function everyCut(text: string, want: string) {
  expect(whole(text)).toBe(want);
  for (let cut = 0; cut <= text.length; cut++) expect(pieces(text, [cut]), `cut at ${cut}`).toBe(want);
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCuts(text: string, want: string, rounds = 60, seed = 7) {
  expect(whole(text)).toBe(want);
  const rnd = mulberry32(seed);
  for (let round = 0; round < rounds; round++) {
    const cuts = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => Math.floor(rnd() * text.length)).sort((a, b) => a - b);
    expect(pieces(text, cuts), `cuts ${cuts.join(',')}`).toBe(want);
  }
  // And one character at a time around each bound.
  for (const near of [KEY_BLOCK_MAX, SAME_LINE_MAX, LINE_MAX]) {
    if (near + 3 < text.length) expect(pieces(text, [near - 2, near - 1, near, near + 1, near + 2, near + 3])).toBe(want);
  }
}

const KEY_LINE = 'MIIEowIBAAKCAQEAxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyz';

describe('private key blocks: what is one', () => {
  const blocks: Array<[string, string, string]> = [
    ['a block over several lines', `a\n${BEGIN}\n${KEY_LINE}\n${KEY_LINE}\n${END}\nb\n`, `a\n${M}\nb\n`],
    ['a block with CRLF line ends', `${BEGIN}\r\n${KEY_LINE}\r\n${END}\r\n`, `${M}\r\n`],
    ['a block with its line breaks written as \\n', `{"key":"${BEGIN}\\n${KEY_LINE}\\n${END}\\n"}`, `{"key":"${M}\\n"}`],
    ['a block with its line breaks written as \\r\\n', `{"key":"${BEGIN}\\r\\n${KEY_LINE}\\r\\n${END}"}`, `{"key":"${M}"}`],
    ['a block on one line with spaces for line breaks', `KEY="${BEGIN} ${KEY_LINE} ${END}"\n`, `KEY="${M}"\n`],
    ['a block on one line with its line breaks escaped twice', `"${BEGIN}\\\\n${KEY_LINE}\\\\n${END}"\n`, `"${M}"\n`],
    ['an indented block (a YAML block scalar)', `key: |\n  ${BEGIN}\n  ${KEY_LINE}\n  ${END}\n`, `key: |\n  ${M}\n`],
    ['a block with PEM header lines', `${BEGIN}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,AB12\n\n${KEY_LINE}\n${END}\n`, `${M}\n`],
    ['a PGP block with armor headers and a checksum line', `-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: x\nComment: y\n\n${KEY_LINE}\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----\n`, `${M}\n`],
    ['a block with base64url lines and a shortened one', `${BEGIN}\nabc-def_ghi\nMIIE...\n${END}\n`, `${M}\n`],
    ['a block with a marker an earlier pattern left in it', `${BEGIN}\nMIIE[REDACTED:injected-value]xyz\n${END}\n`, `${M}\n`],
    ['a block that was never closed, followed by a whole one', `${BEGIN}\n${KEY_LINE}\n${BEGIN}\n${KEY_LINE}\n${END}\n`, `${M}\n`],
    ['two blocks', `${BEGIN}\n${KEY_LINE}\n${END}\n${BEGIN}\n${KEY_LINE}\n${END}\n`, `${M}\n${M}\n`],
    ['a block right after dashes', `------${BEGIN}\n${KEY_LINE}\n${END}\n`, `------${M}\n`],
    ['a block with text after the END marker on its line', `${BEGIN}\n${KEY_LINE}\n${END} trailing\n`, `${M} trailing\n`],
    ['an empty block', `${BEGIN}\n${END}\n`, `${M}\n`],
    ['an RSA block', `-----BEGIN RSA PRIVATE KEY-----\n${KEY_LINE}\n-----END RSA PRIVATE KEY-----`, M],
  ];
  it.each(blocks)('%s', (_name, text, want) => {
    everyCut(text, want);
  });

  const mentions: Array<[string, string]> = [
    ['a BEGIN marker in a sentence', `error: expected ${BEGIN} header\nnext line\n`],
    ['a BEGIN marker at the end of a JSON string', `{"text":"${BEGIN}"}\n{"ok":true}\n`],
    ['a BEGIN marker, an escaped line break and prose', `{"text":"the header is ${BEGIN}\\nand then base64"}\n{"ok":true}\n`],
    ['a BEGIN line and a line of other text', `${BEGIN}\n(this file is a template)\n`],
    ['BEGIN lines with nothing between them', `${BEGIN}\n${BEGIN}\n${BEGIN}\nx y\n`],
    ['a block with a line of other text in it', `${BEGIN}\n# a comment\n${KEY_LINE}\n${END}\n`],
    ['a block with a line of other text after key lines', `${BEGIN}\n${KEY_LINE}\nnot key material!\n${KEY_LINE}\n${END}\n`],
    ['a block the text ends inside', `${BEGIN}\n${KEY_LINE}\n${KEY_LINE}`],
    ['a BEGIN marker at the very end', `text ${BEGIN}`],
    ['the beginning of a BEGIN marker at the very end', 'text -----BEGIN PRIV'],
    ['another kind of BEGIN line', `-----BEGIN CERTIFICATE-----\n${KEY_LINE}\n-----END CERTIFICATE-----\n`],
    ['an END marker alone', `${KEY_LINE}\n${END}\n`],
  ];
  it.each(mentions)('not a block: %s', (_name, text) => {
    everyCut(text, text);
  });

  it('a mention is settled by the line that follows the marker, and nothing after it is waited for', () => {
    const reader = createKeyBlockReader(M);
    expect(reader.push(`{"text":"the header is ${BEGIN}\\nand then base64"}\n`)).toBe(`{"text":"the header is ${BEGIN}\\nand then base64"}\n`);
    expect(reader.push('{"ok":true}\n')).toBe('{"ok":true}\n');
    expect(reader.push(`${BEGIN}\n`)).toBe('');
    expect(reader.push('(a template)\n')).toBe(`${BEGIN}\n(a template)\n`);
  });
});

describe('private key blocks: at the bounds', () => {
  const lines = (n: number) => `${KEY_LINE}\n`.repeat(n);
  const overBlock = Math.ceil(KEY_BLOCK_MAX / (KEY_LINE.length + 1)) + 40;

  it('a block longer than is held, with its END line', () => {
    randomCuts(`a\n${BEGIN}\n${lines(overBlock)}${END}\nb\n`, `a\n${M}\nb\n`);
  });

  it('a block longer than is held, ended by a line of other text', () => {
    randomCuts(`a\n${BEGIN}\n${lines(overBlock)}something else\n${KEY_LINE}\n`, `a\n${M}something else\n${KEY_LINE}\n`);
  });

  it('a block longer than is held that the text ends inside, in the middle of a line', () => {
    randomCuts(`${BEGIN}\n${lines(overBlock)}${KEY_LINE.slice(0, 17)}`, M);
  });

  it('a block longer than is held with a base64 line of 300,000 characters in it', () => {
    randomCuts(`${BEGIN}\n${lines(overBlock)}${'QUJD'.repeat(75_000)}\n${lines(3)}${END}\nafter\n`, `${M}\nafter\n`);
  });

  it('a block of one base64 line that passes what is held', () => {
    randomCuts(`${BEGIN}\n${'QUJD'.repeat(20_000)}\n${END}\nafter\n`, `${M}\nafter\n`);
  });

  it('a block just under what is held, never closed, is written as it is', () => {
    const under = Math.floor((KEY_BLOCK_MAX - BEGIN.length - 1) / (KEY_LINE.length + 1)) - 1;
    const text = `${BEGIN}\n${lines(under)}then other text\n`;
    randomCuts(text, text);
  });

  it('every length of block around what is held gives the same answer whole and cut', () => {
    const base = Math.floor((KEY_BLOCK_MAX - BEGIN.length - 1) / (KEY_LINE.length + 1)) - 1;
    for (let extra = 0; extra <= KEY_LINE.length + 2; extra += 3) {
      const text = `${BEGIN}\n${lines(base)}${'Q'.repeat(extra)}\nthen other text\n`;
      const want = whole(text);
      const rnd = mulberry32(extra + 1);
      for (let round = 0; round < 6; round++) {
        const cuts = [KEY_BLOCK_MAX - 80 + Math.floor(rnd() * 160), KEY_BLOCK_MAX + Math.floor(rnd() * 200)].sort((a, b) => a - b);
        expect(pieces(text, cuts), `extra ${extra}, cuts ${cuts.join(',')}`).toBe(want);
      }
    }
  });

  it('a line of other text longer than a line is read for ends a block where it passes that length', () => {
    const text = `${BEGIN}\n${KEY_LINE}\n${'not base64! '.repeat(40)}\n${END}\n`;
    randomCuts(text, text);
    const long = `${BEGIN}\n${lines(overBlock)}${'not base64! '.repeat(40)}\n${END}\n`;
    randomCuts(long, `${M}${'not base64! '.repeat(40)}\n${END}\n`);
  });

  it('on one line, an END marker inside the reach of the BEGIN marker makes a block, and one past it does not', () => {
    const inside = `x ${BEGIN}${' Zm9v'.repeat((SAME_LINE_MAX - BEGIN.length - END.length - 10) / 5)} ${END} y\n`;
    randomCuts(inside, `x ${M} y\n`);
    const past = `x ${BEGIN}${' Zm9v'.repeat(SAME_LINE_MAX / 5)} ${END} y\n`;
    randomCuts(past, past);
    for (let pad = SAME_LINE_MAX - BEGIN.length - END.length - 4; pad <= SAME_LINE_MAX - BEGIN.length - END.length + 4; pad++) {
      const text = `${BEGIN}${'z'.repeat(pad)}${END}\n`;
      const want = whole(text);
      for (const cut of [1, BEGIN.length + pad - 1, BEGIN.length + pad + 3, text.length - 2]) expect(pieces(text, [cut]), `pad ${pad}, cut ${cut}`).toBe(want);
    }
  });

  it('holds nothing for a long block once its marker is written', () => {
    const reader = createKeyBlockReader(M);
    let out = reader.push(`${BEGIN}\n`);
    const chunk = lines(200);
    for (let i = 0; i < 400; i++) out += reader.push(chunk); // about 5 MiB
    expect(out).toBe(M);
    expect(reader.push(`${END}\nafter\n`)).toBe('\nafter\n');
    expect(reader.count()).toBe(1);
  });
});
