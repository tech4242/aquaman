/**
 * What a vault's command-line tool is started with: none of aquaman's own
 * secrets, and none of another vault's.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vaultCliEnv, helperEnv, withoutOwnSecrets, findOnPath, type VaultCli } from '../../packages/proxy/src/core/credentials/vault-cli.js';

const BASE = {
  PATH: '/usr/bin',
  HOME: '/home/u',
  HTTPS_PROXY: 'http://proxy.internal:3128',
  NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
  BITWARDENCLI_APPDATA_DIR: '/home/u/.bw',
  AQUAMAN_ENCRYPTION_PASSWORD: 'file-password',
  AQUAMAN_KEEPASS_PASSWORD: 'kdbx-password',
  AQUAMAN_LOOPBACK_TOKEN: 'aqm_lb_x',
  AQUAMAN_CONFIG_DIR: '/home/u/.aquaman',
  VAULT_TOKEN: 'hvs.x',
  BW_SESSION: 'bw-session',
  BW_PASSWORD: 'bw-master',
  OP_SERVICE_ACCOUNT_TOKEN: 'ops_x',
  OP_CONNECT_TOKEN: 'op-connect',
  OP_SESSION_my: 'op-session',
  OP_CONNECT_HOST: 'http://connect.internal',
  KEEPER_PASSWORD: 'keeper-master',
};

const OWN: Record<VaultCli, string[]> = {
  bw: ['BW_SESSION', 'BW_PASSWORD'],
  op: ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_TOKEN', 'OP_SESSION_my'],
  keeper: ['KEEPER_PASSWORD'],
};
const SECRETS = ['VAULT_TOKEN', ...OWN.bw, ...OWN.op, ...OWN.keeper];

const OWN_SETTINGS: Record<VaultCli, Record<string, string>> = {
  bw: { BITWARDENCLI_APPDATA_DIR: '/home/u/.bw' },
  op: { OP_CONNECT_HOST: BASE.OP_CONNECT_HOST },
  keeper: {},
};

describe.each(['bw', 'op', 'keeper'] as const)('the environment %s is started with', (tool) => {
  const env = vaultCliEnv(tool, BASE);

  it('holds nothing named AQUAMAN_', () => {
    expect(Object.keys(env).filter((n) => n.startsWith('AQUAMAN_'))).toEqual([]);
  });

  it('holds its own vault\'s secrets and no other vault\'s', () => {
    expect(SECRETS.filter((n) => n in env).sort()).toEqual([...OWN[tool]].sort());
  });

  it('keeps what the tool reads for itself, and nothing another vault\'s tool reads', () => {
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/u', HTTPS_PROXY: BASE.HTTPS_PROXY, NODE_EXTRA_CA_CERTS: '/etc/ca.pem', ...OWN_SETTINGS[tool] });
    expect(Object.keys(env).sort()).toEqual(['HOME', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'PATH', ...OWN[tool], ...Object.keys(OWN_SETTINGS[tool])].sort());
  });

  it('is a list of what is given: a secret under a name nobody thought of is not passed on', () => {
    for (const name of ['MY_COMPANY_API_KEY', 'STRIPE', 'DATABASE_URL', 'GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'ANTHROPIC_API_KEY', 'npm_config__authToken']) {
      expect(vaultCliEnv(tool, { [name]: 'x' })).toEqual({});
    }
  });

  it.each([
    'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
    'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PERL5OPT', 'RUBYOPT', 'BASH_ENV', 'ENV', 'BASH_FUNC_which%%', 'GCONV_PATH', 'OPENSSL_CONF',
  ])('does not pass on %s, which makes a program load code', (name) => {
    expect(vaultCliEnv(tool, { [name]: '/tmp/x' })).toEqual({});
  });

  it('keeps the locale, the session bus and the display a tool may need to ask its desktop app', () => {
    const more = { LC_ALL: 'de_DE.UTF-8', XDG_RUNTIME_DIR: '/run/user/501', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/501/bus', DISPLAY: ':0', https_proxy: 'http://p:1' };
    expect(vaultCliEnv(tool, more)).toEqual(more);
  });
});

describe('the environment of a program that is not a vault tool', () => {
  const WITH_KEYS = {
    ...BASE, ANTHROPIC_API_KEY: 'sk-ant-x', OPENAI_API_KEY: 'sk-x', AQUAMAN_VAULT_TOKEN: 'hvs.y', OPENCLAW_STATE_DIR: '/home/u/.openclaw', KSM_CONFIG: 'ksm', BW_CLIENTSECRET: 'bw-api',
    OPENCLAW_GATEWAY_TOKEN: 'gw', HERMES_HOME: '/home/u/.hermes', CODEX_HOME: '/home/u/.codex', npm_config_registry: 'https://r.example', npm_config__authToken: 'npm_x',
    MY_COMPANY_API_KEY: 'x', DATABASE_URL: 'postgres://u:p@h/db', NODE_OPTIONS: '--require /tmp/x.js', LD_PRELOAD: '/tmp/x.so',
  };
  const HELPER = ['AQUAMAN_CONFIG_DIR', 'CODEX_HOME', 'HERMES_HOME', 'HOME', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'OPENCLAW_STATE_DIR', 'PATH', 'npm_config_registry'];

  it('helperEnv: the base variables and the settings these programs read, no secret under any name, no loader variable', () => {
    expect(Object.keys(helperEnv(WITH_KEYS)).sort()).toEqual(HELPER);
  });

  it('helperEnv for a host: everything under the host\'s own prefix, its own token included, and nothing more', () => {
    expect(Object.keys(helperEnv(WITH_KEYS, 'openclaw')).sort()).toEqual([...HELPER, 'OPENCLAW_GATEWAY_TOKEN'].sort());
    expect(Object.keys(helperEnv({ ...WITH_KEYS, HERMES_API_TOKEN: 'h' }, 'hermes')).sort()).toEqual([...HELPER, 'HERMES_API_TOKEN'].sort());
    expect(helperEnv({ ...WITH_KEYS, HERMES_API_TOKEN: 'h' }, 'openclaw')).not.toHaveProperty('HERMES_API_TOKEN');
  });

  it('withoutOwnSecrets: a command of the person\'s own keeps their variables and loses aquaman\'s secrets', () => {
    const env = withoutOwnSecrets(WITH_KEYS);
    for (const gone of ['AQUAMAN_ENCRYPTION_PASSWORD', 'AQUAMAN_KEEPASS_PASSWORD', 'AQUAMAN_LOOPBACK_TOKEN', 'AQUAMAN_VAULT_TOKEN']) expect(env).not.toHaveProperty(gone);
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-x', VAULT_TOKEN: 'hvs.x', AQUAMAN_CONFIG_DIR: '/home/u/.aquaman' });
  });
});

describe('finding a program without starting one', () => {
  let dir: string;
  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqm-path-'))); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const put = (sub: string, name: string, mode = 0o755) => {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.writeFileSync(path.join(dir, sub, name), '#!/bin/sh\n', { mode });
    return path.join(dir, sub, name);
  };

  it('answers the first executable plain file on PATH, as an absolute path', () => {
    put('a', 'tool', 0o644);
    const second = put('b', 'tool');
    put('c', 'tool');
    expect(findOnPath('tool', [path.join(dir, 'a'), path.join(dir, 'b'), path.join(dir, 'c')].join(':'))).toBe(second);
  });

  it.each([
    ['a relative PATH entry', (d: string) => `relative/bin:.::${path.join(d, 'none')}`],
    ['a directory of that name', (d: string) => { fs.mkdirSync(path.join(d, 'x', 'tool'), { recursive: true }); return path.join(d, 'x'); }],
    ['no PATH at all', () => ''],
  ])('answers nothing for %s', (_name, pathVar) => {
    expect(findOnPath('tool', pathVar(dir))).toBeNull();
  });

  it('does not take a name with a slash, which is a path and not a name', () => {
    put('a', 'tool');
    expect(findOnPath('a/tool', dir)).toBeNull();
    expect(findOnPath('../tool', path.join(dir, 'a'))).toBeNull();
    expect(findOnPath('', path.join(dir, 'a'))).toBeNull();
  });
});

describe('every program the proxy package starts', () => {
  const root = path.resolve('packages/proxy/src');
  const files = (function walk(d: string): string[] {
    return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []);
  })(root);
  const starts: Array<{ at: string; statement: string }> = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf-8').split('\n');
    lines.forEach((line, i) => {
      if (!/\b(spawn|spawnSync|execFile|execFileSync|execFileSyncFallback|execSync|exec)\(/.test(line) || /^\s*(\*|\/\/)/.test(line)) return;
      if (/\.exec\(/.test(line) && !/\b(spawn|spawnSync|execFile|execFileSync|execSync)\(/.test(line)) return; // a RegExp
      starts.push({ at: `${path.relative(root, file)}:${i + 1}`, statement: lines.slice(i, i + 8).join('\n').split(/\)\s*;|\)\.unref\(\)/)[0] });
    });
  }

  it('is found by this sweep', () => {
    expect(starts.length).toBeGreaterThan(30);
  });

  it('is started without a shell', () => {
    expect(starts.filter((s) => /\bexecSync\(|\bexec\(/.test(s.statement)).map((s) => s.at)).toEqual([]);
  });

  // aquaman starting itself keeps the environment it was given: the daemon needs the vault password it is started with.
  const OWN_PROCESS = /spawn\(stablePath\(process\.execPath\), \[stablePath\(__cliFilename\), 'daemon'\]/;

  it('is given an environment chosen for it, never the process\'s own by default', () => {
    const bare = starts.filter((s) => !/\benv\b/.test(s.statement) && !OWN_PROCESS.test(s.statement));
    expect(bare.map((s) => `${s.at}  ${s.statement.split('\n')[0].trim()}`)).toEqual([]);
  });
});
