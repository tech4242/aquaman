import * as path from 'node:path';
import { restart, sandboxAsks, type Host } from '../host.js';
import { antigravity } from './hook.js';
import { antigravityHookInstalled, antigravityHooksPath, antigravitySandboxOn, antigravitySettingsPath, installAntigravityHooks, uninstallAntigravityHooks } from './setup.js';

export const host: Host = {
  title: 'Antigravity',
  answer: antigravity,
  paths: () => [antigravityHooksPath()],
  installed: () => antigravityHookInstalled(),
  install: () => [installAntigravityHooks()],
  uninstall: () => [uninstallAntigravityHooks()],
  instructions: 'AGENTS.md',
  skills: (home) => path.join(home, '.agents', 'skills'),
  steps: ({ fresh }) => fresh ? [restart('Antigravity')] : [],
  note: () => sandboxAsks('Antigravity'),
  checks: () => {
    const on = antigravitySandboxOn();
    return [
      { name: 'Antigravity hooks', ok: true, detail: antigravityHooksPath() },
      on ? {
        name: 'Antigravity sandbox', ok: false, detail: `enableTerminalSandbox is on in ${antigravitySettingsPath()}, and commands in it cannot reach aquaman`,
        fix: 'Allow the agent to run a project\'s commands outside the sandbox when it asks, or switch enableTerminalSandbox off',
      } : { name: 'Antigravity sandbox', ok: true, detail: `not switched on in the terminal program's settings. Its auto mode and the app can use it all the same. ${sandboxAsks('Antigravity')}` },
    ];
  },
};
