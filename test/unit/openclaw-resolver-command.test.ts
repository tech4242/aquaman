/**
 * The command OpenClaw starts for the secrets resolver: its own Node binary
 * (the plugin integration) where OpenClaw accepts that, the resolver script
 * itself where Node is not the user's.
 */

import { describe, it, expect } from 'vitest';
import {
  decideResolverCommand,
  checkResolverCommand,
  requiresOwnedExecCommand,
  resolverPath,
  RESOLVER_PASS_ENV,
  type ResolverCommandDeps,
} from '../../packages/proxy/src/openclaw/resolver-command.js';
import { wireSecretRefProviders, secretRefWiringStatus, isAquamanSecretsProvider } from '../../packages/proxy/src/openclaw/secretref.js';

const STATE = '/home/claw/.openclaw';
const SCRIPT = resolverPath(STATE);
const NODE = '/usr/local/bin/node';

type File = { uid: number; mode: number; isFile?: boolean };
function deps(files: Record<string, File>, over: Partial<ResolverCommandDeps> = {}): ResolverCommandDeps & { chmods: [string, number][] } {
  const chmods: [string, number][] = [];
  return {
    uid: 1002,
    nodePath: NODE,
    stat: (p) => (files[p] ? { uid: files[p].uid, mode: files[p].mode, isFile: files[p].isFile ?? true } : null),
    chmod: (p, mode) => {
      chmods.push([p, mode]);
      files[p].mode = mode;
    },
    chmods,
    ...over,
  };
}

describe('which OpenClaw versions want the command to be the user\'s', () => {
  const rows: [string | undefined, boolean][] = [
    ['2026.6.10', false],
    ['2026.7.33', false],
    ['2026.8.1', true],
    ['2026.10.35', true],
    ['2026.12.10', true],
    ['2027.1.1', true],
    [undefined, false],
    ['not a version', false],
  ];
  for (const [version, strict] of rows) {
    it(`${version}: ${strict}`, () => expect(requiresOwnedExecCommand(version)).toBe(strict));
  }
});

describe('decideResolverCommand', () => {
  it('keeps the plugin integration when Node is the user\'s', () => {
    const d = deps({ [NODE]: { uid: 1002, mode: 0o755 }, [SCRIPT]: { uid: 1002, mode: 0o644 } });
    expect(decideResolverCommand(STATE, '2026.12.10', d)).toEqual({ form: 'integration' });
    expect(d.chmods).toEqual([]);
  });

  it('keeps the plugin integration on an OpenClaw that accepts root\'s Node', () => {
    const d = deps({ [NODE]: { uid: 0, mode: 0o755 }, [SCRIPT]: { uid: 1002, mode: 0o644 } });
    expect(decideResolverCommand(STATE, '2026.6.10', d)).toEqual({ form: 'integration' });
  });

  it('uses the resolver script when Node is root\'s, and makes it executable', () => {
    const d = deps({ [NODE]: { uid: 0, mode: 0o755 }, [SCRIPT]: { uid: 1002, mode: 0o644 } });
    expect(decideResolverCommand(STATE, '2026.12.10', d)).toEqual({ form: 'script', command: SCRIPT, madeExecutable: true });
    expect(d.chmods).toEqual([[SCRIPT, 0o755]]);
  });

  it('leaves a script that is already executable and closed to others alone', () => {
    const d = deps({ [NODE]: { uid: 0, mode: 0o755 }, [SCRIPT]: { uid: 1002, mode: 0o755 } });
    expect(decideResolverCommand(STATE, '2026.10.35', d)).toEqual({ form: 'script', command: SCRIPT, madeExecutable: false });
    expect(d.chmods).toEqual([]);
  });

  it('closes a script that others can write', () => {
    const d = deps({ [NODE]: { uid: 0, mode: 0o755 }, [SCRIPT]: { uid: 1002, mode: 0o775 } });
    expect(decideResolverCommand(STATE, '2026.12.10', d)).toMatchObject({ form: 'script', madeExecutable: true });
    expect(d.chmods).toEqual([[SCRIPT, 0o755]]);
  });

  it('says so when the plugin is not installed', () => {
    const d = deps({ [NODE]: { uid: 0, mode: 0o755 } });
    const r = decideResolverCommand(STATE, '2026.12.10', d);
    expect(r).toMatchObject({ form: 'integration' });
    expect('problem' in r && r.problem).toContain('was not found');
  });

  it('says so when the resolver is not the user\'s either, and changes nothing', () => {
    const d = deps({ [NODE]: { uid: 0, mode: 0o755 }, [SCRIPT]: { uid: 0, mode: 0o644 } });
    const r = decideResolverCommand(STATE, '2026.12.10', d);
    expect('problem' in r && r.fix).toContain('Reinstall the plugin');
    expect(d.chmods).toEqual([]);
  });

  it('says so when the script cannot be made executable', () => {
    const d = deps({ [NODE]: { uid: 0, mode: 0o755 }, [SCRIPT]: { uid: 1002, mode: 0o644 } }, { chmod: () => { throw new Error('EPERM'); } });
    const r = decideResolverCommand(STATE, '2026.12.10', d);
    expect('problem' in r && r.fix).toBe(`Run: chmod 755 ${SCRIPT}`);
  });

  it('keeps the integration where there is no uid or no Node to look at', () => {
    const files = { [NODE]: { uid: 0, mode: 0o755 }, [SCRIPT]: { uid: 1002, mode: 0o644 } };
    expect(decideResolverCommand(STATE, '2026.12.10', deps(files, { uid: undefined }))).toEqual({ form: 'integration' });
    expect(decideResolverCommand(STATE, '2026.12.10', deps(files, { nodePath: null }))).toEqual({ form: 'integration' });
  });
});

