/**
 * register() side effects across host versions and registration modes
 * (v0.15.0). Drives the real plugin entry with a fake OpenClaw API.
 *
 * OpenClaw calls register() with registrationMode "discovery" /
 * "tool-discovery" for `plugins inspect|doctor|install`. Those calls must only
 * collect registrations. A full load says whether model traffic is routed, and
 * no load writes a file or sets a variable: an auth-profiles.json locks
 * anthropic/openai out on 2026.8.1+ (AUTH_PROFILE_MIGRATION_REQUIRED).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const binary = vi.hoisted(() => ({ path: '/usr/local/bin/aquaman' as string | null }));

vi.mock('../../../packages/plugin/src/proxy-manager.js', () => ({
  createProxyManager: vi.fn(),
  findAquamanProxyBinary: () => binary.path,
  execAquamanProxyCli: vi.fn(),
  execAquamanProxyInteractive: vi.fn(),
}));

import plugin from '../../../packages/plugin/index.ts';

const pluginPkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../packages/plugin/package.json'), 'utf-8'),
);

function fakeApi(opts: { registrationMode?: string; version?: string; config?: unknown }) {
  const calls = { services: [] as string[], commands: [] as string[], tools: [] as string[][], cli: 0, warns: [] as string[] };
  const api: any = {
    logger: { info: () => {}, warn: (m: string) => calls.warns.push(m), error: () => {} },
    pluginConfig: opts.config ?? { services: ['anthropic', 'openai'] },
    registrationMode: opts.registrationMode,
    runtime: opts.version ? { version: opts.version } : undefined,
    registerService: (d: { id: string }) => calls.services.push(d.id),
    registerCommand: (d: { name: string }) => calls.commands.push(d.name),
    registerCli: () => { calls.cli++; },
    registerTool: (_f: unknown, o: { names: string[] }) => calls.tools.push(o.names),
  };
  return { api, calls };
}

describe('aquaman-plugin register()', () => {
  let stateDir: string;
  const envKeys = ['OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL'];
  const saved: Record<string, string | undefined> = {};
  const profilesPath = () => path.join(stateDir, 'agents', 'main', 'agent', 'auth-profiles.json');

  beforeEach(() => {
    for (const k of envKeys) saved[k] = process.env[k];
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-plugin-register-'));
    process.env['OPENCLAW_STATE_DIR'] = stateDir;
    delete process.env['OPENCLAW_CONFIG_PATH'];
    delete process.env['ANTHROPIC_BASE_URL'];
    delete process.env['OPENAI_BASE_URL'];
    binary.path = '/usr/local/bin/aquaman';
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('reports the package.json version (not "unknown")', () => {
    expect(plugin.version).toBe(pluginPkg.version);
  });

  for (const mode of ['discovery', 'tool-discovery']) {
    it(`registrationMode "${mode}": registers everything, writes nothing`, () => {
      const { api, calls } = fakeApi({ registrationMode: mode, version: '2026.5.12' });
      plugin.register!(api);
      expect(calls.tools).toEqual([['aquaman_status']]);
      expect(calls.commands).toContain('aquaman-status');
      expect(calls.services).toEqual(['aquaman-proxy']);
      expect(fs.existsSync(profilesPath())).toBe(false);
      expect(process.env['ANTHROPIC_BASE_URL']).toBeUndefined();
    });
  }

  for (const mode of ['full', undefined]) {
    it(`registrationMode ${mode}: writes no file, sets no variable, and names setup when nothing is routed`, () => {
      const { api, calls } = fakeApi({ registrationMode: mode, version: '2026.9.1' });
      plugin.register!(api);
      expect(fs.readdirSync(stateDir)).toEqual([]);
      expect(process.env['ANTHROPIC_BASE_URL']).toBeUndefined();
      expect(calls.warns).toEqual(['Model traffic for anthropic, openai is not routed through the proxy. Run: aquaman openclaw setup']);
    });
  }

  it('reads the config file OPENCLAW_CONFIG_PATH names, and stays quiet when both providers are routed', () => {
    const file = path.join(stateDir, 'elsewhere.json');
    process.env['OPENCLAW_CONFIG_PATH'] = file;
    fs.writeFileSync(file, JSON.stringify({ models: { providers: {
      anthropic: { baseUrl: 'http://127.0.0.1:8585/anthropic' }, openai: { baseUrl: 'http://127.0.0.1:8585/openai/v1' },
    } } }));
    const { api, calls } = fakeApi({ registrationMode: 'full', version: '2026.9.1' });
    plugin.register!(api);
    expect(calls.warns).toEqual([]);
  });
});
