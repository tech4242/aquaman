# aquaman website

The site renders the repository's own Markdown (`../docs`, `../SECURITY.md`); nothing is copied. The home page is `src/pages/index.astro`: short and visual, for a person. Its Markdown version, `/index.md`, is the long form for agents and is built from `src/home.md`, the host list in `src/lib/hosts.ts`, and `src/home-more.md`; keep the facts in the two in step.

```bash
cd website
npm install
npm run dev        # http://localhost:4399, live reload; no sitemap in this mode
npm run build && npx astro preview   # the built site, as it will be served
SITE_URL=https://example.org npm run build
```

It is not an npm workspace of the repository and has its own lockfile, so it never changes what the published packages depend on.

Every page is also served as Markdown at the same path with `.md`, and `/llms.txt`, `/llms-full.txt` and `/AGENTS.md` are generated from the same pages. `SITE_URL` is the public origin; canonical URLs, the sitemap and `llms.txt` are built from it.

## Versions

The working tree is the current docs, at `/docs/`. For each release tag older than the version in `packages/proxy/package.json` (from 0.18.1 on), the build copies that tag's `docs/` and `SECURITY.md` out of git into `versioned/` (ignored) and serves them at `/docs/<version>/`, with a version menu in the sidebar. Those pages name the current page as canonical and stay out of the sitemap and `llms.txt`. The build needs the repository's tags, so CI checks out full history.

## Pixel art

The home page's sprites are text grids in `src/lib/sprites.ts`. Each is built into its own file under `/sprites/` (`src/pages/sprites/[file].svg.ts`) and placed with `src/components/Sprite.astro` as an image, so the page's HTML stays small and readable as text. The marks of the agents and vaults are grids in `src/lib/marks.ts`, the same ones the Mac app shows. The sprites are drawn from shapes by `scripts/draw-sprites.py`; change the drawing there and run `python3 scripts/draw-sprites.py` from `website/`. The same run writes the icons in `public/`: `favicon.svg`, `favicon.ico` and `apple-touch-icon.png`.

The GitHub star count in the header is read from the GitHub API once per build (`src/lib/stars.ts`) and left out if the API cannot be reached.

## Share image

`/og.png`, the picture shown when a link to the site is shared, is drawn at every build by `src/pages/og.png.ts` (the picture itself is `src/lib/preview.ts`): the sky and the sprites as SVG, the text as outlines of the installed fonts, and the app's picture from `src/assets/`. The version in it, and in the header, is the one in `packages/proxy/package.json`, so a release changes both without a step of its own.

`src/assets/app-overview.png` and `app-activity.png` are pictures of the Mac app with made-up data.

## The README's pictures

`node scripts/draw-readme.mjs` writes the two pictures GitHub shows into `../docs/assets/`: `aquaman.gif`, the share image moving and without a version, and `how-it-fits.svg`, the one diagram (`src/lib/diagram.ts`), which the guide of that name shows as well. Run it after a change to either drawing or to the app's pictures.

## Deploying

The site is hosted on Vercel, which builds and deploys it from this repository: `main` goes to production and every pull request gets a preview. `.github/workflows/website.yml` only checks that the site builds.

Project settings in Vercel:

- Root Directory `website`, Astro preset, production branch `main`.
- Environment variable `VERCEL_DEEP_CLONE` = `true`. Page dates and the version menu are read from git history, and Vercel fetches only the latest commits without it.
- `SITE_URL` is optional: without it the build uses the project's production domain.

Docs on `main` can be ahead of the last release; the version menu marks them as unreleased until the tag exists.

`vercel.json` also sets the character set on the Markdown and text files and a `Link` header on the home page pointing at its Markdown version.
