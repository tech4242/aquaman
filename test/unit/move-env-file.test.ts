/** Changing one line of a `.env` file leaves every other byte as it was, or changes nothing. */
import { describe, it, expect } from 'vitest';
import { assignment, envLines, withValue, withoutName } from '../../packages/proxy/src/move/env-file.js';

const NAME = 'OPENAI_API_KEY';
const URL_VALUE = 'http://127.0.0.1:8585/openai/v1';

describe('.env files: what is changed and what is not', () => {
  const same: Array<[string, string, string]> = [
    ['a bare value', 'A=1\nOPENAI_API_KEY=old\nB=2\n', 'A=1\nOPENAI_API_KEY=new\nB=2\n'],
    ['double quotes', 'OPENAI_API_KEY="old"\n', 'OPENAI_API_KEY="new"\n'],
    ['single quotes', "OPENAI_API_KEY='old'\n", "OPENAI_API_KEY='new'\n"],
    ['export', 'export OPENAI_API_KEY=old\n', 'export OPENAI_API_KEY=new\n'],
    ['spaces around the sign', '  OPENAI_API_KEY = old\n', '  OPENAI_API_KEY = new\n'],
    ['a comment after the value', 'OPENAI_API_KEY=old # mine\n', 'OPENAI_API_KEY=new # mine\n'],
    ['Windows line ends', 'A=1\r\nOPENAI_API_KEY=old\r\nB=2\r\n', 'A=1\r\nOPENAI_API_KEY=new\r\nB=2\r\n'],
    ['no line break at the end', 'A=1\nOPENAI_API_KEY=old', 'A=1\nOPENAI_API_KEY=new'],
    ['a commented copy above', '#OPENAI_API_KEY=older\nOPENAI_API_KEY=old\n', '#OPENAI_API_KEY=older\nOPENAI_API_KEY=new\n'],
    ['a byte that is not ASCII beside it', 'NOTE=grüße\nOPENAI_API_KEY=old\n', 'NOTE=grüße\nOPENAI_API_KEY=new\n'],
  ];
  it.each(same)('%s', (_what, before, after) => {
    expect(withValue(before, NAME, 'new')).toBe(after);
    // And back again, byte for byte.
    expect(withValue(after, NAME, 'old')).toBe(before);
  });

  const added: Array<[string, string, string]> = [
    ['in the middle', 'OPENAI_API_KEY=k\nB=2\n', `OPENAI_API_KEY=k\nOPENAI_BASE_URL=${URL_VALUE}\nB=2\n`],
    ['after the last line without a break', 'OPENAI_API_KEY=k', `OPENAI_API_KEY=k\nOPENAI_BASE_URL=${URL_VALUE}`],
    ['with Windows line ends', 'OPENAI_API_KEY=k\r\nB=2\r\n', `OPENAI_API_KEY=k\r\nOPENAI_BASE_URL=${URL_VALUE}\r\nB=2\r\n`],
    ['exported like its neighbour', 'export OPENAI_API_KEY="k"\n', `export OPENAI_API_KEY="k"\nexport OPENAI_BASE_URL=${URL_VALUE}\n`],
  ];
  it.each(added)('the address is added %s, and taking it out again gives the first file', (_what, before, after) => {
    const next = withValue(before, 'OPENAI_BASE_URL', URL_VALUE, NAME);
    expect(next).toBe(after);
    expect(withoutName(next, 'OPENAI_BASE_URL')).toBe(before);
  });

  const refused: Array<[string, string, string]> = [
    ['set twice', 'OPENAI_API_KEY=a\nOPENAI_API_KEY=b\n', 'twice'],
    ['a value that refers to another', 'OPENAI_API_KEY=${OTHER}\n', 'unclear'],
    ['an escape', 'OPENAI_API_KEY="a\\nb"\n', 'unclear'],
    ['a hash inside a bare value', 'OPENAI_API_KEY=a#b\n', 'unclear'],
    ['text after the closing quote', 'OPENAI_API_KEY="a"b\n', 'unclear'],
    ['white space inside a bare value', 'OPENAI_API_KEY=a b\n', 'unclear'],
    ['nothing at all', 'OPENAI_API_KEY=\n', 'unclear'],
    ['a value over several lines', 'OPENAI_API_KEY="a\nb"\n', 'missing'],
    ['only inside another value', 'NOTE="\nOPENAI_API_KEY=a\n"\n', 'missing'],
  ];
  it.each(refused)('not changed: %s', (_what, text, reason) => {
    expect(assignment(text, NAME)).toEqual({ ok: false, reason });
    expect(() => withValue(text, NAME, 'new')).toThrow();
  });

  it('writes no value a loader could read as anything but itself', () => {
    for (const bad of ['a b', 'a"b', 'a$b', 'a\nB=1', 'a#b', '']) expect(() => withValue('OPENAI_API_KEY=x\n', NAME, bad)).toThrow();
  });

  it('gives each assignment its line number', () => {
    expect(envLines('# c\n\nA=1\nB="x"\n').map((l) => [l.name, l.value, l.line])).toEqual([['A', '1', 3], ['B', 'x', 4]]);
  });
});
