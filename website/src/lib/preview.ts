import path from 'node:path';
import sharp from 'sharp';
import { markSvg, spriteSvg, sunSvg, cloudSvg } from './draw';
import { bold, pixel, place, sans, widthOf, words } from './lettering';
import { FACTS } from './marks';

/**
 * aquaman in one picture: what it is, and the Mac app in front of the evening.
 * `previewPicture` (1200 by 630) is shared with links to the site (og.png).
 * `heroPicture` is the top of the home page, and moves in the README
 * (scripts/draw-readme.mjs).
 */
export const [WIDTH, HEIGHT] = [1200, 630];
const [APP_X, APP_Y] = [716, 150];

/** One page of the app as it is seen in the picture, cut off at the right and at the bottom. */
export const appPage = (file: string) =>
  sharp(path.resolve(process.cwd(), 'src/assets', file)).resize({ width: 900 }).extract({ left: 0, top: 0, width: WIDTH - APP_X, height: HEIGHT - APP_Y }).toBuffer();

/** The evening sky, down to the horizon. */
const sky = (horizon: number) => `<linearGradient id="sky" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="0" y2="${Math.round(horizon / 0.89)}"><stop stop-color="#251c54"/><stop offset=".34" stop-color="#4d2a6e"/><stop offset=".6" stop-color="#97407c"/><stop offset=".78" stop-color="#e0707c"/><stop offset=".88" stop-color="#f7b384"/></linearGradient>`;
const LIGHTS = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="12"><circle cx="6" cy="6" r="5.5" fill="#ff5f57"/><circle cx="24" cy="6" r="5.5" fill="#febc2e"/><circle cx="42" cy="6" r="5.5" fill="#28c840"/></svg>');

