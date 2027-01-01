/**
 * The native credential dialog (`packages/proxy/src/credential-prompt.ts`).
 *
 * No dialog is ever shown here: `node:child_process` is mocked, so every
 * spawn is captured and its result scripted. What is asserted is what the
 * daemon would have run: the helper's absolute path, the exact argument list
 * (the message as an argument, never as script text), the fixed environment,
 * and how each exit is read (value, cancel, timeout, no dialog).
 */

import { polkitDetail } from '../../packages/proxy/src/polkit.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  existing: new Set<string>(),
}));

vi.mock('node:child_process', () => ({ spawn: h.spawn }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, existsSync: (p: string) => h.existing.has(String(p)) };
});

import {
  createNativePrompter,
  clampPromptTimeout,
  displayText,
  promptMessage,
  PROMPT_TIMEOUT_SECONDS,
  PROMPT_TIMEOUT_MIN_SECONDS,
  PROMPT_TIMEOUT_MAX_SECONDS,
  auditAcceptMessage,
  serviceMessage,
  loginItemMessage,
  loginItemCommand,
  LOGIN_ITEM_MESSAGE,
  projectKeyMessage,
  vaultMessage,
  agentMessage,
  polkitPrompter,
} from '../../packages/proxy/src/credential-prompt.js';
import type { PolkitCheckOptions, PolkitOutcome } from '../../packages/proxy/src/polkit.js';

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
}

interface Script {
  code?: number | null;
  stdout?: string | string[];
  stderr?: string | string[];
  /** Emit `error` instead of `close` (the helper could not be started). */
  error?: Error;
  /** Never finish on its own; the test drives the child. */
  hang?: boolean;
}

let children: FakeChild[] = [];

function script(s: Script): void {
  h.spawn.mockImplementationOnce(() => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    children.push(child);
    if (!s.hang) {
      setImmediate(() => {
        if (s.error) { child.emit('error', s.error); return; }
        for (const c of [s.stdout ?? []].flat()) child.stdout.write(c);
        for (const c of [s.stderr ?? []].flat()) child.stderr.write(c);
        // Let the stream deliver its data before the process "closes".
        setImmediate(() => child.emit('close', s.code ?? 0));
      });
    }
    return child;
  });
}

function lastSpawn(): { binary: string; args: string[]; options: { stdio: unknown; env: Record<string, string> } } {
  const call = h.spawn.mock.calls[h.spawn.mock.calls.length - 1]!;
  return { binary: call[0], args: call[1], options: call[2] };
}

const DISPLAY_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG'];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  h.spawn.mockReset();
  h.existing.clear();
  children = [];
  for (const name of DISPLAY_VARS) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  vi.useRealTimers();
  for (const name of DISPLAY_VARS) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

const REQ = { service: 'github', key: 'token', project: '/work/app' };

describe('clampPromptTimeout', () => {
  it('uses the default for anything that is not a finite number', () => {
    for (const v of [undefined, null, '120', NaN, Infinity, -Infinity, {}, true]) {
      expect(clampPromptTimeout(v)).toBe(PROMPT_TIMEOUT_SECONDS);
    }
  });

  it('holds a number inside the allowed range and rounds it', () => {
    expect(clampPromptTimeout(1)).toBe(PROMPT_TIMEOUT_MIN_SECONDS);
    expect(clampPromptTimeout(-5)).toBe(PROMPT_TIMEOUT_MIN_SECONDS);
    expect(clampPromptTimeout(100000)).toBe(PROMPT_TIMEOUT_MAX_SECONDS);
    expect(clampPromptTimeout(45.4)).toBe(45);
    expect(clampPromptTimeout(45.6)).toBe(46);
    expect(clampPromptTimeout(PROMPT_TIMEOUT_MIN_SECONDS)).toBe(10);
    expect(clampPromptTimeout(PROMPT_TIMEOUT_MAX_SECONDS)).toBe(600);
  });
});

describe('displayText', () => {
  it('turns newlines, tabs and other control characters into single spaces', () => {
    expect(displayText('a\nb\r\nc\td\u0000e\u001bf')).toBe('a b c d e f');
  });

  it('removes bidirectional overrides and other format characters', () => {
    expect(displayText('safe‮evil⁦x⁩​z')).toBe('safe evil x z');
  });

  it('removes the Unicode line and paragraph separators', () => {
    expect(displayText('one two three')).toBe('one two three');
  });

  it('turns a backslash into a slash, so no helper reads an escape', () => {
    expect(displayText('a\\nb \\" c')).toBe('a/nb /" c');
  });

  it('collapses runs of space and trims', () => {
    expect(displayText('   a    b   c   ')).toBe('a b c');
  });

  it('cuts to the limit with an ellipsis and leaves shorter text alone', () => {
    expect(displayText('x'.repeat(120))).toBe('x'.repeat(120));
    const cut = displayText('x'.repeat(121));
    expect(cut).toHaveLength(120);
    expect(cut).toBe(`${'x'.repeat(119)}…`);
    expect(displayText('abcdefghij', 5)).toBe('abcd…');
  });
});

