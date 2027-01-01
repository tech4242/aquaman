import * as path from 'node:path';
import { defaultSocketPath } from '../../broker-client.js';
import { restart, type Host } from '../host.js';
import { readSettings, type Json } from '../settings-file.js';
import { claudeCode } from './hook.js';
import {
  claudeCodeHooksInstalled, claudeDir, claudeHookFailsClosed, defaultSettingsPath, installClaudeCodeHooks, sandboxSocketStatus, uninstallClaudeCodeHooks,
} from './setup.js';

/** The settings an organisation puts on the machine. */
const managedSettingsPath = (): string => process.platform === 'darwin'
  ? '/Library/Application Support/ClaudeCode/managed-settings.json'
  : '/etc/claude-code/managed-settings.json';

const LINUX_SANDBOX =
  'On Linux/WSL2 Claude Code ignores sandbox.network.allowUnixSockets, so sandboxed commands can reach the broker only with sandbox.network.allowAllUnixSockets: true, which opens every Unix socket to them.';

const problem: NonNullable<Host['problem']> = ([settings]) => settings?.['disableAllHooks'] === true
  ? { text: `Hooks are switched off in Claude Code (disableAllHooks in ${defaultSettingsPath()}), so its commands get no keys` } : undefined;

const readOr = (file: string): Json => { try { return readSettings(file) ?? {}; } catch { return {}; } };

export const host: Host = {
  title: 'Claude Code',
  answer: claudeCode,
  paths: () => [defaultSettingsPath()],
  installed: () => claudeCodeHooksInstalled(),
  install: (opts) => [installClaudeCodeHooks(opts)],
  uninstall: () => [uninstallClaudeCodeHooks()],
  instructions: 'CLAUDE.md',
  skills: (home) => path.join(claudeDir(home), 'skills'),
  steps: ({ fresh }) => fresh ? [restart('Claude Code')] : [],
  note: () => process.platform === 'darwin'
    ? `Claude Code's sandbox lets commands reach aquaman (sandbox.network.allowUnixSockets: ${defaultSocketPath()})` : LINUX_SANDBOX,
  problem,
  checks: (folders) => {
    const file = defaultSettingsPath();
    const off = problem([readOr(file)]);
    // Lists are merged over all of these, the way Claude Code does it.
    const sandbox = sandboxSocketStatus([file, managedSettingsPath(), ...folders.flatMap((d) => ['settings.json', 'settings.local.json'].map((f) => path.join(d, '.claude', f)))]);
    return [
      off ? { name: 'Claude Code hooks', ok: false, detail: off.text, fix: `Take disableAllHooks out of ${file}` } : {
        name: 'Claude Code hooks', ok: true,
        detail: claudeHookFailsClosed(file)
          ? `${file} (a hook that cannot run blocks the tool call)`
          : `${file} (a hook that cannot run lets the command through without credentials; \`aquaman coder setup claude-code --fail-closed\` blocks instead)`,
      },
      sandbox.sandboxEnabled && !sandbox.socketAllowed ? {
        name: 'Claude Code sandbox', ok: false, detail: 'enabled, but sandboxed commands cannot connect to the proxy socket (EPERM)',
        fix: process.platform === 'darwin' ? 'aquaman coder setup claude-code' : LINUX_SANDBOX,
      } : { name: 'Claude Code sandbox', ok: true, detail: sandbox.sandboxEnabled ? 'enabled; proxy socket allowed' : 'not enabled' },
    ];
  },
};
