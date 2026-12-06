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
 * Not seen: an X server run by root (its socket is not the user's), and a
 * session on another seat of a machine the user reaches over the network.
 */

import * as fs from 'node:fs';

export interface DesktopSessionDeps {
  platform: NodeJS.Platform;
  uid: number | undefined;
  /** Owner of a path, or `null` when it is not there. */
  owner(path: string): number | null;
  /** Names in a directory, or none when it cannot be read. */
  names(dir: string): string[];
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
  names(dir) {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  },
};

/** What shows that there is one, in words for a message; `null` when nothing does. */
export function desktopSession(deps: DesktopSessionDeps = real): string | null {
  const { uid } = deps;
  if (uid === undefined) return null;
  if (deps.platform === 'darwin') {
    // The console device belongs to whoever is logged in at the screen, and to root at the login window.
    return deps.owner('/dev/console') === uid ? 'you are logged in at this Mac\'s screen' : null;
  }
  if (deps.platform === 'linux') {
    const wayland = deps.names(`/run/user/${uid}`).find((n) => /^wayland-\d+$/.test(n));
    if (wayland) return `a Wayland session of yours is running (/run/user/${uid}/${wayland})`;
    const x = deps.names('/tmp/.X11-unix').find((n) => /^X\d+$/.test(n) && deps.owner(`/tmp/.X11-unix/${n}`) === uid);
    if (x) return `an X session of yours is running (/tmp/.X11-unix/${x})`;
  }
  return null;
}

/** The refusal a command gives instead of asking at a terminal. */
export function dialogInsteadOfTerminal(session: string, daemonReason: unknown): { reason: string; fix: string } {
  return {
    reason: `the daemon could not show its dialog (${typeof daemonReason === 'string' ? daemonReason : 'no reason given'}), and the question is not put at a terminal here because ${session}: a program can give itself a terminal`,
    fix: 'Start the daemon inside your desktop session (aquaman stop, then aquaman daemon in a terminal on that desktop; on Linux it needs zenity), then run this command again',
  };
}
