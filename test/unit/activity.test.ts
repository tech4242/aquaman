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
});
