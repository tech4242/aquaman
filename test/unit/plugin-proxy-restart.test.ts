/**
 * The plugin starts its proxy again when it goes away while the gateway runs.
 */

import { describe, it, expect } from 'vitest';
import { createRestarter, RESTART_DELAYS_MS, RESTART_ATTEMPTS_MAX, RESTART_SETTLED_MS } from '../../packages/plugin/src/proxy-restart.js';

function harness(results: boolean[]) {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const lines: string[] = [];
  let clock = 0;
  let starts = 0;
  const restarter = createRestarter({
    start: async () => { starts++; return results.length ? results.shift()! : true; },
    log: { info: (m) => lines.push(`info ${m}`), warn: (m) => lines.push(`warn ${m}`), error: (m) => lines.push(`error ${m}`) },
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (h) => { (h as { cleared: boolean }).cleared = true; },
    now: () => clock,
  });
  /** Runs the timer that waits, if any, and lets the start it made settle. */
  const fire = async (): Promise<number | null> => {
    const t = timers.shift();
    if (!t || t.cleared) return null;
    t.fn();
    await new Promise((r) => setImmediate(r));
    return t.ms;
  };
  return { restarter, timers, lines, fire, starts: () => starts, advance: (ms: number) => { clock += ms; } };
}

describe('plugin proxy restarter', () => {
  it('starts the proxy again after it exited', async () => {
    const h = harness([true]);
    h.restarter.started();
    h.advance(RESTART_SETTLED_MS);
    h.restarter.exited(1);
    expect(await h.fire()).toBe(RESTART_DELAYS_MS[0]);
    expect(h.starts()).toBe(1);
    expect(h.lines.some((l) => l.startsWith('info') && l.includes('started again'))).toBe(true);
  });

  it('waits longer after each failed start and stops after the last try', async () => {
    const h = harness(Array(RESTART_ATTEMPTS_MAX).fill(false));
    h.restarter.started();
    h.advance(RESTART_SETTLED_MS);
    h.restarter.exited(1);
    const waits: number[] = [];
    for (;;) {
      const ms = await h.fire();
      if (ms === null) break;
      waits.push(ms);
    }
    expect(waits).toHaveLength(RESTART_ATTEMPTS_MAX);
    expect(waits.slice(0, 4)).toEqual(RESTART_DELAYS_MS);
    expect(waits[waits.length - 1]).toBe(RESTART_DELAYS_MS[RESTART_DELAYS_MS.length - 1]);
    expect(h.starts()).toBe(RESTART_ATTEMPTS_MAX);
    expect(h.lines.filter((l) => l.startsWith('error')).join('\n')).toContain('openclaw aquaman doctor');
  });

  it('a proxy that keeps exiting right after it started is not started in a tight loop', async () => {
    const h = harness([]);
    h.restarter.started();
    h.restarter.exited(1);
    const first = await h.fire();
    h.restarter.exited(1);
    const second = await h.fire();
    h.restarter.exited(1);
    const third = await h.fire();
    expect([first, second, third]).toEqual([RESTART_DELAYS_MS[1], RESTART_DELAYS_MS[2], RESTART_DELAYS_MS[3]]);
  });

  it('a proxy that stayed up begins with the first wait again', async () => {
    const h = harness([]);
    h.restarter.started();
    h.restarter.exited(1);
    await h.fire();
    h.advance(RESTART_SETTLED_MS);
    h.restarter.exited(1);
    expect(await h.fire()).toBe(RESTART_DELAYS_MS[0]);
  });

  it('nothing is started once the gateway stopped the proxy itself', async () => {
    const h = harness([]);
    h.restarter.started();
    h.restarter.exited(1);
    h.restarter.stop();
    expect(await h.fire()).toBeNull();
    h.restarter.exited(0);
    expect(h.timers).toHaveLength(0);
    expect(h.starts()).toBe(0);
  });

  it('two exits before the wait is over make one start', async () => {
    const h = harness([]);
    h.restarter.started();
    h.advance(RESTART_SETTLED_MS);
    h.restarter.exited(1);
    h.restarter.exited(1);
    expect(h.timers).toHaveLength(1);
  });
});
