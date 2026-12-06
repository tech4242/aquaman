/**
 * What a vault's command-line tool is started with: none of aquaman's own
 * secrets, and none of another vault's.
 */

import { describe, it, expect } from 'vitest';
import { vaultCliEnv, type VaultCli } from '../../packages/proxy/src/core/credentials/vault-cli.js';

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

describe.each(['bw', 'op', 'keeper'] as const)('the environment %s is started with', (tool) => {
  const env = vaultCliEnv(tool, BASE);

  it('holds nothing named AQUAMAN_', () => {
    expect(Object.keys(env).filter((n) => n.startsWith('AQUAMAN_'))).toEqual([]);
  });

  it('holds its own vault\'s secrets and no other vault\'s', () => {
    expect(SECRETS.filter((n) => n in env).sort()).toEqual([...OWN[tool]].sort());
  });

  it('keeps what the tool reads for itself', () => {
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/u', HTTPS_PROXY: BASE.HTTPS_PROXY, NODE_EXTRA_CA_CERTS: '/etc/ca.pem', BITWARDENCLI_APPDATA_DIR: '/home/u/.bw', OP_CONNECT_HOST: BASE.OP_CONNECT_HOST });
  });
});

describe('limits', () => {
  it.fails('a secret under a name this list does not know is passed on to the tool', () => {
    expect(vaultCliEnv('bw', { MY_COMPANY_API_KEY: 'x' })).not.toHaveProperty('MY_COMPANY_API_KEY');
  });

  it.fails('variables that make a program load code (NODE_OPTIONS, LD_PRELOAD, DYLD_INSERT_LIBRARIES) are passed on', () => {
    expect(Object.keys(vaultCliEnv('bw', { NODE_OPTIONS: '--require /tmp/x.js', LD_PRELOAD: '/tmp/x.so' }))).toEqual([]);
  });
});
