/**
 * What a person is shown of the files aquaman writes into. The files hold
 * other entries and keys of theirs, so nothing is repeated that aquaman did
 * not write, and an odd entry is described.
 */
import { describe, expect, it } from 'vitest';
import { hookLines, wroteForHermes, wroteForOpenClaw } from '../../packages/proxy/src/cli/agent-files.js';

const OWN = 'the-persons-own-secret-value';

describe('what aquaman wrote', () => {
  it('OpenClaw: a key, a token and an address of the person\'s own are not among it', () => {
    const config = { models: { providers: { anthropic: { apiKey: OWN, baseUrl: `https://${OWN}.example.com` }, openai: { apiKey: { source: 'env', provider: 'default', id: OWN }, baseUrl: `http://127.0.0.1:8585/openai/v1?${OWN}` } } }, channels: { telegram: { botToken: OWN, apiRoot: OWN } } };
    expect(wroteForOpenClaw('/f', config)).toEqual([]);
  });

  it('Hermes: only an address on this machine and a token of aquaman\'s are', () => {
    const set = (value: string) => ({ state: 'set' as const, value });
    expect(wroteForHermes('/f', { ANTHROPIC_API_KEY: set(OWN), ANTHROPIC_BASE_URL: set(`https://${OWN}.example.com`), OPENAI_BASE_URL: { state: 'unknown' } })).toEqual([]);
  });

  it.each([
    ['a hook of the person\'s own', { hooks: { PreToolUse: [{ hooks: [{ command: `X=${OWN} mine` }] }] } }, []],
    ['aquaman\'s hook inside a command of theirs', { hooks: { PreToolUse: [{ hooks: [{ command: `X=${OWN} aquaman-coder hook` }] }] } }, ['hooks › PreToolUse: a command that runs aquaman']],
    ['a setting whose name is not a plain one', { hooks: { [`${OWN} x`]: [{ command: 'aquaman-coder hook' }], ['n'.repeat(61)]: [{ command: 'aquaman-coder hook' }] } }, ['hooks › …: aquaman-coder hook']],
    ['the socket among others', { sandbox: { allow: [`/${OWN}.sock`, '/aq/proxy.sock'] } }, ['sandbox › allow: /aq/proxy.sock']],
  ])('%s', (_what, settings, lines) => {
    expect(hookLines(settings, '/aq/proxy.sock')).toEqual(lines);
  });
});
