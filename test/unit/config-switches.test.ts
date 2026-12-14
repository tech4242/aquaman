/**
 * A switch in config.yaml that is written as anything but true or false.
 *
 * YAML 1.2 reads `off`, `no` and "false" as text, and the loader turns a
 * thing off only for `false` itself, so such a file would leave on what the
 * person meant to switch off. The serving commands refuse it instead.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { configFileProblem } from '../../packages/proxy/src/core/utils/config.js';

describe('a switch that is neither true nor false', () => {
  let dir: string;
  let before: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-switch-'));
    before = process.env['AQUAMAN_CONFIG_DIR'];
    process.env['AQUAMAN_CONFIG_DIR'] = dir;
  });

  afterEach(() => {
    if (before === undefined) delete process.env['AQUAMAN_CONFIG_DIR'];
    else process.env['AQUAMAN_CONFIG_DIR'] = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const problem = (yaml: string) => {
    fs.writeFileSync(path.join(dir, 'config.yaml'), yaml);
    return configFileProblem();
  };

  it.each([
    ['broker', 'broker:\n  enabled: no\n'],
    ['broker', 'broker:\n  enabled: off\n'],
    ['broker', 'broker:\n  enabled: "false"\n'],
    ['loopback', 'loopback:\n  enabled: no\n  token: aqm_lb_x\n'],
    ['audit', 'audit:\n  enabled: 0\n'],
    ['openshell.driver', 'openshell:\n  driver:\n    enabled: off\n'],
  ])('%s.enabled written as in %j is refused, not read as on', (name, yaml) => {
    expect(problem(yaml)).toContain(`"${name}.enabled" is neither true nor false`);
  });

  it.each([
    ['text', '"true"'],
    ['a word', 'yes please'],
    ['a number', '1'],
    ['a list', '[true]'],
  ])('a methodInBody that is %s is refused: it would read as off, and no body would be checked', (_name, value) => {
    expect(problem(`policy:\n  github:\n    defaultAction: allow\n    methodInBody: ${value}\n`)).toContain('has a methodInBody that is neither true nor false');
  });

  it.each(['true', 'false'])('methodInBody: %s is accepted', (value) => {
    expect(problem(`policy:\n  github:\n    defaultAction: allow\n    methodInBody: ${value}\n`)).toBeNull();
  });

  it.each([
    ['zero', '0'],
    ['a negative number', '-1'],
    ['a fraction', '1.5'],
    ['text', '"64"'],
    ['a word', 'unlimited'],
    ['a list', '[64]'],
  ])('a loopback.maxRequestsInFlight that is %s is refused: it would be no limit, or one nothing passes', (_name, value) => {
    expect(problem(`loopback:\n  enabled: false\n  maxRequestsInFlight: ${value}\n`)).toContain('"loopback.maxRequestsInFlight" is not a whole number of 1 or more');
  });

  it.each(['1', '64', '500'])('loopback.maxRequestsInFlight: %s is accepted', (value) => {
    expect(problem(`loopback:\n  enabled: false\n  maxRequestsInFlight: ${value}\n`)).toBeNull();
  });

  it.each([
    ['zero', '0'],
    ['a negative number', '-5'],
    ['a fraction', '1.5'],
    ['text', '"600"'],
    ['more than a day', '86401'],
  ])('a credentials.upstreamIdleTimeoutSeconds that is %s is refused: it would be read as unset or as no timeout', (_name, value) => {
    expect(problem(`credentials:\n  upstreamIdleTimeoutSeconds: ${value}\n`)).toContain('"credentials.upstreamIdleTimeoutSeconds" is not a whole number of seconds from 1 to 86400');
  });

  it.each(['1', '30', '900', '86400'])('credentials.upstreamIdleTimeoutSeconds: %s is accepted', (value) => {
    expect(problem(`credentials:\n  upstreamIdleTimeoutSeconds: ${value}\n`)).toBeNull();
  });

  it('a driver section that is not a map is refused', () => {
    expect(problem('openshell:\n  driver: on\n')).toContain('"openshell.driver" is not a map of settings');
  });

  it.each([
    'broker:\n  enabled: false\n',
    'broker:\n  enabled: true\nloopback:\n  enabled: false\n',
    'audit:\n  enabled: true\nopenshell:\n  driver:\n    enabled: false\n',
    'broker:\n  allowedRefs: []\n',
  ])('a switch that is true, false or absent is accepted: %j', (yaml) => {
    expect(problem(yaml)).toBeNull();
  });
});
