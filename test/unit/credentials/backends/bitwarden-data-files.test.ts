/**
 * Where the Bitwarden store looks for the CLI's data file: the rule is the
 * one in `bw`'s own start-up code, and every place it might apply is watched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bwDataFiles } from '../../../../packages/proxy/src/core/credentials/backends/bitwarden.js';

describe('bwDataFiles', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-bwdata-')));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const file = (dir: string) => path.join(dir, 'data.json');

  it('BITWARDENCLI_APPDATA_DIR is used in place of the platform directory', () => {
    expect(bwDataFiles(null, { HOME: '/home/u', BITWARDENCLI_APPDATA_DIR: path.join(tmp, 'data') })).toEqual([file(path.join(tmp, 'data'))]);
  });

  it('without it, the platform directory under HOME', () => {
    const files = bwDataFiles(null, { HOME: '/home/u' });
    expect(files).toEqual([file(process.platform === 'darwin' ? '/home/u/Library/Application Support/Bitwarden CLI' : '/home/u/.config/Bitwarden CLI')]);
  });

  it.runIf(process.platform !== 'darwin')('XDG_CONFIG_HOME on Linux', () => {
    expect(bwDataFiles(null, { HOME: '/home/u', XDG_CONFIG_HOME: '/home/u/.cfg' })).toEqual([file('/home/u/.cfg/Bitwarden CLI')]);
  });

  it('a bw that is a program: the bw-data directory beside the real file is watched too, through a link', () => {
    const real = path.join(tmp, 'opt', 'bw');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 1, 2, 3]));
    const link = path.join(tmp, 'bin-bw');
    fs.symlinkSync(real, link);
    expect(bwDataFiles(link, { HOME: '/home/u', BITWARDENCLI_APPDATA_DIR: '/d' })).toEqual([file(path.join(tmp, 'opt', 'bw-data')), file('/d')]);
  });

  const scripts: Array<[string, (node: string) => string, boolean]> = [
    ['#!/usr/bin/env node', () => '#!/usr/bin/env node\n', true],
    ['#!/usr/bin/env -S node --no-warnings', () => '#!/usr/bin/env -S node --no-warnings\n', true],
    ['an absolute interpreter', (node) => `#!${node}\n`, false],
  ];
  it.each(scripts)('a bw that is a script (%s): the bw-data directory beside its interpreter is watched too', (_name, head, viaPath) => {
    const nodeDir = path.join(tmp, 'node', 'bin');
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'node'), '');
    const bw = path.join(tmp, 'bw.js');
    fs.writeFileSync(bw, `${head(path.join(nodeDir, 'node'))}console.log(1)\n`);
    const files = bwDataFiles(bw, { HOME: '/home/u', BITWARDENCLI_APPDATA_DIR: '/d', PATH: viaPath ? `/nonexistent:${nodeDir}` : '/nonexistent' });
    expect(files).toEqual([file(path.join(tmp, 'bw-data')), file(path.join(nodeDir, 'bw-data')), file('/d')]);
  });

  it('a bw path that is not there adds nothing', () => {
    expect(bwDataFiles(path.join(tmp, 'gone'), { HOME: '/home/u', BITWARDENCLI_APPDATA_DIR: '/d' })).toEqual([file('/d')]);
  });
});
