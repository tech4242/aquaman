/**
 * Starts the proxy again when it goes away while the gateway keeps running.
 *
 * The gateway sends model requests to the proxy's listener for as long as it
 * runs, so a proxy that exited and stayed gone would fail every request until
 * someone restarted the gateway. A proxy that cannot start (a config it
 * refuses, a missing program) must not be started in a tight loop either:
 * the waits grow, and after a run of failures the restarter stops and says
 * what to run.
 */

export const RESTART_DELAYS_MS = [1000, 5000, 30000, 60000];
/** Failed starts in a row after which nothing more is tried. */
export const RESTART_ATTEMPTS_MAX = 10;
/** A proxy that stayed up this long counts as started; the next exit begins with the first wait again. */
export const RESTART_SETTLED_MS = 60000;

export interface RestarterDeps {
  /** Starts the proxy; resolves true when it is serving. */
  start: () => Promise<boolean>;
  log: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
}

export interface Restarter {
  /** The proxy was serving and has exited. */
  exited(code: number | null): void;
  /** The gateway is stopping the proxy itself: nothing is started after this. */
  stop(): void;
  /** A start succeeded outside the restarter (the first one). */
  started(): void;
}

export function createRestarter(deps: RestarterDeps): Restarter {
  const setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const now = deps.now ?? Date.now;
  let stopped = false;
  let failures = 0;
  let upSince: number | null = null;
  let pending: unknown = null;

  const schedule = (): void => {
    if (stopped || pending !== null) return;
    if (failures >= RESTART_ATTEMPTS_MAX) {
      deps.log.error(`aquaman proxy did not start after ${RESTART_ATTEMPTS_MAX} tries; requests through it fail until it runs. Check: openclaw aquaman doctor, then restart the gateway`);
      return;
    }
    const wait = RESTART_DELAYS_MS[Math.min(failures, RESTART_DELAYS_MS.length - 1)];
    pending = setTimer(() => {
      pending = null;
      if (stopped) return;
      void deps.start().then((ok) => {
        if (stopped) return;
        if (ok) {
          upSince = now();
          deps.log.info('aquaman proxy started again');
          return;
        }
        failures++;
        schedule();
      }, () => {
        if (stopped) return;
        failures++;
        schedule();
      });
    }, wait);
  };

  return {
    started() { upSince = now(); failures = 0; },
    exited(code) {
      if (stopped) return;
      if (upSince !== null) {
        if (now() - upSince >= RESTART_SETTLED_MS) failures = 0;
        else failures++;
      }
      upSince = null;
      deps.log.warn(`aquaman proxy exited with code ${code}; starting it again`);
      schedule();
    },
    stop() {
      stopped = true;
      if (pending !== null) { clearTimer(pending); pending = null; }
    },
  };
}
