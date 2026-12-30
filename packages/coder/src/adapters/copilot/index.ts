import * as path from 'node:path';
import { restart, type Host } from '../host.js';
import { copilot } from './hook.js';
import { copilotHookInstalled, copilotHooksOff, copilotHooksPath, copilotSandboxOn, copilotSettingsPath, installCopilotHooks, uninstallCopilotHooks } from './setup.js';

const off = () => copilotHooksOff() ? { text: `disableAllHooks is on in ${copilotSettingsPath()}, so aquaman's hook does not run`, fix: 'Switch disableAllHooks off in Copilot\'s settings' } : undefined;

export const host: Host = {
  title: 'Copilot CLI',
  answer: copilot,
  paths: () => [copilotHooksPath()],
  installed: () => copilotHookInstalled(),
  install: () => [installCopilotHooks()],
  uninstall: () => [uninstallCopilotHooks()],
  instructions: 'AGENTS.md',
  skills: (home) => path.join(home, '.agents', 'skills'),
  steps: ({ fresh }) => fresh ? [restart('Copilot CLI')] : [],
  note: () => 'A command that Copilot CLI runs in its sandbox (off unless you switch it on) cannot reach aquaman, so it runs without the project\'s keys.',
  problem: off,
  checks: () => {
    const problem = off();
    return [
      problem ? { name: 'Copilot CLI hooks', ok: false, detail: problem.text, fix: problem.fix } : { name: 'Copilot CLI hooks', ok: true, detail: copilotHooksPath() },
      copilotSandboxOn() ? {
        name: 'Copilot CLI sandbox', ok: false, detail: `it is on in ${copilotSettingsPath()}, and commands in it cannot reach aquaman`,
        fix: 'Let a command that needs a key run outside the sandbox, or switch the sandbox off with /sandbox disable in Copilot',
      } : { name: 'Copilot CLI sandbox', ok: true, detail: 'not switched on in its settings' },
    ];
  },
};
