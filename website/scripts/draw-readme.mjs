/**
 * Draws the two pictures the README shows, from the same parts as the site:
 *   docs/assets/aquaman.gif      the preview picture, moving, without a version
 *   docs/assets/how-it-fits.svg  the one diagram
 * Run from website/:  node scripts/draw-readme.mjs
 */
import { statSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { createServer } from 'vite';

const vite = await createServer({ configFile: false, logLevel: 'error', server: { middlewareMode: true, watch: null }, appType: 'custom', optimizeDeps: { noDiscovery: true } });
const { appPage, previewPicture } = await vite.ssrLoadModule('/src/lib/preview.ts');
const { howItFitsSvg } = await vite.ssrLoadModule('/src/lib/diagram.ts');

const assets = new URL('../../docs/assets/', import.meta.url);
writeFileSync(new URL('how-it-fits.svg', assets), howItFitsSvg());

/** The app goes from one page to the other and back; the cloud drifts out and returns, so the end meets the beginning. */
const pages = [await appPage('app-overview.png'), await appPage('app-activity.png')];
const blend = async (from, to, share) =>
  sharp(from).composite([{ input: await sharp(to).ensureAlpha(share).toBuffer() }]).png().toBuffer();
const HOLD = 12;
const FADES = [0.25, 0.5, 0.75];
const views = [];
for (const [from, to] of [[0, 1], [1, 0]]) {
  for (let i = 0; i < HOLD; i++) views.push({ app: pages[from], delay: 300 });
  for (const share of FADES) views.push({ app: await blend(pages[from], pages[to], share), delay: 70 });
}
const frames = await Promise.all(
  views.map(({ app }, i) => previewPicture(app, { drift: Math.round(-24 * Math.sin((2 * Math.PI * i) / views.length)), twinkle: Math.floor(i / 5) % 6 })),
);
const gif = new URL('aquaman.gif', assets);
await sharp(frames, { join: { animated: true } })
  .gif({ delay: views.map((v) => v.delay), loop: 0, colours: 200, dither: 0.6, effort: 8, interFrameMaxError: 4 })
  .toFile(gif.pathname);
await vite.close();
console.log(`aquaman.gif ${Math.round(statSync(gif).size / 1024)} KB, ${frames.length} frames`);
