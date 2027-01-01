/**
 * The colours of what is printed at a terminal, in one place: aqua for what
 * works and for commands to copy, pink for what is broken, orange for what
 * needs a look, violet for headings, grey for details.
 *
 * No colour in a pipe or a file, and none with NO_COLOR (https://no-color.org).
 A copy of the file of this name in aquaman-proxy, which is not
 * imported here at runtime; a test compares the two.
 */

type Colour = 'aqua' | 'pink' | 'orange' | 'violet' | 'grey';

/** On a dark ground, on a light one, and for a terminal with 256 colours, where one shade has to do for both. */
const SHADES: Record<Colour, [dark: string, light: string, few: string]> = {
  aqua: ['2;47;201;195', '2;11;138;136', '5;30'],
  pink: ['2;255;95;158', '2;212;42;110', '5;162'],
  orange: ['2;255;163;92', '2;184;96;15', '5;166'],
  violet: ['2;180;140;242', '2;122;76;196', '5;98'],
  grey: ['2;141;141;156', '2;108;108;120', '5;244'],
};

type Env = Record<string, string | undefined>;

export function coloursOn(env: Env, tty: boolean): boolean {
  return env['NO_COLOR'] === undefined && (tty || env['FORCE_COLOR'] !== undefined);
}

/** Which shade: a terminal says what it can show in COLORTERM, and some say their ground in COLORFGBG. */
export function shadeFor(env: Env): 0 | 1 | 2 {
  if (!/^(truecolor|24bit)$/i.test(env['COLORTERM'] ?? '') && env['FORCE_COLOR'] !== '3') return 2;
  return /;(7|15)$/.test(env['COLORFGBG'] ?? '') ? 1 : 0;
}

const on = coloursOn(process.env, Boolean(process.stdout.isTTY));
const shade = shadeFor(process.env);

const ESC = '\x1b[';
const put = (colour: Colour, text: string, bold = false): string => (on ? `${ESC}${bold ? '1;' : ''}38;${SHADES[colour][shade]}m${text}${ESC}0m` : text);

export const aqua = (text: string): string => put('aqua', text);
export const pink = (text: string): string => put('pink', text);
export const orange = (text: string): string => put('orange', text);
export const grey = (text: string): string => put('grey', text);
export const heading = (text: string): string => put('violet', text, true);

const MARK: Record<string, (text: string) => string> = { '✓': aqua, '✗': pink, '⚠': orange, '•': orange };
/** A command at the end of a line, after a colon or an arrow. */
const COMMAND = /(: |→ )((?:aquaman|aquaman-coder|openclaw|hermes|npm|brew) [^`"]*[^`".:])$/;

/** One printed line with its mark, its command or its heading in colour. A line that brings colours of its own keeps them. */
export function paint(line: string): string {
  if (!on) return line;
  const [, space, mark, rest] = /^(\s*)([✓✗⚠•])( .*)$/u.exec(line) ?? [];
  if (mark) return `${space}${MARK[mark]!(mark)}${paintCommand(rest!)}`;
  if (line.includes(ESC)) return line;
  const sum = /^(\s*)(All checks passed\.|\d+ issues? found\b)(.*)$/.exec(line);
  if (sum) return `${sum[1]}${(sum[2]!.startsWith('All') ? aqua : pink)(sum[2]!)}${sum[3]}`;
  if (/^ {0,4}[A-Z][^{}[\]"]{2,90}:$/.test(line)) return heading(line);
  return paintCommand(line);
}

const paintCommand = (text: string): string => (text.includes(ESC) ? text : text.replace(COMMAND, (_, before: string, command: string) => before + aqua(command)));

/** From here on `console.log` and `console.error` print in colour, at a terminal. What is not one text is left alone, and so is JSON. */
export function colourConsole(): void {
  if (!on) return;
  for (const name of ['log', 'error'] as const) {
    if (!coloursOn(process.env, Boolean((name === 'log' ? process.stdout : process.stderr).isTTY))) continue;
    const print = console[name].bind(console);
    console[name] = (...parts: unknown[]): void => {
      const [text] = parts;
      if (parts.length !== 1 || typeof text !== 'string' || /^\s*[{[]/.test(text)) print(...parts);
      else print(text.split('\n').map(paint).join('\n'));
    };
  }
}
