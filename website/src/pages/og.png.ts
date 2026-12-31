import type { APIRoute } from 'astro';
import { appPage, previewPicture } from '../lib/preview';
import { packageVersion } from '../lib/site';

/** The picture shown when a link to the site is shared. Drawn at every build, so the version in it is the one the packages are at. */
export const GET: APIRoute = async () => {
  const png = await previewPicture(await appPage('app-overview.png'), { version: `v${packageVersion()}` });
  return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
};
