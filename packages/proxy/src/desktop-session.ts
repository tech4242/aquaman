/**
 * Whether the user has a desktop session on this machine, judged from what
 * the system holds and not from this process's environment.
 *
 * A command asks for a typed "yes" at a terminal only where no dialog can be
 * shown. The daemon says when that is so, and a program can make it say so:
 * by answering on the socket in the daemon's place, or by starting the daemon
 * without `DISPLAY`. A program can also give itself a terminal. So where a
 * desktop session exists the terminal question is not put at all, and the
 * person is sent to the dialog. What is left is a machine with no desktop
 * session, where a typed "yes" is the only check there can be.
 *
 * That machine is a Mac nobody is logged in to at a screen. On Linux there
 * is no typed "yes" at all: an approval there is the account's password,
 * asked by polkit (polkit.ts), in a desktop agent or in the terminal, and
 * nothing a program can see or hide on the filesystem decides it.
 */

import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export interface DesktopSessionDeps {
  platform: NodeJS.Platform;
  uid: number | undefined;
  /** Owner of a path, or `null` when it is not there. */
  owner(path: string): number | null;
  /** macOS: whether the user has a login session with a window server, also while another user is at the screen. */
  guiDomain?(uid: number): boolean;
}

const real: DesktopSessionDeps = {
  platform: process.platform,
  uid: process.getuid?.(),
  owner(path) {
    try {
      return fs.lstatSync(path).uid;
    } catch {
      return null;
    }
  },
  guiDomain(uid) {
    // launchd has a `gui/<uid>` domain for as long as the user is logged in at
    // a screen, the time another user has switched in front included. Asked
    // by absolute path with an empty environment. If it cannot be asked, the
    // answer is yes: the typed "yes" is what must not be offered by mistake.
    const r = spawnSync('/bin/launchctl', ['print', `gui/${uid}`], { env: {}, stdio: 'ignore', timeout: 5000 });
    return r.error !== undefined || r.status === null || r.status === 0;
  },
};

/** The answer on Linux, whatever is running: no typed "yes" is taken there. */
export const LINUX_APPROVAL_IS_POLKIT = 'on Linux an approval is your account password, asked by polkit';

/** Why no typed "yes" is taken here, in words for a message; `null` where one is the only check there can be. */
export function desktopSession(deps: DesktopSessionDeps = real): string | null {
  const { uid } = deps;
  if (uid === undefined) return null;
  if (deps.platform === 'darwin') {
    // The console device belongs to whoever is logged in at the screen, and to root at the login window.
    if (deps.owner('/dev/console') === uid) return 'you are logged in at this Mac\'s screen';
    // After fast user switching the console is someone else's, and the session goes on.
    return deps.guiDomain?.(uid) ? 'you have a login session on this Mac (another user may be at the screen)' : null;
  }
  if (deps.platform === 'linux') return LINUX_APPROVAL_IS_POLKIT;
  return null;
}

const line = (text: unknown, fallback: string): string =>
  typeof text === 'string' && text.length > 0 ? text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 300) : fallback;

/** The refusal a command gives instead of asking at a terminal. What the daemon said arrived over the socket and is printed as one plain line. */
export function dialogInsteadOfTerminal(session: string, daemonReason: unknown, daemonFix?: unknown): { reason: string; fix: string } {
  if (session === LINUX_APPROVAL_IS_POLKIT) {
    return {
      reason: `no approval could be asked for (${line(daemonReason, 'no reason given')})`,
      fix: line(daemonFix, 'Set up approval by password once, as root: sudo aquaman polkit install'),
    };
  }
  return {
    reason: `the daemon could not show its dialog (${line(daemonReason, 'no reason given')}), and the question is not put at a terminal here because ${session}: a program can give itself a terminal`,
    fix: 'Start the daemon inside your desktop session (aquaman stop, then aquaman daemon in a terminal on that desktop), then run this command again',
  };
}
