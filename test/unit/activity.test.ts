/** What the activity says of a request that never left, and that such a one is no use of the key. */
import { describe, it, expect } from 'vitest';
import { activityIn, usage, type LogEntry } from '../../packages/proxy/src/cli/activity.js';

describe('activityIn', () => {
  const entry = (data: object): LogEntry => ({ id: '1', timestamp: new Date(), type: 'credential_access', data: { service: 'stripe', operation: 'use', method: 'GET', path: '/stripe/v1', success: true, ...data } });
  it.each<[string, object, string, boolean | undefined, string | undefined]>([
    ['one that was answered', { phase: 'outcome', request: 'r', status: 200 }, 'request', true, 'api.stripe.com'],
    ['one that failed on the way', { phase: 'outcome', request: 'r', status: 502, success: false, error: 'reset' }, 'request', true, 'api.stripe.com'],
    ['one that was stopped before it left', { phase: 'outcome', request: 'r', status: 403, success: false, error: 'not_sent: agent_access_ended' }, 'request', false, undefined],
    ['one the locked vault stopped', { status: 503, success: false, error: 'vault_locked: stripe/secret_key' }, 'request', false, undefined],
    ['one policy refused', { status: 403, success: false, error: 'denied' }, 'request', false, undefined],
    ['one to a service of the person\'s own', { service: 'mine', phase: 'outcome', request: 'r', status: 200 }, 'request', true, undefined],
    ['an app that got its address', { method: undefined, path: '/broker/route' }, 'change', undefined, undefined],
  ])('%s', (_what, data, kind, sent, to) => {
    const [a] = activityIn([entry(data)]);
    expect([a!.kind, a!.sent, a!.to]).toEqual([kind, sent, to]);
    expect(usage([a!], () => true).uses_today).toBe(sent ? 1 : 0);
  });

  it('the keys of one command are one line, which says who it ran for', () => {
    const by = { agent: 'claude-code', project: 'shop', run: 'one' };
    const read = (key: string | undefined, more: object = {}) => entry({ service: 'datadog', operation: 'read', method: undefined, path: '/broker/resolve', status: 200, key, by, ...more });
    const lines = activityIn([
      read(undefined, { by: undefined }),
      read('api_key'), read('app_key'),
      read('old_key', { success: false, status: 404, error: 'credential_not_found' }),
      read('token', { service: 'github' }),
      read('api_key', { by: { ...by, run: 'two' } }),
    ]);
    expect(lines.map((l) => [l.service, l.what, l.agent, l.project, l.result])).toEqual([
      ['datadog', 'api_key', 'claude-code', 'shop', 'ok'],
      ['github', 'token', 'claude-code', 'shop', 'ok'],
      ['datadog', 'old_key', 'claude-code', 'shop', 'blocked'],
      ['datadog', 'api_key, app_key', 'claude-code', 'shop', 'ok'],
      ['datadog', 'a key', undefined, undefined, 'ok'],
    ]);
    expect(lines[3]!.keys).toEqual(['api_key', 'app_key']);
  });

  it('a read of another agent, or much later, is not hidden in a line by the same word for the command', () => {
    const at = (minutes: number, more: object): LogEntry => ({ ...entry({ service: 'datadog', operation: 'read', method: undefined, path: '/broker/resolve', status: 200, key: 'api_key', by: { agent: 'claude-code', run: 'one' }, ...more }), timestamp: new Date(Date.now() - minutes * 60_000) });
    expect(activityIn([at(120, {}), at(3, {}), at(3, { by: { agent: 'codex', run: 'one' } }), at(3, { caller: 'project:shop' })]).length).toBe(4);
  });
});
