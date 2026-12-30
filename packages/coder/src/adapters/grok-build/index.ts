import * as path from 'node:path';
import { restart, sandboxAsks, type Host } from '../host.js';
import { grokBuild } from './hook.js';
import { grokHookPaths, grokHookStatus, grokUsed, installGrokHooks, uninstallGrokHooks } from './setup.js';

const paths = (): string[] => {
  const p = grokHookPaths(), used = grokUsed(p);
  return [...(used.terminal ? [p.terminal] : []), ...(used.app ? [p.app] : [])];
};
const missing = (): string => `aquaman's hook is missing for Grok Build's ${grokHookStatus().terminal ? 'app' : 'terminal program'}`;

export const host: Host = {
  title: 'Grok Build',
  answer: grokBuild,
  paths,
  installed: () => grokHookStatus().complete,
  some: () => { const s = grokHookStatus(); return s.terminal || s.app; },
  install: () => installGrokHooks(),
  uninstall: () => uninstallGrokHooks(),
  instructions: 'AGENTS.md',
  skills: (home) => path.join(home, '.agents', 'skills'),
  steps: ({ hook, fresh }) => [
    ...(hook ? ['start `grok` in the project\'s folder once and trust it: until then it does not read AGENTS.md'] : []),
    ...(fresh ? [restart('Grok Build')] : []),
  ],
  note: () => sandboxAsks('the Grok Build app'),
  problem: () => grokHookStatus().complete ? undefined : { text: missing(), fix: 'aquaman agents connect grok-build' },
  checks: () => [grokHookStatus().complete
    ? { name: 'Grok Build hooks', ok: true, detail: `${paths().join(', ')}. ${sandboxAsks('the Grok Build app')}` }
    : { name: 'Grok Build hooks', ok: false, detail: missing(), fix: 'aquaman agents connect grok-build' }],
};
