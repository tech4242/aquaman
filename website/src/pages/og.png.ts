import type { APIRoute } from 'astro';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import opentype from 'opentype.js';
import sharp from 'sharp';
import { spriteSvg, sunSvg, cloudSvg } from '../lib/draw';
import { packageVersion } from '../lib/site';

/**
 * The picture shown when a link to the site is shared, 1200 by 630. Drawn at
 * every build, so the version in it is the one the packages are at.
 */
const font = (file: string) => {
  const data = readFileSync(path.resolve(process.cwd(), 'node_modules/@fontsource', file));
  return opentype.parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
};
/** Text as outlines, so that the machine that builds needs no fonts. */
const words = (f: opentype.Font, text: string, x: number, y: number, size: number, fill: string) =>
  `<path fill="${fill}" d="${f.getPath(text, x, y, size).toPathData(2)}"/>`;
const place = (svg: string, x: number, y: number, width: number, height: number, more = '') =>
  svg.replace('<svg ', `<svg x="${x}" y="${y}" width="${width}" height="${height}" ${more} `);

export const GET: APIRoute = async () => {
  const pixel = font('press-start-2p/files/press-start-2p-latin-400-normal.woff');
  const sans = font('instrument-sans/files/instrument-sans-latin-500-normal.woff');
  const bold = font('instrument-sans/files/instrument-sans-latin-600-normal.woff');
  const version = `v${packageVersion()}`;
  const [w, h, appX, appY] = [1200, 630, 716, 150];
  const pillX = 78 + 64 + pixel.getAdvanceWidth('aquaman', 26) + 20;
  const pillWidth = bold.getAdvanceWidth(version, 24) + 36;
  const headline = [['The open source,'], ['local', ' credential'], ['broker for your'], ['AI agents']];
  const back = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#251c54"/><stop offset=".34" stop-color="#4d2a6e"/><stop offset=".6" stop-color="#97407c"/><stop offset=".78" stop-color="#e0707c"/><stop offset=".88" stop-color="#f7b384"/></linearGradient></defs>
    <path fill="url(#sky)" d="M0 0h${w}v${h}h-${w}z"/>
    <path fill="#fff" opacity=".45" d="M470 40h4v4h-4zM640 96h4v4h-4zM30 200h4v4h-4zM850 60h4v4h-4z"/>
    ${place(cloudSvg(), 760, 64, 124, 52, 'opacity=".55"')}${place(sunSvg(), 985, 42, 160, 160)}
    <path fill="#ffd9b0" d="M0 554h${w}v8h-${w}z"/><path fill="#17648f" d="M0 562h${w}v68h-${w}z"/>
    ${place(spriteSvg('OCTOPUS'), 60, 50, 64, 52)}${words(pixel, 'aquaman', 142, 91, 26, '#fff')}
    <rect x="${pillX}" y="57" width="${pillWidth}" height="39" rx="19.5" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="2"/>${words(bold, version, pillX + 18, 85, 24, '#5ff0e4')}
    ${headline.map(([first, rest], i) => words(pixel, first, 60, 202 + i * 53.5, 33, rest ? '#5ff0e4' : '#fff') + (rest ? words(pixel, rest, 60 + pixel.getAdvanceWidth(first, 33), 202 + i * 53.5, 33, '#fff') : '')).join('')}
    ${words(sans, 'Mac app and command line.', 60, 426, 26, '#fbeaf3')}${words(sans, 'Works with the vault you have.', 60, 464, 26, '#fbeaf3')}
    <path fill="#07152f" opacity=".4" d="M${appX + 10} ${appY + 10}h${w}v${h}h-${w}z"/><path fill="#0a1c3a" d="M${appX - 1} ${appY - 1}h${w}v${h}h-${w}z"/>
  </svg>`;
  const app = await sharp(path.resolve(process.cwd(), 'src/assets/app-overview.png')).resize({ width: 900 }).extract({ left: 0, top: 0, width: w - appX, height: h - appY }).toBuffer();
  const lights = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="12"><circle cx="6" cy="6" r="5.5" fill="#ff5f57"/><circle cx="24" cy="6" r="5.5" fill="#febc2e"/><circle cx="42" cy="6" r="5.5" fill="#28c840"/></svg>';
  const png = await sharp(Buffer.from(back)).composite([{ input: app, left: appX, top: appY }, { input: Buffer.from(lights), left: appX + 14, top: appY + 15 }]).png({ compressionLevel: 9 }).toBuffer();
  return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
};
