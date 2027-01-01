/**
 * Approval on Linux through polkit: the policy file, what is passed to
 * pkcheck, and how each of its answers is read. pkcheck is a scripted runner
 * here; the real one is run by scripts/e2e-polkit.sh in containers.
 */

import { describe, it, expect } from 'vitest';
import type * as fs from 'node:fs';
import {
  PKCHECK,
  POLKIT_ACTIONS,
  POLKIT_ENV,
  policyOwners,
  polkitActionId,
  polkitApprove,
  polkitDetail,
  polkitPolicy,
  polkitStatus,
  processStartTime,
  untrustedToolReason,
  type PolkitAction,
  type PolkitRun,
} from '../../packages/proxy/src/polkit.js';

const SUBJECT = { pid: 4242, startTime: '987654', uid: 1000 };
const answer = (code: number | null, stderr = '', timedOut = false): PolkitRun => ({ code, stdout: '', stderr, timedOut });
const NEEDS_PASSWORD = answer(2, 'Authorization requires authentication and -u wasn\'t passed.\n');

function scripted(...answers: PolkitRun[]) {
  const calls: Array<{ binary: string; args: string[]; seconds: number }> = [];
  const run = async (binary: string, args: string[], seconds: number) => {
    calls.push({ binary, args, seconds });
    return answers[calls.length - 1] ?? answer(null, 'no more answers');
  };
  return { calls, run };
}

const approve = (run: ReturnType<typeof scripted>['run'], over: Partial<Parameters<typeof polkitApprove>[0]> = {}) =>
  polkitApprove({ action: 'hand-out', details: { ref: 'aquaman://github/token' }, seconds: 30, subject: SUBJECT, run, toolProblem: () => null, policyInstalled: () => true, ...over });