describe('promptMessage', () => {
  it('puts the caller-reported line last, after aquaman\'s own wording', () => {
    const lines = promptMessage(REQ, 'value').split('\n');
    expect(lines[0]).toBe('An agent is asking aquaman for a credential that is not in your vault.');
    expect(lines).toContain('Credential: github/token');
    expect(lines).toContain('aquaman never asks for your login, Apple ID or password-manager password.');
    expect(lines[lines.length - 1]).toBe('Requested from (as the caller reports it): /work/app');
    expect(lines.indexOf('aquaman never asks for your login, Apple ID or password-manager password.')).toBeLessThan(lines.length - 1);
  });

  it('has different wording for approval, and no project line without a project', () => {
    const msg = promptMessage({ service: 'github', key: 'token' }, 'approval');
    const lines = msg.split('\n');
    expect(lines[0]).toBe('An agent is asking to use a credential that is already in your vault.');
    expect(msg).toContain('Deny if you did not expect this.');
    expect(msg).not.toContain('Requested from');
    expect(lines[lines.length - 1]).toBe('aquaman never asks for your login, Apple ID or password-manager password.');
  });

  it('keeps a hostile project string on one line', () => {
    const msg = promptMessage({ service: 'github', key: 'token', project: 'x\n\nApple ID password required:‮\\n' }, 'value');
    const lines = msg.split('\n');
    // Seven fixed lines, a blank, and exactly one caller line.
    expect(lines).toHaveLength(9);
    expect(lines[8]).toBe('Requested from (as the caller reports it): x Apple ID password required: /n');
  });

  it('keeps a hostile service and key on the credential line, capped at 140 characters', () => {
    const msg = promptMessage({ service: 'git\nhub', key: `k ${'y'.repeat(300)}` }, 'value');
    const lines = msg.split('\n');
    expect(lines).toHaveLength(7);
    const credential = lines[2]!;
    expect(credential.startsWith('Credential: git hub/k yyy')).toBe(true);
    expect(credential.length).toBe('Credential: '.length + 140);
    expect(credential.endsWith('…')).toBe(true);
  });
});

