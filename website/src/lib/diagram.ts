import { markSvg, spriteSvg } from './draw';
import { bold, lines, pixel, place, sans, widthOf, words } from './lettering';

/**
 * How aquaman fits together, as one picture: docs/assets/how-it-fits.svg,
 * which the README and the guide of that name show. There is no second
 * diagram; `node scripts/draw-readme.mjs` writes this one again.
 */
const [WIDTH, PAD, GAP] = [1000, 30, 20];
const C = { back: '#1b1745', card: '#2a2459', line: '#4b4287', ink: '#ffffff', soft: '#cfc8ee', aqua: '#5ff0e4', sand: '#ffd9b0', pink: '#ff8fb8' };

const HANDOFFS = [
  {
    name: 'Forward',
    what: 'aquaman adds the key to each request on its way out, within the rules you set.',
    users: [['openclaw', 'OpenClaw'], ['hermes', 'Hermes'], ['', 'Projects with moved .env keys'], ['', 'Your own app']],
    holds: 'Only aquaman holds the key',
    colour: C.aqua,
  },
  {
    name: 'Resolve',
    what: 'One command gets the key while it runs. The key is taken out of its output.',
    users: [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['copilot', 'Copilot CLI'], ['grok-build', 'Grok Build'], ['antigravity', 'Antigravity']],
    holds: 'That one command holds the key',
    colour: C.sand,
  },
  {
    name: 'Hand to the host',
    what: 'A sandbox host asks for the key and adds it outside the sandbox.',
    users: [['', 'Docker Sandboxes'], ['', 'OpenShell']],
    holds: 'The host holds the key',
    colour: C.pink,
  },
];

const box = (x: number, y: number, w: number, h: number, stroke: string, width = 1.5) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${C.card}" stroke="${stroke}" stroke-width="${width}"/>`;
const text = (all: string[], x: number, y: number, size: number, fill: string, step = size * 1.4) => all.map((l, i) => words(sans, l, x, y + i * step, size, fill)).join('');
const arrow = (x: number, from: number, to: number, colour: string) =>
  `<path fill="none" stroke="${colour}" stroke-width="3" d="M${x} ${from}V${to - 9}"/><path fill="${colour}" d="M${x - 8} ${to - 11}h16l-8 11z"/>`;

export function howItFitsSvg(): string {
  const third = (WIDTH - 2 * PAD - 2 * GAP) / 3;
  const column = (i: number) => PAD + i * (third + GAP);
  const half = (WIDTH - 2 * PAD - GAP) / 2;
  const [top, daemon, ways] = [PAD, 190, 372];
  const [topHeight, daemonHeight, waysHeight] = [104, 126, 330];
  const height = ways + waysHeight + PAD;
  const vaults = ['keychain', '1password', 'bitwarden', 'keeper', 'vault', 'keepassxc', 'systemd-creds', 'encrypted-file'];
  const right = PAD + half + GAP;
  const parts = ['Asks you', 'Only what you allowed', 'Logs every use'];
  let partX = 420;

  let body = `<rect width="${WIDTH}" height="${height}" rx="18" fill="${C.back}"/>`;
  body += box(PAD, top, half, topHeight, C.line) + words(bold, 'You', PAD + 22, top + 38, 21, C.ink);
  body += text(lines(sans, 'approve, look and switch off, in the Mac app or with the aquaman command', half - 44, 16.5), PAD + 22, top + 65, 16.5, C.soft, 22);
  body += box(right, top, half, topHeight, C.line) + words(bold, 'Your vault', right + 22, top + 38, 21, C.ink);
  body += vaults.map((id, i) => place(markSvg(id), right + 22 + i * 46, top + 55, 30, 30)).join('');
  body += arrow(PAD + half / 2, top + topHeight + 6, daemon - 6, C.soft) + words(sans, 'your yes', PAD + half / 2 + 18, daemon - 23, 16, C.soft);
  body += arrow(right + half / 2, top + topHeight + 6, daemon - 6, C.sand) + words(sans, 'a key, when it is needed', right + half / 2 + 18, daemon - 23, 16, C.sand);

  body += box(PAD, daemon, WIDTH - 2 * PAD, daemonHeight, C.aqua, 2.5) + place(spriteSvg('OCTOPUS'), PAD + 26, daemon + 35, 69, 56);
  body += words(pixel, 'aquaman', PAD + 118, daemon + 66, 22, C.ink) + words(sans, 'the daemon on your machine', PAD + 118, daemon + 93, 16.5, C.soft);
  for (const part of parts) {
    const wide = widthOf(bold, part, 17) + 34;
    body += `<rect x="${partX}" y="${daemon + 43}" width="${wide}" height="40" rx="20" fill="${C.back}"/>` + words(bold, part, partX + 17, daemon + 69, 17, C.aqua);
    partX += wide + 12;
  }

  HANDOFFS.forEach((way, i) => {
    const x = column(i);
    body += arrow(x + third / 2, daemon + daemonHeight + 6, ways - 6, way.colour) + box(x, ways, third, waysHeight, C.line);
    body += words(bold, way.name, x + 22, ways + 40, 21, way.colour) + text(lines(sans, way.what, third - 40, 16), x + 22, ways + 68, 16, C.soft, 21.5);
    way.users.forEach(([mark, name], n) => {
      const y = ways + 151 + n * 27;
      body += mark ? place(markSvg(mark), x + 22, y - 15, 19, 19) : `<rect x="${x + 28}" y="${y - 9}" width="7" height="7" fill="${way.colour}"/>`;
      body += words(bold, name, x + 51, y, 16, C.ink);
    });
    body += `<path stroke="${C.line}" stroke-width="1.5" d="M${x + 1} ${ways + waysHeight - 47}h${third - 2}"/>` + words(bold, way.holds, x + 22, ways + waysHeight - 18, 16, way.colour);
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="How aquaman fits together">${body}</svg>\n`;
}
