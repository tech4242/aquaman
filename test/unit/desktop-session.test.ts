/**
 * Whether the user has a desktop session, which decides if a command may ask
 * for a typed "yes" at a terminal in place of the daemon's dialog. Judged
 * from what the system holds: the environment is the caller's to set.
 */

import { describe, it, expect } from 'vitest';
import { desktopSession, dialogInsteadOfTerminal, LINUX_APPROVAL_IS_POLKIT, type DesktopSessionDeps } from '../../packages/proxy/src/desktop-session.js';

function machine(platform: NodeJS.Platform, files: Record<string, number>, uid: number | undefined = 501): DesktopSessionDeps {
  return { platform, uid, owner: (path) => files[path] ?? null };
}

describe('desktopSession', () => {
  it('macOS, the user at the screen: there is one', () => {
    expect(desktopSession(machine('darwin', { '/dev/console': 501 }))).toMatch(/logged in at this Mac's screen/);
  });

  it.each([
    ['macOS at the login window (the console is root\'s)', machine('darwin', { '/dev/console': 0 })],
    ['macOS, another user at the screen', machine('darwin', { '/dev/console': 502 })],
    ['macOS, no console device', machine('darwin', {})],
    ['a platform with no dialog support', machine('freebsd', { '/dev/console': 501 })],
    ['a process with no user id', { ...machine('darwin', { '/dev/console': 501 }), uid: undefined }],
  ] as Array<[string, DesktopSessionDeps]>)('%s: there is none', (_name, deps) => {
    expect(desktopSession(deps)).toBeNull();
  });

  it('macOS, another user switched in front: the login session behind them counts', () => {
    const deps = { ...machine('darwin', { '/dev/console': 502 }), guiDomain: (uid: number) => uid === 501 };
    expect(desktopSession(deps)).toMatch(/login session on this Mac/);
    expect(desktopSession({ ...deps, guiDomain: () => false })).toBeNull();
  });

  // No file a program can make, hide or rename decides it there: an approval is the password, asked by polkit.
  it.each([
    ['with a Wayland session', { '/run/user/501/wayland-0': 501 }],
    ['with an X server of the user', { '/tmp/.X11-unix/X1': 501 }],
    ['with no display at all', {}],
    ['with its display sockets renamed', { '/run/user/501/.hidden-wayland': 501 }],
  ] as Array<[string, Record<string, number>]>)('Linux %s: no typed yes is taken', (_name, files) => {
    expect(desktopSession(machine('linux', files))).toBe(LINUX_APPROVAL_IS_POLKIT);
  });

  it('on Linux the refusal passes on what the daemon said and its step, as one plain line each, and never a command that approves', () => {
    const r = dialogInsteadOfTerminal(LINUX_APPROVAL_IS_POLKIT, 'approval by password is not set up\u001b[2J\non this machine', 'Set up approval by password once, as root: sudo aquaman polkit install');
    expect(r.reason).toBe('no approval could be asked for (approval by password is not set up [2J on this machine)');
    expect(r.fix).toBe('Set up approval by password once, as root: sudo aquaman polkit install');
    expect(dialogInsteadOfTerminal(LINUX_APPROVAL_IS_POLKIT, undefined, { not: 'text' }).fix).toMatch(/sudo aquaman polkit install$/);
  });

  it('the refusal names what the daemon said and the session, and its fix is the dialog, not a command that approves', () => {
    const r = dialogInsteadOfTerminal('you are logged in at this Mac\'s screen', 'osascript is missing');
    expect(r.reason).toContain('osascript is missing');
    expect(r.reason).toContain('you are logged in at this Mac\'s screen');
    expect(r.fix).toMatch(/^Start the daemon inside your desktop session/);
    expect(dialogInsteadOfTerminal('x', { not: 'text' }).reason).toContain('no reason given');
  });
});
