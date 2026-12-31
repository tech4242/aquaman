import * as sprites from './sprites';
import { MARKS } from './marks';

/** One path per colour, one sub-path per horizontal run. */
export function gridPaths(rows: string[], colours: Record<string, string>): string {
  const paths: Record<string, string> = {};
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const colour = colours[row[x]];
      let end = x;
      while (end < row.length && row[end] === row[x]) end++;
      if (colour) paths[colour] = (paths[colour] ?? '') + `M${x} ${y}h${end - x}v1h-${end - x}z`;
      x = end;
    }
  });
  return Object.entries(paths).map(([fill, d]) => `<path fill="${fill}" d="${d}"/>`).join('');
}

const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" shape-rendering="crispEdges">${body}</svg>\n`;

export type SpriteName = Exclude<keyof typeof sprites, 'PALETTE'>;
export const SPRITE_NAMES = Object.keys(sprites).filter((k) => k !== 'PALETTE') as SpriteName[];
export const spriteFile = (name: SpriteName) => name.toLowerCase().replace(/_/g, '-');

/** `lit` draws the outline in foam instead of ink, for a sprite on dark water. */
export function spriteSvg(name: SpriteName, lit = false): string {
  const rows = sprites[name] as string[];
  const colours = lit ? { ...sprites.PALETTE, '#': sprites.PALETTE.l } : sprites.PALETTE;
  return svg(Math.max(...rows.map((r) => r.length)), rows.length, gridPaths(rows, colours));
}

export const markSvg = (id: string) => svg(MARKS[id].rows[0].length, MARKS[id].rows.length, gridPaths(MARKS[id].rows, MARKS[id].colours));

/** The low sun with gaps that widen towards the horizon, 28 pixels across. */
export function sunSvg(): string {
  const colours = ['#fbdc94', '#fad38b', '#f8c783', '#f5b97c', '#f0a878', '#ea9776', '#e28676'];
  let body = '';
  for (let y = 0; y < 28; y++) {
    if ([15, 18, 21, 23, 25].includes(y)) continue;
    const half = Math.round(Math.sqrt(14 ** 2 - (y + 0.5 - 14) ** 2));
    body += `<path fill="${colours[Math.floor(y / 4)]}" d="M${14 - half} ${y}h${2 * half}v1h-${2 * half}z"/>`;
  }
  return svg(28, 28, body);
}

/** An evening cloud, lit from above. */
export const cloudSvg = () => svg(31, 13, '<path fill="#ff9fc9" d="M12 0h7v1h-7zM10 1h11v1h-11zM9 2h13v1h-13zM8 3h15v1h-15zM7 4h17v1h-17zM3 5h25v1h-25zM1 6h29v2h-29zM0 8h31v1h-31zM1 9h29v2h-29zM7 12h1v1h-1zM23 12h1v1h-1z"/><path fill="#b8498f" d="M1 11h28v1h-28z"/>');
