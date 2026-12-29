#!/usr/bin/env node
/**
 * Writes npm-shrinkwrap.json into a folder that holds aquaman-coder's
 * package.json: every package it brings, each with its checksum. The Homebrew
 * formula names the checksum of aquaman-coder alone and installs the rest from
 * this file with `npm ci`, which refuses a package that is not the one named.
 *
 * The versions are the ones of this repository's package-lock.json, which the
 * tests ran with; anything else the registry offers stops the release.
 *
 * Run at release, once aquaman-proxy of the same version is on the registry:
 *   node scripts/lock-coder.mjs [folder]      (default: packages/coder)
 *   node scripts/lock-coder.mjs --check       says whether the file is there and of this version
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const check = process.argv.includes('--check');
const folder = path.resolve(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? path.join(root, 'packages/coder'));
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const stop = (why) => { console.error(why); process.exit(1); };
const manifest = json(path.join(folder, 'package.json'));
const target = path.join(folder, 'npm-shrinkwrap.json');

if (check) {
  const lock = fs.existsSync(target) ? json(target) : null;
  if (lock?.version !== manifest.version || lock.packages['node_modules/aquaman-proxy']?.version !== manifest.version) stop(`npm-shrinkwrap.json is missing or not of ${manifest.version}. Run: node scripts/lock-coder.mjs`);
  process.exit(0);
}

/** name@version → checksum, of everything the tests ran with. */
const tested = json(path.join(root, 'package-lock.json')).packages;
const nameOf = (where) => where.slice(where.lastIndexOf('node_modules/') + 'node_modules/'.length);
const known = new Map(Object.entries(tested).filter(([w, p]) => w.includes('node_modules/') && p.integrity).map(([w, p]) => [`${nameOf(w)}@${p.version}`, p.integrity]));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-lock-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
// Outside the workspace, or npm would link this repository's own aquaman-proxy.
fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify(manifest, null, 2));
// npm keeps a version it finds in the lockfile, and takes out what is not needed.
const { devDependencies: _dev, ...top } = manifest;
const seed = { '': top };
for (const [where, p] of Object.entries(tested)) {
  if (p.link || !p.integrity) continue;
  if (where.startsWith('node_modules/')) seed[where] = p;
  else if (where.startsWith('packages/proxy/node_modules/')) seed[where.replace('packages/proxy/', 'node_modules/aquaman-proxy/')] = p;
}
for (const [where, p] of Object.entries(tested)) if (where.startsWith('packages/coder/node_modules/') && p.integrity) seed[where.replace('packages/coder/', '')] = p;
fs.writeFileSync(path.join(work, 'package-lock.json'), JSON.stringify({ name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true, packages: seed }));

// A version published a moment ago takes a while to be seen everywhere.
for (let tries = 1; ; tries++) {
  const r = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-online'], { cwd: work, stdio: 'inherit' });
  if (r.status === 0) break;
  if (tries === 40) process.exit(1);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
}
const lock = json(path.join(work, 'package-lock.json'));
const loose = [], untested = [];
for (const [where, p] of Object.entries(lock.packages)) {
  if (where === '') continue;
  if (!p.integrity) loose.push(where);
  else if (where !== 'node_modules/aquaman-proxy' && known.get(`${nameOf(where)}@${p.version}`) !== p.integrity) untested.push(`${where} ${p.version}`);
}
if (loose.length) stop(`no checksum for: ${loose.join(', ')}`);
if (untested.length) stop(`not what the tests ran with: ${untested.join(', ')}`);
fs.writeFileSync(target, JSON.stringify(lock, null, 2) + '\n');
console.log(`${Object.keys(lock.packages).length - 1} packages locked for ${lock.name} ${lock.version}`);
