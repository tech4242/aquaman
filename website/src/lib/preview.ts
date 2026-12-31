import path from 'node:path';
import sharp from 'sharp';
import { spriteSvg, sunSvg, cloudSvg } from './draw';
import { bold, pixel, place, sans, widthOf, words } from './lettering';

/**
 * aquaman in one picture, 1200 by 630: what it is, and the Mac app in front
 * of the evening. The website shares it with the version in it (og.png), the
 * README shows it moving and without one (scripts/draw-readme.mjs).
 */
export const [WIDTH, HEIGHT] = [1200, 630];
const [APP_X, APP_Y] = [716, 150];

/** One page of the app as it is seen in the picture, cut off at the right and at the bottom. */
export const appPage = (file: string) =>
  sharp(path.resolve(process.cwd(), 'src/assets', file)).resize({ width: 900 }).extract({ left: 0, top: 0, width: WIDTH - APP_X, height: HEIGHT - APP_Y }).toBuffer();

/** `drift` moves the cloud, in pixels; `twinkle` says which of the stars is out. */
export async function previewPicture(app: Buffer, { version, drift = 0, twinkle = -1 }: { version?: string; drift?: number; twinkle?: number } = {}): Promise<Buffer> {
  const [w, h] = [WIDTH, HEIGHT];
  const headline = [['The open source,'], ['local', ' credential'], ['broker for your'], ['AI agents']];
  const stars = [[470, 40], [640, 96], [30, 200], [850, 60]].map(([x, y], i) => (i === twinkle ? '' : `M${x} ${y}h4v4h-4z`)).join('');
  const pillX = 78 + 64 + widthOf(pixel, 'aquaman', 26) + 20;
  const pill = version
    ? `<rect x="${pillX}" y="57" width="${widthOf(bold, version, 24) + 36}" height="39" rx="19.5" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="2"/>${words(bold, version, pillX + 18, 85, 24, '#5ff0e4')}`
    : '';
  const back = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#251c54"/><stop offset=".34" stop-color="#4d2a6e"/><stop offset=".6" stop-color="#97407c"/><stop offset=".78" stop-color="#e0707c"/><stop offset=".88" stop-color="#f7b384"/></linearGradient></defs>
    <path fill="url(#sky)" d="M0 0h${w}v${h}h-${w}z"/>
    <path fill="#fff" opacity=".45" d="${stars}"/>
    ${place(cloudSvg(), 760 + drift, 64, 124, 52, 'opacity=".55"')}${place(sunSvg(), 985, 42, 160, 160)}
    <path fill="#ffd9b0" d="M0 554h${w}v8h-${w}z"/><path fill="#17648f" d="M0 562h${w}v68h-${w}z"/>
    ${place(spriteSvg('OCTOPUS'), 60, 50, 64, 52)}${words(pixel, 'aquaman', 142, 91, 26, '#fff')}${pill}
    ${headline.map(([first, rest], i) => words(pixel, first, 60, 202 + i * 53.5, 33, rest ? '#5ff0e4' : '#fff') + (rest ? words(pixel, rest, 60 + widthOf(pixel, first, 33), 202 + i * 53.5, 33, '#fff') : '')).join('')}
    ${words(sans, 'Mac app and command line.', 60, 426, 26, '#fbeaf3')}${words(sans, 'Works with the vault you have.', 60, 464, 26, '#fbeaf3')}
    <path fill="#07152f" opacity=".4" d="M${APP_X + 10} ${APP_Y + 10}h${w}v${h}h-${w}z"/><path fill="#0a1c3a" d="M${APP_X - 1} ${APP_Y - 1}h${w}v${h}h-${w}z"/>
  </svg>`;
  const lights = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="12"><circle cx="6" cy="6" r="5.5" fill="#ff5f57"/><circle cx="24" cy="6" r="5.5" fill="#febc2e"/><circle cx="42" cy="6" r="5.5" fill="#28c840"/></svg>';
  return sharp(Buffer.from(back))
    .composite([{ input: app, left: APP_X, top: APP_Y }, { input: Buffer.from(lights), left: APP_X + 14, top: APP_Y + 15 }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}
