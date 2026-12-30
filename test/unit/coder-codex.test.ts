/** Codex's settings: the hook, its trust and the sandbox. What the hook answers is in coder-hosts.test.ts. */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  installCodexHooks,
  uninstallCodexHooks,
  codexHookStatus,
  codexSandboxStatus,
  CODEX_HOOK_COMMAND,
} from 'aquaman-coder';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aquaman-codex-test-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Codex hooks.json setup', () => {
  it('installs Bash-matched PreToolUse and PostToolUse handlers, idempotently', () => {
    const hooksPath = path.join(tmpDir(), 'hooks.json');
    const first = installCodexHooks({ hooksPath });
    expect(first.changed).toBe(true);
    const written = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
    // Codex rejects unknown top-level fields in hooks.json.
    expect(Object.keys(written)).toEqual(['hooks']);
    for (const event of ['PreToolUse', 'PostToolUse']) {
      expect(written.hooks[event]).toEqual([
        { matcher: 'Bash', hooks: [{ type: 'command', command: CODEX_HOOK_COMMAND, timeout: 30 }] },
      ]);
    }
    expect(installCodexHooks({ hooksPath }).changed).toBe(false);
  });

  it('keeps unrelated hooks on install and uninstall', () => {
    const hooksPath = path.join(tmpDir(), 'hooks.json');
    const theirs = { matcher: 'Write', hooks: [{ type: 'command', command: 'lint-it' }] };
    fs.writeFileSync(hooksPath, JSON.stringify({ hooks: { PreToolUse: [theirs] } }));
    installCodexHooks({ hooksPath });
    uninstallCodexHooks({ hooksPath });
    expect(JSON.parse(fs.readFileSync(hooksPath, 'utf-8'))).toEqual({ hooks: { PreToolUse: [theirs] } });
  });

  it('reports installed-but-untrusted until config.toml holds the trust key', () => {
    const dir = tmpDir();
    const hooksPath = path.join(dir, 'hooks.json');
    const configPath = path.join(dir, 'config.toml');
    expect(codexHookStatus(hooksPath, configPath)).toEqual({ installed: false, trusted: false });

    installCodexHooks({ hooksPath });
    expect(codexHookStatus(hooksPath, configPath)).toEqual({ installed: true, trusted: false });

    fs.writeFileSync(configPath, `[hooks.state."${hooksPath}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:abc"\n`);
    expect(codexHookStatus(hooksPath, configPath)).toEqual({ installed: true, trusted: true });
  });

  it('finds the trust key Codex writes under the real path when CODEX_HOME is reached through a symlink', () => {
    const real = fs.realpathSync(tmpDir());
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    try {
      const viaLink = path.join(link, 'hooks.json');
      installCodexHooks({ hooksPath: viaLink });
      const configPath = path.join(link, 'config.toml');
      fs.writeFileSync(configPath, `[hooks.state."${path.join(real, 'hooks.json')}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:abc"\n`);
      expect(codexHookStatus(viaLink, configPath)).toEqual({ installed: true, trusted: true });
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  it.each([
    ['another handler\'s hash', (k: string) => `[hooks.state."${k.replace(':0:0', ':1:0')}"]\ntrusted_hash = "sha256:abc"\n`, {}],
    ['an entry without a hash', (k: string) => `[hooks.state."${k}"]\nenabled = true\n`, {}],
    ['a file that does not parse', (k: string) => `[hooks.state."${k}"\n`, {}],
    ['switched off by itself', (k: string) => `[hooks.state."${k}"]\ntrusted_hash = "sha256:abc"\nenabled = false\n`, { off: expect.stringContaining('/hooks') }],
    ['all hooks switched off', (k: string) => `[features]\nhooks = false\n[hooks.state."${k}"]\ntrusted_hash = "sha256:abc"\n`, { off: expect.stringContaining('hooks = false') }],
  ])('does not take %s for a hook that runs', (_n, toml, want) => {
    const dir = tmpDir(), hooksPath = path.join(dir, 'hooks.json'), configPath = path.join(dir, 'config.toml');
    installCodexHooks({ hooksPath });
    fs.writeFileSync(configPath, toml(`${hooksPath}:pre_tool_use:0:0`));
    expect(codexHookStatus(hooksPath, configPath)).toEqual({ installed: true, trusted: false, ...want });
  });
});

// Each config was tried with `codex sandbox` on macOS by connecting to a real
// socket: the ones marked ok connected, the others returned EPERM.
describe('codexSandboxStatus', () => {
  const profile = (network: string) => `default_permissions = "aquaman"\n[permissions.aquaman]\nextends = ":workspace"\n[permissions.aquaman.network]\n${network}\n`;
  it.each([
    ['no config.toml', null, false, 'does not exist'],
    ['an empty one', '', false, 'no permissions profile'],
    ['one that does not parse', 'default_permissions = ', false, 'cannot parse'],
    ['a profile that enables network, which is what setup prints', profile('enabled = true'), true, 'every Unix socket'],
    ['a profile that lists a socket without enabling network', profile('unix_sockets = { "/s" = "allow" }'), false, 'enabled = true'],
    ['a built-in profile', 'default_permissions = ":workspace"\n', false, ''],
    ['a profile that is not defined', 'default_permissions = "nope"\n', false, 'not defined'],
    ['a profile that is not the default', '[permissions.aquaman.network]\nenabled = true\n', false, ''],
    ['no sandbox', 'sandbox_mode = "danger-full-access"\n', true, ''],
    ['the older setting with network', 'sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nnetwork_access = true\n', true, ''],
    ['the older setting without', 'sandbox_mode = "workspace-write"\n', false, ''],
    ['network access without the mode', '[sandbox_workspace_write]\nnetwork_access = true\n', false, ''],
  ])('%s', (_n, toml, ok, detail) => {
    const configPath = path.join(tmpDir(), 'config.toml');
    if (toml !== null) fs.writeFileSync(configPath, toml);
    expect(codexSandboxStatus(configPath)).toMatchObject({ ok, detail: expect.stringContaining(detail) });
  });
});
