/**
 * Vitest globalSetup: make sure the workspace dist builds are there and are
 * what the sources say.
 *
 * Several e2e tests start a CLI as a process of its own, from dist or from
 * source. Such a process does not get vitest's module aliases, so whatever it
 * imports across packages comes from dist too. A dist from before an edit
 * would let a test pass that the edit breaks, so it is brought up to date
 * here; that takes about a second when nothing changed.
 */

import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../..');

const ENTRYPOINTS: Array<{ workspace: string; dist: string }> = [
  { workspace: 'aquaman-proxy', dist: 'packages/proxy/dist/index.js' },
  { workspace: 'aquaman-coder', dist: 'packages/coder/dist/index.js' },
  { workspace: 'aquaman-plugin', dist: 'packages/plugin/dist/index.js' },
];

const stillMissing = () => ENTRYPOINTS.filter((e) => !fs.existsSync(path.join(ROOT, e.dist)));

export default function ensureBuild(): void {
  if (stillMissing().length === 0) {
    execSync('npx tsc -b packages/proxy packages/plugin packages/coder', { cwd: ROOT, stdio: 'inherit' });
    makeExecutable();
    return;
  }
  // --force because `tsc -b` is a no-op when a stale tsconfig.tsbuildinfo says
  // the project is current but dist was removed (happens locally, never on a
  // fresh clone). The plugin's build script then copies its resolver into
  // dist, which fails if tsc emitted nothing, so force first and run the
  // package scripts after.
  execSync('npx tsc -b packages/proxy packages/plugin packages/coder --force', { cwd: ROOT, stdio: 'inherit' });
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const left = stillMissing();
  if (left.length > 0) {
    throw new Error(`build did not produce: ${left.map((e) => e.dist).join(', ')}`);
  }
  makeExecutable();
}

// npm sets the exec bit on bin entrypoints at install time; tsc doesn't when
// it rewrites them. Tests that resolve the aquaman bin (ProxyManager) check
// X_OK and would silently skip otherwise.
function makeExecutable(): void {
  for (const bin of ['packages/proxy/dist/cli/index.js', 'packages/coder/dist/cli/index.js']) {
    const file = path.join(ROOT, bin);
    if (fs.existsSync(file)) fs.chmodSync(file, 0o755);
  }
}
