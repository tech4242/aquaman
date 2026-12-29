#!/usr/bin/env node
/**
 * Writes npm-shrinkwrap.json into a folder that holds aquaman-coder's
 * package.json: every package it brings, each with its checksum. The Homebrew
 * formula names the checksum of aquaman-coder alone and installs the rest from
 * this file with `npm ci`, which refuses a package that is not the one named.
 *
 * Run at release, once aquaman-proxy of the same version is on the registry:
 *   node scripts/lock-coder.mjs [folder]      (default: packages/coder)
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const folder = path.resolve(process.argv[2] ?? 'packages/coder');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-lock-'));
try {
  // Outside the workspace, or npm would link this repository's own aquaman-proxy.
  fs.copyFileSync(path.join(folder, 'package.json'), path.join(work, 'package.json'));
  // A version published a moment ago takes a while to be seen everywhere.
  for (let tries = 1; ; tries++) {
    const r = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-online'], { cwd: work, stdio: 'inherit' });
    if (r.status === 0) break;
    if (tries === 10) process.exit(1);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
  }
  const lock = JSON.parse(fs.readFileSync(path.join(work, 'package-lock.json'), 'utf-8'));
  const loose = Object.entries(lock.packages).filter(([where, p]) => where !== '' && !p.integrity).map(([where]) => where);
  if (loose.length) { console.error(`no checksum for: ${loose.join(', ')}`); process.exit(1); }
  fs.writeFileSync(path.join(folder, 'npm-shrinkwrap.json'), JSON.stringify(lock, null, 2) + '\n');
  console.log(`${Object.keys(lock.packages).length - 1} packages locked for ${lock.name} ${lock.version}`);
} finally { fs.rmSync(work, { recursive: true, force: true }); }
