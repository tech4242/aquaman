/**
 * A run of `op` that says nothing about the vault (it could not be started or
 * its answer could not be read) is never read as
 * "the vault does not exist": no second vault of the same name is made on it.
 */

import { it, expect, vi, describe, beforeEach } from 'vitest';

const calls: string[] = [];
let answer: () => { status: number | null; stdout: string; stderr: string; error?: Error };

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: (cmd: string, args: string[]) => {
      if (cmd === 'which') return { status: 0, stdout: '/usr/local/bin/op\n', stderr: '' };
      calls.push(args.slice(0, 2).join(' '));
      if (args[0] === 'vault' && args[1] === 'get') return answer();
      return { status: 0, stdout: '{}', stderr: '' };
    },
  };
});
vi.mock('../../packages/proxy/src/core/credentials/vault-cli.js', async (original) =>
  (await import('../helpers/tool-runner.js')).withScriptedRunner(original));

describe('1Password: the vault is created only when op says it is not there', () => {
  beforeEach(() => { calls.length = 0; });

  const store = async () => {
    const { OnePasswordStore } = await import('../../packages/proxy/src/core/credentials/backends/onepassword.js');
    const made = new OnePasswordStore({ vault: 'aquaman' } as never);
    calls.length = 0;
    return made;
  };

  it('a run that could not be started or read creates nothing and stores nothing', async () => {
    answer = () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn op ENOBUFS'), { code: 'ENOBUFS' }) });
    await expect((await store()).set('svc', 'key', 'value')).rejects.toThrow('Failed to run op command');
    expect(calls).toEqual(['vault get']);
  });

  it('op saying the vault is not there still creates it', async () => {
    answer = () => ({ status: 1, stdout: '', stderr: '[ERROR] "aquaman" isn\'t a vault in this account' });
    await (await store()).set('svc', 'key', 'value');
    expect(calls.slice(0, 2)).toEqual(['vault get', 'vault create']);
  });
});
