/**
 * Calls for cached values that arrive together ask the vault's CLI about its
 * session once, not once each: the question runs one tool at a time, so one
 * each would make cached reads wait in line and, past the line's length, fail.
 */

import { describe, it, expect } from 'vitest';
import { CachingStore } from '../../packages/proxy/src/core/credentials/caching-store.js';
import type { CredentialStore } from '../../packages/proxy/src/core/credentials/store.js';

function scene(first: string | null) {
  const state = { checks: 0, gets: 0, stamp: first as string | null, answer: 'unlocked' as 'unlocked' | 'locked', fail: false };
  const inner = {
    async get() { state.gets++; return 'v'; },
    async set() { /* not used */ },
    async delete() { return true; },
    async list() { return []; },
    async exists() { return true; },
    vaultState: () => 'unlocked',
    sessionStamp: () => state.stamp,
    async checkSession() {
      state.checks++;
      await new Promise((r) => setTimeout(r, 20));
      if (state.fail) throw new Error('bw could not be asked');
      const answer = state.answer;
      // A session found ended is found once; whoever unlocks next is asked about afresh.
      state.answer = 'unlocked';
      return answer;
    },
  } as unknown as CredentialStore;
  return { state, store: new CachingStore(inner, 900) };
}

describe('CachingStore: one question about the session for calls that arrive together', () => {
  it('fifty reads of a cached value after the session state changed on disk ask once', async () => {
    const { state, store } = scene('s1');
    await store.get('svc', 'key');
    await store.get('svc', 'key');
    const before = state.checks;
    state.stamp = 's2';
    const values = await Promise.all(Array.from({ length: 50 }, () => store.get('svc', 'key')));
    expect(values.every((v) => v === 'v')).toBe(true);
    expect(state.checks - before).toBe(1);
    expect(state.gets).toBe(1);
  });

  it('with no session state to look at, calls that arrive during a question share the one that begins after them', async () => {
    const { state, store } = scene(null);
    await store.get('svc', 'key');
    await store.get('svc', 'key');
    const before = state.checks;
    await Promise.all(Array.from({ length: 50 }, () => store.get('svc', 'key')));
    // The first call's question, and one more for the forty-nine that arrived while it ran.
    expect(state.checks - before).toBe(2);
    // A later call is asked about again: nothing is believed without a stamp.
    await store.get('svc', 'key');
    expect(state.checks - before).toBe(3);
  });

  it('a session found ended is found for every call that waited, and none is served from memory', async () => {
    const { state, store } = scene('s1');
    await store.get('svc', 'key');
    await store.get('svc', 'key');
    state.stamp = 's2';
    state.answer = 'locked';
    const gets = state.gets;
    await Promise.all(Array.from({ length: 10 }, () => store.get('svc', 'key')));
    // The cache was cleared, so the value came from the backend again, in one shared read.
    expect(state.gets).toBe(gets + 1);
  });

  it('a question that fails fails the calls that asked, and the next call asks again', async () => {
    const { state, store } = scene('s1');
    await store.get('svc', 'key');
    await store.get('svc', 'key');
    state.stamp = 's2';
    state.fail = true;
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => store.get('svc', 'key')));
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    state.fail = false;
    await expect(store.get('svc', 'key')).resolves.toBe('v');
  });
});
