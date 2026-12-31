import type { APIRoute, GetStaticPaths } from 'astro';
import { SPRITE_NAMES, spriteFile, spriteSvg, markSvg, sunSvg, cloudSvg } from '../../lib/draw';
import { MARKS } from '../../lib/marks';

// Every drawing as a standalone SVG: the sprites, each also "lit" for dark water, the marks, and the sky.
const FILES: Record<string, () => string> = { 'low-sun': sunSvg, 'evening-cloud': cloudSvg };
for (const name of SPRITE_NAMES) {
  FILES[spriteFile(name)] = () => spriteSvg(name);
  FILES[`${spriteFile(name)}-lit`] = () => spriteSvg(name, true);
}
for (const id of Object.keys(MARKS)) FILES[`mark-${id}`] = () => markSvg(id);

export const getStaticPaths: GetStaticPaths = () => Object.keys(FILES).map((file) => ({ params: { file } }));

export const GET: APIRoute = ({ params }) =>
  new Response(FILES[params.file!](), { headers: { 'Content-Type': 'image/svg+xml' } });
