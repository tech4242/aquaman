/**
 * A serving process reads config.yaml once: the text that is checked is the
 * text the settings are built from. Read twice, a file replaced between the
 * check and the second read would put unchecked settings in force.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const reads = vi.hoisted(() => ({ onRead: null as null | ((file: string) => void) }));

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return {
    ...real,
    readFileSync: ((file: any, ...rest: any[]) => {
      const text = (real.readFileSync as any)(file, ...rest);
      reads.onRead?.(String(file));
      return text;
    }) as typeof real.readFileSync,
  };
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readServingConfig, configFileProblem } from '../../packages/proxy/src/core/utils/config.js';

describe('the config a serving process starts on', () => {
  let dir: string;
  let file: string;
  const saved = process.env['AQUAMAN_CONFIG_DIR'];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-config-once-'));
    file = path.join(dir, 'config.yaml');
    process.env['AQUAMAN_CONFIG_DIR'] = dir;
  });

  afterEach(() => {
    reads.onRead = null;
    if (saved === undefined) delete process.env['AQUAMAN_CONFIG_DIR'];
    else process.env['AQUAMAN_CONFIG_DIR'] = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const GOOD = 'policy:\n  github:\n    defaultAction: deny\n    rules: []\n';

  it('is read once', () => {
    fs.writeFileSync(file, GOOD);
    let count = 0;
    reads.onRead = (f) => { if (f === file) count += 1; };
    const read = readServingConfig();
    expect(count).toBe(1);
    expect('config' in read && (read.config as any).policy.github.defaultAction).toBe('deny');
  });

  it('serves the text it checked when the file is replaced right after the read', () => {
    fs.writeFileSync(file, GOOD);
    // What a second read would have found: a file with no policy at all.
    reads.onRead = (f) => { if (f === file) fs.writeFileSync(file, 'credentials:\n  backend: keychain\n'); };
    const read = readServingConfig();
    expect('config' in read && (read.config as any).policy?.github?.defaultAction).toBe('deny');
  });

  it('refuses the text it read when a usable file replaces it right after the read', () => {
    fs.writeFileSync(file, 'policy: allow-everything\n');
    reads.onRead = (f) => { if (f === file) fs.writeFileSync(file, GOOD); };
    const read = readServingConfig();
    expect(read).toEqual({ problem: expect.stringContaining('"policy" is not a map of settings') });
  });

  it('answers with the defaults when there is no file, and names the problem of one it cannot use', () => {
    expect('config' in readServingConfig()).toBe(true);
    expect(configFileProblem()).toBeNull();
    fs.writeFileSync(file, 'audit:\n  enabled: "false"\n');
    expect(configFileProblem()).toContain('"audit.enabled" is neither true nor false');
    expect(readServingConfig()).toEqual({ problem: expect.stringContaining('audit.enabled') });
  });
});
