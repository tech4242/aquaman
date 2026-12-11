/**
 * `aquaman polkit install|uninstall|status`, and the terminal agent a command
 * registers while it asks the daemon for an approval. The checks themselves
 * are in polkit.ts.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import {
  PKTTYAGENT,
  POLKIT_ACTIONS,
  POLKIT_ACTIONS_DIR,
  POLKIT_ENV,
  POLKIT_POLICY_FILE,
  isPolkitUserName,
  policyOwners,
  polkitPolicy,
  polkitStatus,
  processStartTime,
  untrustedToolReason,
} from '../polkit.js';

/**
 * While a command at a terminal waits for the daemon's answer, polkit may ask
 * for the password in that terminal: `pkttyagent --process <daemon>` registers
 * this terminal as the place to ask for the daemon's process, which is what
 * makes an approval possible on a machine reached over ssh or with a daemon
 * started at login and no desktop. An agent for the process comes before the
 * desktop's, so a command typed at a terminal is answered at that terminal
 * also where a desktop agent runs; a command without a terminal (one an agent
 * host runs) registers nothing, and the desktop's agent asks. The `--fallback`
 * form is not used: with no desktop agent it was not asked at all (run on
 * polkit 122). The password goes from the terminal to polkit's helper and is
 * never read by aquaman.
 *
 * The pid is the one the proxy on the socket reports. Something else on the
 * socket can name another process of the user's; the agent then waits for a
 * request that does not come.
 */
export async function startTerminalAgent(daemonPid: number | null): Promise<{ stop(): void } | null> {
  if (process.platform !== 'linux' || !process.stdin.isTTY || !process.stderr.isTTY) return null;
  if (daemonPid === null || !Number.isSafeInteger(daemonPid) || daemonPid < 2) return null;
  if (untrustedToolReason(PKTTYAGENT) !== null) return null;
  let owner: number;
  try {
    owner = fs.statSync(`/proc/${daemonPid}`).uid;
  } catch {
    return null;
  }
  const startTime = processStartTime(daemonPid);
  if (owner !== process.getuid?.() || startTime === null) return null;
  let child: ChildProcess;
  try {
    // fd 3 is closed by the agent once it is registered.
    child = spawn(PKTTYAGENT, ['--process', `${daemonPid},${startTime}`, '--notify-fd', '3'], {
      stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
      env: { ...POLKIT_ENV, ...(process.env['TERM'] ? { TERM: process.env['TERM'] } : {}) },
    });
  } catch {
    return null;
  }
  const stop = (): void => { if (child.exitCode === null) child.kill('SIGTERM'); };
  process.once('exit', stop);
  await new Promise<void>((resolve) => {
    const done = (): void => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, 3000);
    child.once('error', done);
    child.once('exit', done);
    child.stdio[3]?.once('close', done);
    (child.stdio[3] as NodeJS.ReadableStream | null | undefined)?.resume();
  });
  return { stop };
}

function writePolicy(owners: string[]): void {
  const text = polkitPolicy(owners);
  const temp = path.join(POLKIT_ACTIONS_DIR, `.sh.aquaman.policy.${process.pid}`);
  // A new file of its own, never through a link, then moved into place.
  const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
  try {
    fs.writeFileSync(fd, text);
    fs.fchmodSync(fd, 0o644);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, POLKIT_POLICY_FILE);
}

/** The owners in the installed file; [] when there is none. Throws for something that is not a plain file. */
function installedOwners(): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(POLKIT_POLICY_FILE);
  } catch {
    return [];
  }
  if (!stat.isFile()) throw new Error(`${POLKIT_POLICY_FILE} is not a plain file`);
  return policyOwners(fs.readFileSync(POLKIT_POLICY_FILE, 'utf-8'));
}

function userExists(name: string): boolean {
  return spawnSync('/usr/bin/id', ['-u', '--', name], { env: { ...POLKIT_ENV }, stdio: 'ignore' }).status === 0;
}

function fail(message: string, fix?: string): never {
  console.error(message);
  if (fix) console.error(`Fix: ${fix}`);
  process.exit(1);
}