describe('the provider setup writes', () => {
  it('is the plugin integration by default', () => {
    const config: Record<string, any> = {};
    wireSecretRefProviders(config, ['anthropic'], { loopbackOrigin: 'http://127.0.0.1:8585' });
    expect(config.secrets.providers.aquaman).toEqual({ source: 'exec', pluginIntegration: { pluginId: 'aquaman-plugin', integrationId: 'aquaman' } });
    expect(secretRefWiringStatus(config, ['anthropic']).providerConfigured).toBe(true);
  });

  it('is the resolver script with PATH passed on when a command is given', () => {
    const config: Record<string, any> = {};
    wireSecretRefProviders(config, ['anthropic'], { loopbackOrigin: 'http://127.0.0.1:8585', resolverCommand: SCRIPT });
    expect(config.secrets.providers.aquaman).toEqual({ source: 'exec', command: SCRIPT, passEnv: [...RESOLVER_PASS_ENV] });
    expect(RESOLVER_PASS_ENV).toContain('PATH');
    expect(secretRefWiringStatus(config, ['anthropic']).providerConfigured).toBe(true);
    expect(config.models.providers.anthropic.apiKey).toEqual({ source: 'exec', provider: 'aquaman', id: 'anthropic/api_key' });
  });

  it('replaces one form by the other and reports the change', () => {
    const config: Record<string, any> = {};
    wireSecretRefProviders(config, ['anthropic'], { loopbackOrigin: 'http://127.0.0.1:8585' });
    const second = wireSecretRefProviders(config, ['anthropic'], { loopbackOrigin: 'http://127.0.0.1:8585', resolverCommand: SCRIPT });
    expect(second.changed).toBe(true);
    expect(config.secrets.providers.aquaman.pluginIntegration).toBeUndefined();
    const third = wireSecretRefProviders(config, ['anthropic'], { loopbackOrigin: 'http://127.0.0.1:8585', resolverCommand: SCRIPT });
    expect(third.changed).toBe(false);
  });

  it('does not count another exec provider under the name as aquaman\'s', () => {
    for (const provider of [
      { source: 'exec', command: '/usr/bin/op' },
      { source: 'exec', command: '/tmp/secrets-resolver.mjs' },
      { source: 'file', command: SCRIPT },
      { source: 'exec', pluginIntegration: { pluginId: 'other', integrationId: 'aquaman' } },
      null,
      'exec',
    ]) {
      expect(isAquamanSecretsProvider(provider)).toBe(false);
    }
  });
});

describe('checkResolverCommand (doctor)', () => {
  const integration = { source: 'exec', pluginIntegration: { pluginId: 'aquaman-plugin', integrationId: 'aquaman' } };
  const script = { source: 'exec', command: SCRIPT, passEnv: [...RESOLVER_PASS_ENV] };

  it('fails on the integration with a Node that is not the user\'s, and names setup', () => {
    const r = checkResolverCommand(integration, STATE, '2026.12.10', deps({ [NODE]: { uid: 0, mode: 0o755 } }), true);
    expect(r).toMatchObject({ ok: false, fix: expect.stringContaining('aquaman openclaw setup') });
  });

  it('says nothing on the integration where OpenClaw accepts it', () => {
    expect(checkResolverCommand(integration, STATE, '2026.12.10', deps({ [NODE]: { uid: 1002, mode: 0o755 } }), true)).toBeNull();
    expect(checkResolverCommand(integration, STATE, '2026.6.10', deps({ [NODE]: { uid: 0, mode: 0o755 } }), true)).toBeNull();
  });

  it('passes on a script that can be started', () => {
    expect(checkResolverCommand(script, STATE, '2026.12.10', deps({ [SCRIPT]: { uid: 1002, mode: 0o755 } }), true)).toEqual({ ok: true, detail: 'started by its own path' });
  });

  const broken: [string, Record<string, File>, boolean, string][] = [
    ['gone', {}, true, 'is not there'],
    ['not the user\'s', { [SCRIPT]: { uid: 0, mode: 0o755 } }, true, 'not owned by you'],
    ['not executable, as after a plugin update', { [SCRIPT]: { uid: 1002, mode: 0o644 } }, true, 'not executable'],
    ['writable by others', { [SCRIPT]: { uid: 1002, mode: 0o777 } }, true, 'writable by others'],
    ['no node on PATH', { [SCRIPT]: { uid: 1002, mode: 0o755 } }, false, 'no node is on PATH'],
  ];
  for (const [name, files, nodeOnPath, text] of broken) {
    it(`fails on a script that is ${name}`, () => {
      const r = checkResolverCommand(script, STATE, '2026.12.10', deps(files), nodeOnPath);
      expect(r && !r.ok && r.problem).toContain(text);
    });
  }

  it('says nothing without a provider', () => {
    expect(checkResolverCommand(undefined, STATE, '2026.12.10', deps({}), true)).toBeNull();
  });
});