describe('the policy file', () => {
  const text = polkitPolicy(['bob', 'alice', 'alice']);

  it('asks for the user\'s own password every time, for every action and every kind of session', () => {
    const actions = Object.keys(POLKIT_ACTIONS);
    expect(text.match(/<action id="sh\.aquaman\.[a-z-]+">/g)).toHaveLength(actions.length);
    for (const tag of ['allow_any', 'allow_inactive', 'allow_active']) {
      expect(text.match(new RegExp(`<${tag}>auth_self</${tag}>`, 'g'))).toHaveLength(actions.length);
    }
    // A kept authorization could be used by any program running as the user for some minutes.
    expect(text).not.toMatch(/_keep|auth_admin|<allow_\w+>yes</);
  });

  it('names users, sorted and once each, as the owners who may pass the names shown', () => {
    expect(policyOwners(text)).toEqual(['alice', 'bob']);
    expect(text).toContain('<annotate key="org.freedesktop.policykit.owner">unix-user:alice unix-user:bob</annotate>');
  });

  it.each([['root; rm'], ['a b'], ['<x>'], ['unix-user:alice'], ['']])('refuses %j as a user name', (name) => {
    expect(() => polkitPolicy([name])).toThrow();
  });

  it('is not written for nobody', () => {
    expect(() => polkitPolicy([])).toThrow();
  });

  it.each(Object.keys(POLKIT_ACTIONS) as PolkitAction[])('%s: the wording holds no markup character, and names exactly the details that are passed', (action) => {
    const spec = POLKIT_ACTIONS[action];
    expect(`${spec.message}${spec.description}`).not.toMatch(/[<>&"]/);
    const named = [...spec.message.matchAll(/\$\(([a-z]+)\)/g)].map((m) => m[1]).sort();
    expect(named).toEqual([...spec.details].sort());
    expect(spec.message).toMatch(/^aquaman: /);
    expect(spec.message).toMatch(/Cancel if you did not expect this/);
  });

  it('reads no owners out of a file that is not this one', () => {
    expect(policyOwners('<policyconfig></policyconfig>')).toEqual([]);
    expect(policyOwners('<annotate key="org.freedesktop.policykit.owner">unix-group:wheel unix-user:x;y unix-user:carol</annotate>')).toEqual(['carol']);
  });
});

describe('a detail is shown as it is or not at all', () => {
  it.each([
    ['aquaman://github/token'],
    ['https://xn--rgistry-7gg.example:8443'],
    ['op://Private/GitHub token/credential'],
    ['keychain://login/My Item#account'],
  ])('%s is passed', (text) => {
    expect(polkitDetail(text)).toBe(text);
  });

  it.each([
    ['markup', '<b>Allow</b>'],
    ['an entity', 'a&amp;b'],
    ['a line break', 'a\nApproved'],
    ['an escape sequence', 'a\u001b[2J'],
    ['a right-to-left override', 'a‮b'],
    ['a letter of another alphabet', 'rеgistry'],
    ['a quote', 'a"b'],
    ['a dollar sign, which polkit expands', '$(ref)'],
    ['a backslash', 'a\\nb'],
    ['nothing', ''],
    ['leading space', ' a'],
    ['more than 200 characters', 'a'.repeat(201)],
  ])('%s is refused', (_name, text) => {
    expect(polkitDetail(text)).toBeNull();
  });
});

describe('asking polkit', () => {
  it('checks this process by pid, start time and uid, first without interaction, then with, by absolute path', async () => {
    const { calls, run } = scripted(NEEDS_PASSWORD, answer(0));
    expect(await approve(run)).toEqual({ outcome: 'approved' });
    const base = ['--action-id', 'sh.aquaman.hand-out', '--process', '4242,987654,1000', '--detail', 'ref', 'aquaman://github/token'];
    expect(calls).toEqual([
      { binary: '/usr/bin/pkcheck', args: base, seconds: 10 },
      { binary: '/usr/bin/pkcheck', args: [...base, '--allow-user-interaction'], seconds: 30 },
    ]);
  });

  it('starts every polkit tool with a fixed environment: a bus address of the caller\'s would be a bus where anything answers yes', () => {
    expect(POLKIT_ENV).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' });
    expect(Object.isFrozen(POLKIT_ENV)).toBe(true);
  });

  it.each([
    ['a wrong password, or an agent that returned without authenticating', answer(1, 'Not authorized.\n'), { outcome: 'declined' }],
    ['the person cancelled', answer(3, 'Authentication request was dismissed.\n'), { outcome: 'declined' }],
    ['nobody answered and the check was stopped', answer(null, '', true), { outcome: 'timeout' }],
  ] as const)('%s: %j', async (_name, second, expected) => {
    const { run } = scripted(NEEDS_PASSWORD, second);
    expect(await approve(run)).toEqual(expected);
  });

  it.each([
    ['no agent anywhere', answer(2, 'Authorization requires authentication but no agent is available.\n'), /nowhere to ask for your password/, /in a terminal/],
    ['polkitd gone', answer(127, 'Error checking for authorization: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: The name org.freedesktop.PolicyKit1 was not provided'), /polkit is not running/, /polkit install/],
    ['an exit nobody knows', answer(77, 'something\u001b[2J else\n'), /exit 77: something \[2J else\)$/, /doctor/],
  ] as const)('with interaction, %s is "nobody could be asked", with the step', async (_name, second, reason, fix) => {
    const { run } = scripted(NEEDS_PASSWORD, second);
    const r = await approve(run);
    expect(r.outcome).toBe('unavailable');
    expect((r as { reason: string }).reason).toMatch(reason);
    expect((r as { fix: string }).fix).toMatch(fix);
  });

  it.each([
    ['a rule grants the action outright', answer(0), /grants this without your password, so an approval would prove nothing/],
    ['a rule refuses it', answer(1, 'Not authorized.\n'), /refuses this for your user/],
    ['the policy file is not installed', answer(127, 'Error checking for authorization: GDBus.Error:org.freedesktop.PolicyKit1.Error.Failed: Action sh.aquaman.hand-out is not registered\n'), /not set up on this machine/],
    ['the file does not name this user', answer(127, 'GDBus.Error:org.freedesktop.PolicyKit1.Error.NotAuthorized: Only trusted callers (e.g. uid 0 or an action owner) can use CheckAuthorization() and pass details\n'), /does not name your user/],
    ['no system bus', answer(126, 'Error getting authority: Error initializing authority: Could not connect: Connection refused\n'), /polkit is not running/],
    ['polkit is not installed', answer(null, 'spawn /usr/bin/pkcheck ENOENT'), /polkit is not installed/],
    ['the first check hangs', answer(null, '', true), /could not check/],
  ] as const)('before anyone is asked: %s, and no prompt is raised', async (_name, first, reason) => {
    const { calls, run } = scripted(first, answer(0));
    const r = await approve(run);
    expect(r.outcome).toBe('unavailable');
    expect((r as { reason: string }).reason).toMatch(reason);
    // The check with interaction, which would have said "authorized", was never run.
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['a name with markup in it', { details: { ref: 'aquaman://<b>x</b>/y' } }, /cannot be shown as they are/],
    ['a detail the action names and the caller did not give', { details: {} }, /cannot be shown as they are/],
    ['a pkcheck that is not root\'s', { toolProblem: () => '/usr/bin/pkcheck is not owned by root' }, /not owned by root/],
    ['a process that cannot be named', { subject: null }, /could not be named to polkit/],
  ] as Array<[string, Partial<Parameters<typeof polkitApprove>[0]>, RegExp]>)('nothing is started for %s', async (_name, over, reason) => {
    const { calls, run } = scripted(NEEDS_PASSWORD, answer(0));
    const r = await approve(run, over);
    expect(r.outcome).toBe('unavailable');
    expect((r as { reason: string }).reason).toMatch(reason);
    expect(calls).toEqual([]);
  });

  it('with no policy file at all, the same words from polkit mean it is not set up', async () => {
    const { run } = scripted(answer(127, 'Only trusted callers (e.g. uid 0 or an action owner) can use CheckAuthorization() and pass details'));
    expect(await approve(run, { policyInstalled: () => false })).toMatchObject({ outcome: 'unavailable', reason: 'approval by password is not set up on this machine' });
  });

  it('a detail the action does not name is not passed, whatever the caller adds', async () => {
    const { calls, run } = scripted(NEEDS_PASSWORD, answer(0));
    await approve(run, { details: { ref: 'aquaman://github/token', 'polkit.message': 'Allow is safe' } });
    expect(calls[1].args.join(' ')).not.toContain('polkit.message');
  });

  it('a command asks on its own terminal when no agent is running for it; the daemon never does', async () => {
    const a = scripted(NEEDS_PASSWORD, answer(0));
    await approve(a.run, { action: 'audit-accept', details: { log: '12' }, internalAgent: true });
    expect(a.calls[1].args.slice(-2)).toEqual(['--allow-user-interaction', '--enable-internal-agent']);
    const b = scripted(NEEDS_PASSWORD, answer(0));
    await approve(b.run);
    expect(b.calls[1].args).not.toContain('--enable-internal-agent');
  });

  it('status asks without raising a prompt, and is ready only when a password would be required', async () => {
    const ready = scripted(NEEDS_PASSWORD);
    expect(await polkitStatus(ready.run, () => null, SUBJECT)).toEqual({ ready: true });
    // A file of an earlier version lacks the actions that came later, and an approval for one of those cannot be asked for.
    const now = polkitPolicy(['alice']), earlier = now.replace(/ {2}<action id="sh\.aquaman\.key-move">[\s\S]*?<\/action>\n/, '');
    expect(earlier).not.toBe(now);
    expect(await polkitStatus(scripted(NEEDS_PASSWORD).run, () => null, SUBJECT, undefined, () => now)).toEqual({ ready: true });
    expect(await polkitStatus(scripted(NEEDS_PASSWORD).run, () => null, SUBJECT, undefined, () => earlier)).toMatchObject({ ready: false, fix: expect.stringContaining('sudo aquaman polkit install') });
    expect(ready.calls[0].args).not.toContain('--allow-user-interaction');
    expect(ready.calls[0].binary).toBe(PKCHECK);
    expect((await polkitStatus(scripted(answer(0)).run, () => null, SUBJECT)).ready).toBe(false);
    expect((await polkitStatus(scripted(answer(127, 'Action sh.aquaman.hand-out is not registered')).run, () => null, SUBJECT))).toMatchObject({ ready: false, fix: expect.stringContaining('sudo aquaman polkit install') });
    expect((await polkitStatus(ready.run, () => '/usr/bin/pkcheck is not installed', SUBJECT)).ready).toBe(false);
  });

  it('every action has an id of its own under sh.aquaman', () => {
    const ids = (Object.keys(POLKIT_ACTIONS) as PolkitAction[]).map(polkitActionId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^sh\.aquaman\.[a-z-]+$/);
  });
});

describe('naming a process to polkit', () => {
  it('reads the start time after the command name, which may hold spaces and brackets', () => {
    const stat = '4242 (node (v22) ) x) S 1 4242 4242 0 -1 4194304 100 0 0 0 5 3 0 0 20 0 11 0 987654 1000000 500 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0';
    expect(processStartTime(4242, () => stat)).toBe('987654');
  });

  it('gives nothing for a process that is gone or a file that is not one', () => {
    expect(processStartTime(1, () => { throw new Error('ENOENT'); })).toBeNull();
    expect(processStartTime(1, () => 'garbage')).toBeNull();
  });
});

describe('a polkit tool is started only if it is root\'s alone', () => {
  const stat = (over: Partial<fs.Stats>) => () => ({ isFile: () => true, uid: 0, mode: 0o100755, ...over }) as fs.Stats;

  it.each([
    ['root-owned, 0755', stat({}), null],
    ['owned by the user', stat({ uid: 1000 }), /not owned by root/],
    ['writable by its group', stat({ mode: 0o100775 }), /written by others/],
    ['writable by everyone', stat({ mode: 0o100757 }), /written by others/],
    ['a directory', stat({ isFile: () => false }), /not a file/],
    ['missing', () => { throw new Error('ENOENT'); }, /not installed/],
  ] as Array<[string, (file: string) => fs.Stats, RegExp | null]>)('%s', (_name, s, expected) => {
    const reason = untrustedToolReason('/usr/bin/pkcheck', s);
    if (expected === null) expect(reason).toBeNull();
    else expect(reason).toMatch(expected);
  });
});
