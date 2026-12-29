/** config.yaml is replaced in one step, and a link to it stays a link. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeConfigText } from '../../packages/proxy/src/core/utils/config.js';

describe('writeConfigText', () => {
  let dir: string, file: string, real: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-config-')); file = path.join(dir, 'config.yaml'); real = path.join(dir, 'dotfiles.yaml'); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each([['a file that is there', true, 'absolute'], ['one that is not there yet', false, 'absolute'], ['one named from the link\'s folder', false, 'relative']])('a link to %s is kept, and the file it names is written', (_what, there, how) => {
    if (there) fs.writeFileSync(real, 'old', { mode: 0o644 });
    fs.symlinkSync(how === 'relative' ? 'dotfiles.yaml' : real, file);
    writeConfigText(file, 'new');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf-8')).toBe('new');
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).sort()).toEqual(['config.yaml', 'dotfiles.yaml']);
  });

  it('of two links in a row both stay', () => {
    const between = path.join(dir, 'between.yaml');
    fs.symlinkSync(real, between);
    fs.symlinkSync(between, file);
    writeConfigText(file, 'new');
    expect([fs.readlinkSync(file), fs.readlinkSync(between), fs.readFileSync(real, 'utf-8')]).toEqual([between, real, 'new']);
  });
});
