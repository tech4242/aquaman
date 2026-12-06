/**
 * Whether the user has a desktop session, which decides if a command may ask
 * for a typed "yes" at a terminal in place of the daemon's dialog. Judged
 * from what the system holds: the environment is the caller's to set.
 */

import { describe, it, expect } from 'vitest';
import { desktopSession, dialogInsteadOfTerminal, type DesktopSessionDeps } from '../../packages/proxy/src/desktop-session.js';

function machine(platform: NodeJS.Platform, files: Record<string, number>, uid: number | undefined = 501): DesktopSessionDeps {
  return {
    platform,
    uid,
    owner: (path) => files[path] ?? null,
    names: (dir) => Object.keys(files).filter((f) => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes('/')).map((f) => f.slice(dir.length + 1)),
  };
}

describe('desktopSession', () => {
  it.each([
    ['macOS, the user at the screen', machine('darwin', { '/dev/console': 501 }), /logged in at this Mac's screen/],
    ['Linux, a Wayland session of the user', machine('linux', { '/run/user/501/wayland-0': 501, '/run/user/501/bus': 501 }), /Wayland session of yours.*\/run\/user\/501\/wayland-0/],
    ['Linux, an X server the user runs', machine('linux', { '/tmp/.X11-unix/X1': 501 }), /X session of yours.*X1/],
  ] as Array<[string, DesktopSessionDeps, RegExp]>)('%s: there is one', (_name, deps, words) => {
    expect(desktopSession(deps)).toMatch(words);
  });

  it.each([
    ['macOS at the login window (the console is root\'s)', machine('darwin', { '/dev/console': 0 })],
    ['macOS, another user at the screen', machine('darwin', { '/dev/console': 502 })],
    ['macOS, no console device', machine('darwin', {})],
    ['Linux with no display at all', machine('linux', { '/run/user/501/bus': 501 })],
    ['Linux, another user\'s X server', machine('linux', { '/tmp/.X11-unix/X0': 1000 })],
    ['Linux, a Wayland session of another user', machine('linux', { '/run/user/1000/wayland-0': 1000 })],
    ['Linux, a file that only resembles a Wayland socket name', machine('linux', { '/run/user/501/wayland-0.lock': 501 })],
    ['a platform with no dialog support', machine('freebsd', { '/dev/console': 501 })],
    ['a process with no user id', { ...machine('linux', { '/run/user/501/wayland-0': 501 }), uid: undefined }],
  ] as Array<[string, DesktopSessionDeps]>)('%s: there is none', (_name, deps) => {
    expect(desktopSession(deps)).toBeNull();
  });

  it.fails('should see it, does not: an X server run by root, as some display managers start it, is not counted as the user\'s session', () => {
    expect(desktopSession(machine('linux', { '/tmp/.X11-unix/X0': 0 }))).not.toBeNull();
  });

  it('the refusal names what the daemon said and the session, and its fix is the dialog, not a command that approves', () => {
    const r = dialogInsteadOfTerminal('you are logged in at this Mac\'s screen', 'osascript is missing');
    expect(r.reason).toContain('osascript is missing');
    expect(r.reason).toContain('you are logged in at this Mac\'s screen');
    expect(r.fix).toMatch(/^Start the daemon inside your desktop session/);
    expect(dialogInsteadOfTerminal('x', { not: 'text' }).reason).toContain('no reason given');
  });
});
