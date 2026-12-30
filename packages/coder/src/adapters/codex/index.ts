import * as path from 'node:path';
import type { Host } from '../host.js';
import { codex } from './hook.js';
import { codexHome, codexHookStatus, codexSandboxStatus, defaultCodexHooksPath, installCodexHooks, uninstallCodexHooks } from './setup.js';

const TRUST = 'start `codex` and trust the aquaman hooks in the startup hook review';
const GUIDE = 'https://aquaman.sh/docs/codex/';

/** Setup does not edit config.toml: what opens the socket opens the network too, and that is the person's to decide. */
const profile = (): string => `Codex's sandbox blocks the proxy socket by default. To allow it, add to ${path.join(codexHome(), 'config.toml')}:
  default_permissions = "aquaman"
  [permissions.aquaman]
  extends = ":workspace"
  [permissions.aquaman.network]
  enabled = true
Note: enabled = true also gives sandboxed commands outbound network access, and every Unix socket, not only aquaman's.`;

export const host: Host = {
  title: 'Codex',
  answer: codex,
  paths: () => [defaultCodexHooksPath()],
  installed: () => codexHookStatus().installed,
  install: () => [installCodexHooks()],
  uninstall: () => [uninstallCodexHooks()],
  instructions: 'AGENTS.md',
  skills: (home) => path.join(home, '.agents', 'skills'),
  steps: ({ hook }) => {
    const sandbox = codexSandboxStatus();
    return [
      ...(hook && !codexHookStatus().trusted ? [TRUST] : []),
      ...(sandbox.ok ? [] : [`let Codex's sandbox reach the proxy socket: ${sandbox.detail}. The config.toml profile is in docs/codex.md (${GUIDE})`]),
    ];
  },
  note: () => codexSandboxStatus().ok ? '' : profile(),
  problem: () => {
    const hook = codexHookStatus();
    if (hook.off) return { text: `Codex does not run aquaman's hook: ${hook.off}` };
    if (!hook.trusted) return { text: 'Codex does not run aquaman\'s hook until you trust it. Start Codex and choose to trust the aquaman hooks' };
    const sandbox = codexSandboxStatus();
    return sandbox.ok ? undefined : { text: `Codex's sandbox keeps its commands from aquaman: ${sandbox.detail}. What to add to config.toml: ${GUIDE}` };
  },
  checks: () => {
    const hook = codexHookStatus(), sandbox = codexSandboxStatus(), file = defaultCodexHooksPath();
    return [
      hook.off ? { name: 'Codex hooks', ok: false, detail: `Codex does not run them: ${hook.off}` }
        : hook.trusted ? { name: 'Codex hooks', ok: true, detail: file }
          : { name: 'Codex hooks', ok: false, detail: `${file} (installed, not yet trusted, so Codex skips them)`, fix: TRUST },
      { name: 'Codex sandbox', ok: sandbox.ok, detail: sandbox.detail, ...(sandbox.ok ? {} : { fix: profile() }) },
    ];
  },
};