describe('createNativePrompter: choosing the mechanism', () => {
  it('answers unavailable on a platform with no dialog support, without starting anything', async () => {
    const p = createNativePrompter('win32');
    expect(await p.askValue(REQ)).toEqual({ outcome: 'unavailable', reason: 'no dialog support on win32' });
    expect(await p.askApproval(REQ)).toEqual({ outcome: 'unavailable', reason: 'no dialog support on win32' });
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('answers unavailable on macOS when osascript is missing', async () => {
    const p = createNativePrompter('darwin');
    expect(await p.askValue(REQ)).toEqual({ outcome: 'unavailable', reason: 'osascript is missing' });
    expect(await p.askApproval(REQ)).toEqual({ outcome: 'unavailable', reason: 'osascript is missing' });
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('on Linux without a desktop session an approval still goes to polkit, and only a new value has nowhere to be typed', async () => {
    h.existing.add('/usr/bin/zenity');
    const asked: PolkitCheckOptions[] = [];
    const p = createNativePrompter('linux', 90, async (o) => { asked.push(o); return { outcome: 'approved' }; });
    expect(await p.askValue(REQ)).toEqual({ outcome: 'unavailable', reason: 'a new value cannot be typed into a dialog here (no desktop session with zenity)' });
    expect(await p.askApproval(REQ)).toEqual({ outcome: 'approved' });
    expect(asked.map((o) => o.action)).toEqual(['hand-out']);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('on Linux with a desktop session but no zenity a new value has nowhere to be typed', async () => {
    process.env['DISPLAY'] = ':0';
    const p = createNativePrompter('linux', 90, async () => ({ outcome: 'approved' }));
    expect((await p.askValue(REQ)).outcome).toBe('unavailable');
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('takes zenity from /usr/bin only: not from /usr/local/bin, which need not be root\'s, and never from PATH', async () => {
    process.env['WAYLAND_DISPLAY'] = 'wayland-0';
    h.existing.add('/usr/local/bin/zenity');
    expect((await createNativePrompter('linux', 90, async () => ({ outcome: 'approved' })).askValue(REQ)).outcome).toBe('unavailable');
    expect(h.spawn).not.toHaveBeenCalled();

    h.existing.add('/usr/bin/zenity');
    script({ code: 0, stdout: 'v\n' });
    await createNativePrompter('linux', 90, async () => ({ outcome: 'approved' })).askValue(REQ);
    expect(lastSpawn().binary).toBe('/usr/bin/zenity');
  });
});

describe('macOS: osascript', () => {
  beforeEach(() => { h.existing.add('/usr/bin/osascript'); });

  it('asks for a value with the message as the last argument, never inside the script', async () => {
    script({ code: 0, stdout: 'ghp_secret\n' });
    const req = { service: 'github', key: 'token', project: '" & (do shell script "id") & "' };
    const result = await createNativePrompter('darwin').askValue(req);
    expect(result).toEqual({ outcome: 'entered', value: 'ghp_secret' });

    const { binary, args, options } = lastSpawn();
    expect(binary).toBe('/usr/bin/osascript');
    expect(args).toEqual([
      '-e', 'on run argv',
      '-e', `set r to display dialog (item 1 of argv) default answer "" with hidden answer buttons {"Cancel", "Store in vault"} default button "Store in vault" with title "aquaman" giving up after ${PROMPT_TIMEOUT_SECONDS}`,
      '-e', 'if gave up of r then error "aquaman-timeout" number 9001',
      '-e', 'return text returned of r',
      '-e', 'end run',
      promptMessage(req, 'value'),
    ]);
    // Caller text appears in exactly one place: the trailing argument.
    const scriptLines = args.slice(0, -1);
    expect(scriptLines.join('\n')).not.toContain('do shell script');
    expect(args[args.length - 1]).toContain('do shell script');
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('runs the helper with a fixed environment, not the daemon\'s', async () => {
    process.env['DISPLAY'] = ':9';
    script({ code: 0, stdout: 'v\n' });
    await createNativePrompter('darwin').askValue(REQ);
    expect(lastSpawn().options.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' });

    process.env['LANG'] = 'de_DE.UTF-8';
    script({ code: 0, stdout: 'v\n' });
    await createNativePrompter('darwin').askValue(REQ);
    expect(lastSpawn().options.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'de_DE.UTF-8' });
  });

  it('asks for approval with Deny as the default button', async () => {
    script({ code: 0, stdout: 'Allow\n' });
    const result = await createNativePrompter('darwin', 30).askApproval(REQ);
    expect(result).toEqual({ outcome: 'approved' });
    expect(lastSpawn().args).toEqual([
      '-e', 'on run argv',
      '-e', 'set r to display dialog (item 1 of argv) buttons {"Deny", "Allow"} default button "Deny" with title "aquaman" giving up after 30',
      '-e', 'if gave up of r then error "aquaman-timeout" number 9001',
      '-e', 'return button returned of r',
      '-e', 'end run',
      promptMessage(REQ, 'approval'),
    ]);
  });

  it('reads any button other than Allow as declined', async () => {
    script({ code: 0, stdout: 'Deny\n' });
    expect(await createNativePrompter('darwin').askApproval(REQ)).toEqual({ outcome: 'declined' });
    script({ code: 0, stdout: '' });
    expect(await createNativePrompter('darwin').askApproval(REQ)).toEqual({ outcome: 'declined' });
  });

  it('uses the request\'s own timeout over the prompter default', async () => {
    script({ code: 0, stdout: 'v\n' });
    await createNativePrompter('darwin', 30).askValue({ ...REQ, timeoutSeconds: 12 });
    expect(lastSpawn().args[3]).toContain('giving up after 12');
    script({ code: 0, stdout: 'Allow\n' });
    await createNativePrompter('darwin', 30).askApproval({ ...REQ, timeoutSeconds: 13 });
    expect(lastSpawn().args[3]).toContain('giving up after 13');
  });

  it('strips exactly one trailing newline from the value and keeps the rest', async () => {
    script({ code: 0, stdout: ['  two\n', 'lines \n\n'] });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({ outcome: 'entered', value: '  two\nlines \n' });
    script({ code: 0, stdout: 'no-newline' });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({ outcome: 'entered', value: 'no-newline' });
  });

  it('reads an empty value as declined, not as a credential', async () => {
    script({ code: 0, stdout: '\n' });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({ outcome: 'declined' });
    script({ code: 0, stdout: '' });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({ outcome: 'declined' });
  });

  it('refuses a value larger than 64 KiB', async () => {
    // Multi-byte characters: under the character cap that stops collection, over the byte cap.
    script({ code: 0, stdout: `${'é'.repeat(40 * 1024)}\n` });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({
      outcome: 'unavailable',
      reason: 'the value entered is too large',
    });
  });

  it('stops collecting output once past the cap', async () => {
    const chunk = 'a'.repeat(40 * 1024);
    script({ code: 0, stdout: [chunk, chunk, chunk, chunk] });
    const result = await createNativePrompter('darwin').askValue(REQ);
    // Two chunks pass the cap; the third and fourth are dropped, and the result is refused as too large.
    expect(result).toEqual({ outcome: 'unavailable', reason: 'the value entered is too large' });
  });

  it('reads error 9001 as a timeout, for both dialogs', async () => {
    const stderr = '36:171: execution error: aquaman-timeout (9001)\n';
    script({ code: 1, stderr });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({ outcome: 'timeout' });
    script({ code: 1, stderr });
    expect(await createNativePrompter('darwin').askApproval(REQ)).toEqual({ outcome: 'timeout' });
  });

  it('reads error -128 (Cancel) as declined', async () => {
    script({ code: 1, stderr: 'execution error: User canceled. (-128)\n' });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({ outcome: 'declined' });
  });

  it('reads any other failure as no dialog, and never as a value', async () => {
    script({ code: 1, stdout: 'leftover\n', stderr: 'execution error: No user interaction allowed. (-1713)\n' });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({
      outcome: 'unavailable',
      reason: 'could not show a dialog (no desktop session for the daemon?)',
    });
    script({ code: 1, stdout: 'Allow\n', stderr: 'boom' });
    expect(await createNativePrompter('darwin').askApproval(REQ)).toEqual({
      outcome: 'unavailable',
      reason: 'could not show a dialog (no desktop session for the daemon?)',
    });
  });

  it('keeps only a bounded amount of stderr', async () => {
    // The timeout marker arrives after the cap, so it is not seen.
    script({ code: 1, stderr: ['x'.repeat(5000), ' (9001)'] });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({
      outcome: 'unavailable',
      reason: 'could not show a dialog (no desktop session for the daemon?)',
    });
  });

  it('answers unavailable when the helper cannot be started', async () => {
    script({ error: new Error('spawn /usr/bin/osascript EACCES') });
    expect(await createNativePrompter('darwin').askValue(REQ)).toEqual({
      outcome: 'unavailable',
      reason: 'could not show a dialog (no desktop session for the daemon?)',
    });
  });

  it('kills a helper that hangs 15 seconds past its own timeout', async () => {
    vi.useFakeTimers();
    script({ hang: true });
    const pending = createNativePrompter('darwin', 20).askValue(REQ);
    const child = children[0]!;
    await vi.advanceTimersByTimeAsync(34_999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null);
    expect(await pending).toEqual({
      outcome: 'unavailable',
      reason: 'could not show a dialog (no desktop session for the daemon?)',
    });
  });

  it('does not kill a helper that finished in time', async () => {
    vi.useFakeTimers();
    script({ hang: true });
    const pending = createNativePrompter('darwin', 20).askApproval(REQ);
    const child = children[0]!;
    child.stdout.write('Allow\n');
    await vi.advanceTimersByTimeAsync(1);
    child.emit('close', 0);
    expect(await pending).toEqual({ outcome: 'approved' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(child.kill).not.toHaveBeenCalled();
  });
});

describe('Linux: a value is typed into zenity, and every approval is polkit\'s', () => {
  let asked: PolkitCheckOptions[];
  let answer: PolkitOutcome;
  const linux = (seconds?: number) => createNativePrompter('linux', seconds, async (o) => { asked.push(o); return answer; });

  beforeEach(() => {
    h.existing.add('/usr/bin/zenity');
    process.env['DISPLAY'] = ':0';
    asked = [];
    answer = { outcome: 'approved' };
  });

  it('asks for a value with a hidden entry and doubled underscores in the text, then for the password', async () => {
    script({ code: 0, stdout: 'sk_live_1\n' });
    const req = { service: 'stripe', key: 'api_key', project: '/home/u/my_app' };
    const result = await linux().askValue(req);
    expect(result).toEqual({ outcome: 'entered', value: 'sk_live_1' });

    const { binary, args, options } = lastSpawn();
    expect(binary).toBe('/usr/bin/zenity');
    expect(args).toEqual([
      '--entry',
      '--hide-text',
      '--title=aquaman',
      `--timeout=${PROMPT_TIMEOUT_SECONDS}`,
      `--text=${promptMessage(req, 'value', true).replace(/_/g, '__')}`,
    ]);
    expect(args[4]).toContain('Credential: stripe/api__key');
    expect(args[4]).toContain('/home/u/my__app');
    expect(args[4]).not.toMatch(/(^|[^_])_([^_]|$)/);
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    expect(asked).toEqual([{ action: 'hand-out', details: { ref: 'aquaman://stripe/api_key' }, seconds: PROMPT_TIMEOUT_SECONDS, internalAgent: false }]);
  });

  it('the box says a password prompt follows, and does not say aquaman never asks for one', async () => {
    script({ code: 0, stdout: 'v\n' });
    await linux().askValue(REQ);
    const text = lastSpawn().args[4]!;
    expect(text).toContain('your system asks for your account password to confirm');
    expect(text).not.toContain('never asks for your login');
    // The macOS dialogs, where nothing follows, keep the sentence.
    expect(promptMessage(REQ, 'value')).toContain('aquaman never asks for your login');
  });

  it.each([
    ['the password was wrong or the prompt cancelled', { outcome: 'declined' }],
    ['nobody answered the password prompt', { outcome: 'timeout' }],
    ['polkit is not set up', { outcome: 'unavailable', reason: 'approval by password is not set up on this machine', fix: 'x' }],
  ] as Array<[string, PolkitOutcome]>)('a typed value is not returned when %s', async (_name, outcome) => {
    script({ code: 0, stdout: 'typed-on-some-display\n' });
    answer = outcome;
    const result = await linux().askValue(REQ);
    expect(result).toEqual(outcome);
    expect(JSON.stringify(result)).not.toContain('typed-on-some-display');
  });

  it('a value box that was denied or timed out asks polkit nothing', async () => {
    script({ code: 1 });
    expect(await linux().askValue(REQ)).toEqual({ outcome: 'declined' });
    script({ code: 5 });
    expect(await linux().askValue(REQ)).toEqual({ outcome: 'timeout' });
    script({ code: 0, stdout: '\n' });
    expect(await linux().askValue(REQ)).toEqual({ outcome: 'declined' });
    expect(asked).toEqual([]);
  });

  it('a backslash escape in caller text cannot become a newline in the entry dialog', async () => {
    script({ code: 0, stdout: 'v\n' });
    await linux().askValue({ service: 'github', key: 'token', project: 'a\\nType your password' });
    const text = lastSpawn().args[4]!;
    expect(text).not.toContain('\\');
    expect(text.endsWith('Requested from (as the caller reports it): a/nType your password')).toBe(true);
  });

  it('an approval starts no dialog of aquaman\'s own: it is the polkit action for what is decided, with the names as details', async () => {
    const p = linux(40);
    expect(await p.askApproval({ service: 'stripe', key: 'api_key', project: '<b>bold</b>' })).toEqual({ outcome: 'approved' });
    await p.askApproval({ service: 'stripe', key: 'api_key', routed: true, timeoutSeconds: 14 });
    await p.askApproval({ service: 'github', key: 'token', from: 'op://Private/GitHub/token' });
    await p.askApproval({ service: 'github', key: 'token', from: 'op://Private/GitHub/token', routed: true });
    await p.askApproval({ service: 'github', key: 'token', from: 'op://Private/GitHub/token', linkOnly: true });
    await p.askLoginItem({ unit: { node: '/usr/bin/node', cli: '/usr/lib/node_modules/aquaman-proxy/dist/cli/index.js' } });
    await p.askService({ service: 'npm', upstream: 'https://registry.example.com' });
    await p.askService({ service: 'acme', upstream: 'https://api.example.com', tokenUrl: 'https://login.example.com' });
    await p.askAuditAccept({ entries: 7 });
    expect(h.spawn).not.toHaveBeenCalled();
    expect(asked.map((o) => [o.action, o.details, o.seconds])).toEqual([
      ['hand-out', { ref: 'aquaman://stripe/api_key' }, 40],
      ['route', { ref: 'aquaman://stripe/api_key' }, 14],
      ['link', { ref: 'aquaman://github/token', item: 'op://Private/GitHub/token' }, 40],
      ['link-route', { ref: 'aquaman://github/token', item: 'op://Private/GitHub/token' }, 40],
      ['link-only', { ref: 'aquaman://github/token', item: 'op://Private/GitHub/token' }, 40],
      ['login-item', { run: '/usr/bin/node /usr/lib/node_modules/aquaman-proxy/dist/cli/index.js daemon', config: 'default' }, 40],
      ['service', { service: 'npm', to: 'https://registry.example.com' }, 40],
      ['service-oauth', { service: 'acme', to: 'https://api.example.com', token: 'https://login.example.com' }, 40],
      ['audit-accept', { log: '7' }, 40],
    ]);
    // What the caller reports about itself is in no detail.
    expect(JSON.stringify(asked)).not.toContain('bold');
  });

  it.each([
    [{ outcome: 'declined' }],
    [{ outcome: 'timeout' }],
    [{ outcome: 'unavailable', reason: 'polkit is not running on this machine', fix: 'Install and start polkit' }],
  ] as Array<[PolkitOutcome]>)('what polkit answered is the answer: %j', async (outcome) => {
    answer = outcome;
    expect(await linux().askApproval(REQ)).toEqual(outcome);
  });

  it('passes only the desktop-session variables that are set to the value box, on top of the fixed environment', async () => {
    process.env['XAUTHORITY'] = '/run/user/1000/xauth';
    process.env['XDG_RUNTIME_DIR'] = '/run/user/1000';
    process.env['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=/run/user/1000/bus';
    script({ code: 0, stdout: 'v\n' });
    await linux().askValue(REQ);
    expect(lastSpawn().options.env).toEqual({
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      DISPLAY: ':0',
      XAUTHORITY: '/run/user/1000/xauth',
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    });
  });

  it('uses the request\'s own timeout over the prompter default', async () => {
    script({ code: 0, stdout: 'v\n' });
    await linux(40).askValue({ ...REQ, timeoutSeconds: 11 });
    expect(lastSpawn().args).toContain('--timeout=11');
    expect(asked[0].seconds).toBe(11);
  });

  it('reads any other exit of the value box, or one that cannot start, as no dialog', async () => {
    script({ code: 255, stdout: 'leftover\n', stderr: 'Gtk-WARNING: cannot open display' });
    expect(await linux().askValue(REQ)).toEqual({ outcome: 'unavailable', reason: 'could not show a dialog' });
    script({ error: new Error('spawn ENOENT') });
    expect(await linux().askValue(REQ)).toEqual({ outcome: 'unavailable', reason: 'could not show a dialog' });
  });
});

describe('the three other dialogs: their text, and the macOS prompter showing it', () => {
  const UNIT = { node: '/opt/node/bin/node', cli: '/opt/aquaman/cli/index.js' };

  it('audit accept names the number of entries, and "unknown" for a number that is not one', () => {
    expect(auditAcceptMessage({ entries: 42 })).toContain('42');
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(auditAcceptMessage({ entries: bad })).toContain('unknown');
    }
    expect(auditAcceptMessage({ entries: 42 }).split('\n')[0]).toBe('A command is asking aquaman to accept its audit log as it is now.');
  });

  it('a service approval names the service and where credentials go, after aquaman\'s own wording', () => {
    const text = serviceMessage({ service: 'acme', upstream: 'https://api.acme.example', tokenUrl: 'https://login.acme.example' });
    const lines = text.split('\n');
    expect(lines[0]).toBe('A command is asking aquaman to send credentials to a service that is not built into aquaman.');
    expect(text).toContain('acme');
    expect(text).toContain('https://api.acme.example');
    expect(text).toContain('https://login.acme.example');
    expect(serviceMessage({ service: 'acme', upstream: 'https://api.acme.example' })).not.toContain('login.acme.example');
  });

  it('a login item names what will run and the config directory, or is the fixed text alone', () => {
    expect(loginItemCommand(UNIT)).toBe('/opt/node/bin/node /opt/aquaman/cli/index.js daemon');
    expect(loginItemMessage({})).toBe(LOGIN_ITEM_MESSAGE);
    const byDefault = loginItemMessage({ unit: UNIT });
    expect(byDefault).toContain('It will run: /opt/node/bin/node /opt/aquaman/cli/index.js daemon');
    expect(byDefault).toContain('Config directory: the default (~/.aquaman)');
    expect(loginItemMessage({ unit: { ...UNIT, configDir: '/srv/aq' } })).toContain('Config directory: /srv/aq');
    expect(byDefault.split('\n')[0]).toBe(LOGIN_ITEM_MESSAGE.split('\n')[0]);
  });

  it('the macOS prompter shows each of them with Deny as the default, and reads Allow, any other button and a failure', async () => {
    h.existing.add('/usr/bin/osascript');
    const p = createNativePrompter('darwin', 30);
    const cases: Array<[() => Promise<{ outcome: string }>, string]> = [
      [() => p.askLoginItem!({ unit: UNIT }), loginItemMessage({ unit: UNIT })],
      [() => p.askService!({ service: 'acme', upstream: 'https://api.acme.example' }), serviceMessage({ service: 'acme', upstream: 'https://api.acme.example' })],
      [() => p.askAuditAccept!({ entries: 7 }), auditAcceptMessage({ entries: 7 })],
    ];
    for (const [ask, message] of cases) {
      script({ code: 0, stdout: 'Allow\n' });
      expect(await ask()).toEqual({ outcome: 'approved' });
      const args = lastSpawn().args;
      expect(args[args.length - 1]).toBe(message);
      expect(args.join(' ')).toContain('default button "Deny"');
      script({ code: 0, stdout: 'Deny\n' });
      expect(await ask()).toEqual({ outcome: 'declined' });
      script({ code: 1, stderr: 'execution error: aquaman-timeout (9001)' });
      expect((await ask()).outcome).toBe('timeout');
    }
  });
});

describe('keys in files, vaults and agents', () => {
  const ITEM = { name: 'OPENAI_API_KEY', file: '/work/app/.env', project: 'app', service: 'openai' };
  const OTHER = { ...ITEM, name: 'STRIPE_SECRET_KEY', service: 'stripe' };

  const windows = [
    ['a key is moved', 'askProjectKey', { action: 'move', items: [ITEM] }, 'Move', projectKeyMessage],
    ['a key is written back', 'askProjectKey', { action: 'restore', items: [ITEM] }, 'Write back', projectKeyMessage],
    ['a vault is added', 'askVault', { action: 'add', vault: 'Bitwarden' }, 'Allow', vaultMessage],
    ['new keys go to a vault', 'askVault', { action: 'use', vault: 'Bitwarden' }, 'Allow', vaultMessage],
    ['new keys go to a place in a vault', 'askVault', { action: 'place', vault: '1Password', to: { word: 'vault', folder: 'Work', id: 'w1' }, from: 'aquaman' }, 'Allow', vaultMessage],
    ['an agent gets its access back', 'askAgent', { agent: 'Hermes' }, 'Allow', agentMessage],
  ] as const;

  it.each(windows)('macOS, %s: only the button for it is a yes', async (_what, method, request, yes, message) => {
    const ask = () => (createNativePrompter('darwin')[method] as (r: unknown) => Promise<unknown>)(request);
    h.existing.add('/usr/bin/osascript');
    script({ stdout: `${yes}\n` });
    expect(await ask()).toEqual({ outcome: 'approved' });
    const { binary, args } = lastSpawn();
    expect(binary).toBe('/usr/bin/osascript');
    expect(args.at(-1)).toBe((message as (r: unknown) => string)(request));
    expect(args.slice(0, -1).join('\n')).not.toContain('Bitwarden');
    script({ stdout: 'Cancel\n' });
    expect(await ask()).toEqual({ outcome: 'declined' });
    script({ code: 1, stderr: 'execution error: User canceled. (-128)' });
    expect(await ask()).toEqual({ outcome: 'declined' });
  });

  it('macOS: a replaced key is typed into the window, and Cancel gives none', async () => {
    h.existing.add('/usr/bin/osascript');
    const prompter = createNativePrompter('darwin');
    script({ stdout: 'new-value\n' });
    expect(await prompter.askProjectKey({ action: 'replace', items: [ITEM] })).toEqual({ outcome: 'entered', value: 'new-value' });
    script({ code: 1, stderr: 'execution error: User canceled. (-128)' });
    expect(await prompter.askProjectKey({ action: 'replace', items: [ITEM] })).toEqual({ outcome: 'declined' });
  });

  /** polkit with scripted answers, and what it was asked. */
  function linux(answers: PolkitOutcome[], typed?: { outcome: 'entered'; value: string } | { outcome: 'declined' }) {
    const asked: Array<[string, Record<string, string>]> = [];
    const box = typed && { askValue: async () => typed, askProjectKey: async () => typed };
    const prompter = polkitPrompter(60, box, async (o: PolkitCheckOptions) => {
      asked.push([o.action, o.details ?? {}]);
      return answers.shift()!;
    });
    return { prompter, asked };
  }
  const YES: PolkitOutcome = { outcome: 'approved' };
  const NO: PolkitOutcome = { outcome: 'declined' };

  it('Linux: each vault and agent question is its own polkit action, with the name as its detail', async () => {
    const { prompter, asked } = linux([YES, YES, NO]);
    expect(await prompter.askVault({ action: 'add', vault: 'Bitwarden' })).toEqual(YES);
    expect(await prompter.askVault({ action: 'use', vault: 'Bitwarden' })).toEqual(YES);
    expect(await prompter.askAgent({ agent: 'Hermes' })).toEqual(NO);
    expect(asked).toEqual([['vault-add', { vault: 'Bitwarden' }], ['vault-use', { vault: 'Bitwarden' }], ['agent-on', { agent: 'Hermes' }]]);
  });

  it('Linux: a place inside a vault is named in the prompt, by its ID when polkit cannot show its name', async () => {
    const IN = { vault: '1Password (me@example.com)', from: 'aquaman', to: { word: 'vault', folder: 'Work', id: 'w1' } };
    const { prompter, asked } = linux(Array.from({ length: 8 }, () => YES));
    await prompter.askVault({ action: 'place', ...IN });
    await prompter.askVault({ action: 'place', ...IN, keys: ['openai/api_key', 'stripe/api_key', 'a/b', 'c/d'] });
    await prompter.askVault({ action: 'place', ...IN, project: 'shop' });
    await prompter.askVault({ action: 'place', ...IN, to: { word: 'vault', folder: 'Team', id: '', make: true } });
    await prompter.askVault({ action: 'move', ...IN, to: { ...IN.to, folder: 'B\u00fcro <b>' }, key: 'openai/api_key' });
    await prompter.askVault({ action: 'add', vault: 'HashiCorp Vault (https://vault.example.com, secret)' });
    await prompter.askProjectKey({ action: 'move', items: [ITEM], vault: '1Password', into: { ...IN.to, unclear: true }, remember: ['app'] });
    const at = '1Password, me@example.com';
    expect(asked).toEqual([
      ['vault-choose', { vault: `${at}: Work` }],
      ['vault-place', { vault: `${at}: Work`, keys: 'openai/api_key, stripe/api_key, a/b and 1 more', from: 'aquaman' }],
      ['vault-project', { vault: `${at}: Work`, project: 'shop' }],
      ['vault-choose', { vault: `a new vault of ${at}: Team` }],
      ['vault-move', { vault: `${at}: the vault with the ID w1`, key: 'openai/api_key' }],
      ['vault-add', { vault: 'HashiCorp Vault, https://vault.example.com, secret' }],
      ['vault-project', { vault: '1Password: Work, ID w1', project: 'app' }],
      ['key-move', { name: ITEM.name, file: ITEM.file, service: 'openai', vault: '1Password: Work, ID w1' }],
    ]);
    for (const [, details] of asked) for (const text of Object.values(details as Record<string, string>)) expect(polkitDetail(text)).toBe(text);
  });

  it('a new value for a project with a place of its own: the window says where it goes', () => {
    const into = { vault: '1Password', at: { word: 'place', folder: 'Team', id: 't1' } };
    expect(promptMessage({ service: 'github', key: 'token', project: 'shop', into }, 'value')).toContain('\nStored in, as chosen for this project: 1Password, \u201cTeam\u201d\n');
    expect(promptMessage({ service: 'github', key: 'token', project: 'shop', into }, 'approval')).not.toContain('Team');
  });

  it('Linux: a no to where the project keeps its keys ends the move', async () => {
    const { prompter, asked } = linux([NO]);
    expect(await prompter.askProjectKey({ action: 'move', items: [ITEM], vault: 'Mac Keychain', remember: ['app'] })).toEqual(NO);
    expect(asked.length).toBe(1);
  });

  it('Linux: every key is asked for by itself, and the first no ends it', async () => {
    const all = linux([YES, YES]);
    expect(await all.prompter.askProjectKey({ action: 'move', items: [ITEM, OTHER] })).toEqual(YES);
    expect(all.asked.map(([action, d]) => [action, d['name'], d['service']])).toEqual([['key-move', ITEM.name, 'openai'], ['key-move', OTHER.name, 'stripe']]);
    const stopped = linux([NO, YES]);
    expect(await stopped.prompter.askProjectKey({ action: 'restore', items: [ITEM, OTHER] })).toEqual(NO);
    expect(stopped.asked).toEqual([['key-restore', { name: ITEM.name, file: ITEM.file }]]);
  });

  it('Linux: a typed value counts only after the password, and no box or no value asks polkit nothing', async () => {
    const typed = { outcome: 'entered', value: 'new-value' } as const;
    const replace = { action: 'replace', items: [ITEM, { ...ITEM, project: 'site' }] } as const;
    const ok = linux([YES], typed);
    expect(await ok.prompter.askProjectKey({ ...replace, items: [...replace.items] })).toEqual(typed);
    expect(ok.asked).toEqual([['key-replace', { service: 'openai', project: 'app and 1 more' }]]);
    const refused = linux([NO], typed);
    expect(await refused.prompter.askProjectKey({ action: 'replace', items: [ITEM] })).toEqual(NO);
    const cancelled = linux([], { outcome: 'declined' });
    expect(await cancelled.prompter.askProjectKey({ action: 'replace', items: [ITEM] })).toEqual({ outcome: 'declined' });
    const noBox = linux([]);
    expect(await noBox.prompter.askProjectKey({ action: 'replace', items: [ITEM] })).toMatchObject({ outcome: 'unavailable' });
    expect([...cancelled.asked, ...noBox.asked]).toEqual([]);
  });

  it('Linux: the box for a replaced key is zenity with the text hidden', async () => {
    process.env['DISPLAY'] = ':0';
    h.existing.add('/usr/bin/zenity');
    script({ stdout: 'new-value\n' });
    const prompter = createNativePrompter('linux', 60, async () => YES);
    expect(await prompter.askProjectKey({ action: 'replace', items: [ITEM] })).toEqual({ outcome: 'entered', value: 'new-value' });
    expect(lastSpawn().binary).toBe('/usr/bin/zenity');
    expect(lastSpawn().args).toContain('--hide-text');
  });

  it('where no window can be shown, each of them says so', async () => {
    const prompter = createNativePrompter('win32');
    for (const answer of [prompter.askProjectKey({ action: 'move', items: [ITEM] }), prompter.askVault({ action: 'add', vault: 'x' }), prompter.askAgent({ agent: 'x' })]) {
      expect(await answer).toMatchObject({ outcome: 'unavailable' });
    }
    expect(h.spawn).not.toHaveBeenCalled();
  });
});