export async function previewPicture(app: Buffer, { version }: { version?: string } = {}): Promise<Buffer> {
  const [w, h] = [WIDTH, HEIGHT];
  const headline = [['The open source,'], ['local', ' credential'], ['broker for your'], ['AI agents']];
  const stars = [[470, 40], [640, 96], [30, 200], [850, 60]].map(([x, y]) => `M${x} ${y}h4v4h-4z`).join('');
  const pillX = 78 + 64 + widthOf(pixel, 'aquaman', 26) + 20;
  const pill = version
    ? `<rect x="${pillX}" y="57" width="${widthOf(bold, version, 24) + 36}" height="39" rx="19.5" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="2"/>${words(bold, version, pillX + 18, 85, 24, '#5ff0e4')}`
    : '';
  const back = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs>${sky(562)}</defs>
    <path fill="url(#sky)" d="M0 0h${w}v${h}h-${w}z"/>
    <path fill="#fff" opacity=".45" d="${stars}"/>
    ${place(cloudSvg(), 760, 64, 124, 52, 'opacity=".55"')}${place(sunSvg(), 985, 42, 160, 160)}
    <path fill="#ffd9b0" d="M0 554h${w}v8h-${w}z"/><path fill="#17648f" d="M0 562h${w}v68h-${w}z"/>
    ${place(spriteSvg('OCTOPUS'), 60, 50, 64, 52)}${words(pixel, 'aquaman', 142, 91, 26, '#fff')}${pill}
    ${headline.map(([first, rest], i) => words(pixel, first, 60, 202 + i * 53.5, 33, rest ? '#5ff0e4' : '#fff') + (rest ? words(pixel, rest, 60 + widthOf(pixel, first, 33), 202 + i * 53.5, 33, '#fff') : '')).join('')}
    ${words(sans, 'Mac app and command line.', 60, 426, 26, '#fbeaf3')}${words(sans, 'Works with the vault you have.', 60, 464, 26, '#fbeaf3')}
    <path fill="#07152f" opacity=".4" d="M${APP_X + 10} ${APP_Y + 10}h${w}v${h}h-${w}z"/><path fill="#0a1c3a" d="M${APP_X - 1} ${APP_Y - 1}h${w}v${h}h-${w}z"/>
  </svg>`;
  return sharp(Buffer.from(back))
    .composite([{ input: app, left: APP_X, top: APP_Y }, { input: LIGHTS, left: APP_X + 14, top: APP_Y + 15 }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

const HERO = { width: 1200, height: 620, appX: 100, appY: 300, horizon: 440 };

/** One page of the app as it is seen in the hero, cut off at the bottom. */
export const heroAppPage = (file: string) =>
  sharp(path.resolve(process.cwd(), 'src/assets', file)).resize({ width: HERO.width - 2 * HERO.appX }).extract({ left: 0, top: 0, width: HERO.width - 2 * HERO.appX, height: HERO.height - HERO.appY }).toBuffer();

/** `drift` moves the clouds, in pixels; `twinkle` says which of the stars is out. */
export async function heroPicture(app: Buffer, { drift = 0, twinkle = -1 } = {}): Promise<Buffer> {
  const { width: w, height: h, appX, appY, horizon } = HERO;
    const stars = [[64, 78], [236, 40], [330, 92], [905, 52], [1150, 212], [150, 262]].map(([x, y], i) => (i === twinkle ? '' : `M${x} ${y}h4v4h-4z`)).join('');

  const [SIZE, before, second] = [27, 'The open source, ', 'broker for your AI agents'];
  const left = (w - widthOf(pixel, `${before}local credential`, SIZE)) / 2;
  const at = (text: string) => left + widthOf(pixel, text, SIZE);

  const [pad, icon, gap] = [20, 18, 10];
  const cells = FACTS.map(([mark, text]) => ({ mark, text, width: 2 * pad + icon + gap + widthOf(bold, text, 18) }));
  const all = cells.reduce((sum, c) => sum + c.width, 0);
  let x = (w - all) / 2;
  const facts = [`<rect x="${x}" y="222" width="${all}" height="44" rx="22" fill="#1b1240" fill-opacity=".4" stroke="#fff" stroke-opacity=".27" stroke-width="1.5"/>`];
  cells.forEach((c, i) => {
    if (i) facts.push(`<path stroke="#fff" stroke-opacity=".27" stroke-width="1.5" d="M${x} 222v44"/>`);
    facts.push(place(markSvg(`fact-${c.mark}`), x + pad, 235, icon, icon), words(bold, c.text, x + pad + icon + gap, 250, 18, '#fff'));
    x += c.width;
  });

  const logo = (w - 60 - 14 - widthOf(pixel, 'aquaman', 24)) / 2;
  const back = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs>${sky(horizon)}</defs>
    <path fill="url(#sky)" d="M0 0h${w}v${h}h-${w}z"/>
    <path fill="#fff" opacity=".45" d="${stars}"/>
    ${place(cloudSvg(), 40 + drift, 168, 124, 52, 'opacity=".55"')}${place(sunSvg(), 1068, 40, 112, 112)}
    <path fill="#ffd9b0" d="M0 ${horizon - 8}h${w}v8h-${w}z"/><path fill="#17648f" d="M0 ${horizon}h${w}v${h - horizon}h-${w}z"/>
    ${place(spriteSvg('OCTOPUS'), logo, 30, 60, 49)}${words(pixel, 'aquaman', logo + 74, 69, 24, '#fff')}
    ${words(pixel, before, left, 146, SIZE, '#fff')}${words(pixel, 'local', at(before), 146, SIZE, '#5ff0e4')}${words(pixel, ' credential', at(`${before}local`), 146, SIZE, '#fff')}
    ${words(pixel, second, (w - widthOf(pixel, second, SIZE)) / 2, 190, SIZE, '#fff')}
    ${facts.join('')}
    <path fill="#07152f" opacity=".4" d="M${appX + 9} ${appY + 9}h${w - 2 * appX}v${h}h-${w - 2 * appX}z"/><path fill="#0a1c3a" d="M${appX - 1} ${appY - 1}h${w - 2 * appX + 2}v${h}h-${w - 2 * appX + 2}z"/>
  </svg>`;
  return sharp(Buffer.from(back))
    .composite([{ input: app, left: appX, top: appY }, { input: LIGHTS, left: appX + 14, top: appY + 15 }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}