/** The preconditions `install` and `uninstall` share. Returns the user the change is for. */
function rootStep(what: 'install' | 'uninstall', opts: { user?: string }): string {
  if (process.platform !== 'linux') fail('This is for Linux. On macOS approvals are asked in a system dialog and nothing has to be installed.');
  const user = opts.user ?? process.env['SUDO_USER'] ?? '';
  if (process.getuid?.() !== 0) {
    const name = opts.user ?? process.env['USER'] ?? '<your user name>';
    fail(
      `${POLKIT_POLICY_FILE} belongs to the system, so this needs root. Nothing was changed.`,
      `sudo ${process.execPath} ${process.argv[1]} polkit ${what} --user ${name}`,
    );
  }
  if (!isPolkitUserName(user) || user === 'root') fail('Say which user the approvals are for: --user <name> (not root).');
  if (!userExists(user)) fail(`There is no user "${user}" on this machine.`);
  let dir: fs.Stats | undefined;
  try {
    dir = fs.lstatSync(POLKIT_ACTIONS_DIR);
  } catch {
    dir = undefined;
  }
  if (!dir?.isDirectory() || dir.uid !== 0) fail(`${POLKIT_ACTIONS_DIR} is not there, so polkit is not installed.`, 'Install polkit with your package manager, then run this command again');
  return user;
}

export function registerPolkitCommands(program: Command): void {
  const polkit = program
    .command('polkit')
    .description('Linux: approval by your account password, asked by polkit. Needs one root step per machine and user');

  polkit
    .command('install')
    .description(`Write ${POLKIT_POLICY_FILE} so that aquaman's approvals ask for the user's password (run with sudo)`)
    .option('--user <name>', 'The user whose approvals these are (default: the user who ran sudo)')
    .action((opts: { user?: string }) => {
      const user = rootStep('install', opts);
      let owners: string[];
      try {
        owners = [...new Set([...installedOwners(), user])].sort();
        writePolicy(owners);
      } catch (err) {
        fail(`The policy file was not written: ${err instanceof Error ? err.message : String(err)}`);
      }
      console.log(`Written: ${POLKIT_POLICY_FILE}`);
      console.log(`Approvals by password are set up for: ${owners.join(', ')}`);
      console.log('\nWhat it does: when aquaman needs a person\'s approval (a reference, a route, a link, a service from services.yaml, the login item, an accepted audit log), polkit asks for that user\'s own password. No rule in the file grants anything without it, and it gives aquaman no root access.');
      console.log(`It defines ${Object.keys(POLKIT_ACTIONS).length} actions named sh.aquaman.*. Remove it with: sudo aquaman polkit uninstall --user ${user}`);
      console.log(`\nCheck as ${user}: aquaman polkit status`);
    });

  polkit
    .command('uninstall')
    .description('Take a user out of the policy file, and remove the file when no user is left (run with sudo)')
    .option('--user <name>', 'The user to take out (default: the user who ran sudo)')
    .action((opts: { user?: string }) => {
      const user = rootStep('uninstall', opts);
      try {
        const owners = installedOwners().filter((name) => name !== user);
        if (owners.length > 0) {
          writePolicy(owners);
          console.log(`Written: ${POLKIT_POLICY_FILE} (still set up for: ${owners.join(', ')})`);
        } else {
          fs.rmSync(POLKIT_POLICY_FILE, { force: true });
          console.log(`Removed: ${POLKIT_POLICY_FILE}`);
        }
      } catch (err) {
        fail(`The policy file was not changed: ${err instanceof Error ? err.message : String(err)}`);
      }
      console.log(`aquaman can no longer ask ${user} for an approval on this machine, so nothing new can be approved until it is installed again.`);
    });

  polkit
    .command('status')
    .description('Say whether approvals by password work for you on this machine. Asks polkit without raising a prompt')
    .option('--json', 'Print the result as JSON')
    .action(async (opts: { json?: boolean }) => {
      if (process.platform !== 'linux') {
        if (opts.json) console.log(JSON.stringify({ ready: true, platform: process.platform }));
        else console.log('Not used on this platform: approvals are asked in a system dialog.');
        return;
      }
      const status = await polkitStatus();
      if (opts.json) console.log(JSON.stringify(status));
      else if (status.ready) console.log('Ready: aquaman\'s approvals ask for your account password through polkit.');
      else {
        console.error(`Not ready: ${status.reason}.`);
        if (status.fix) console.error(`Fix: ${status.fix}`);
      }
      process.exitCode = status.ready ? 0 : 1;
    });
}
