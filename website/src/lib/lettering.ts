import { readFileSync } from 'node:fs';
import path from 'node:path';
import opentype from 'opentype.js';

/** Text as outlines, so that a picture looks the same wherever it is shown and the machine that draws it needs no fonts. */
const load = (file: string) => {
  const data = readFileSync(path.resolve(process.cwd(), 'node_modules/@fontsource', file));
  return opentype.parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
};

export const pixel = load('press-start-2p/files/press-start-2p-latin-400-normal.woff');
export const sans = load('instrument-sans/files/instrument-sans-latin-500-normal.woff');
export const bold = load('instrument-sans/files/instrument-sans-latin-600-normal.woff');

export const words = (f: opentype.Font, text: string, x: number, y: number, size: number, fill: string) =>
  `<path fill="${fill}" d="${f.getPath(text, x, y, size).toPathData(1)}"/>`;

export const widthOf = (f: opentype.Font, text: string, size: number) => f.getAdvanceWidth(text, size);

/** Words broken into lines no wider than `width`. */
export function lines(f: opentype.Font, text: string, width: number, size: number): string[] {
  const out: string[] = [];
  for (const word of text.split(' ')) {
    const longer = out.length ? `${out[out.length - 1]} ${word}` : word;
    if (out.length && widthOf(f, longer, size) <= width) out[out.length - 1] = longer;
    else out.push(word);
  }
  return out;
}

/** A drawing put into another one at a place and a size. */
export const place = (svg: string, x: number, y: number, width: number, height: number, more = '') =>
  svg.replace('<svg ', `<svg x="${x}" y="${y}" width="${width}" height="${height}" ${more} `).trim();
