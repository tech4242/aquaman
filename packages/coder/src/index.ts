/**
 * aquaman-coder
 *
 * Vault adapter for AI coding agents (Claude Code, Codex, Grok Build, Antigravity, Copilot CLI).
 *
 * This package is the user-facing layer for the v0.12.0 coding-agent pivot.
 * It depends on `aquaman-proxy` (the canonical core daemon) for vault access
 * via the `/broker/resolve` UDS endpoint, and ships per-agent hook adapters
 * + setup commands.
 *
 * See docs/PACKAGES.md for the package boundary policy.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// Single source of truth for the version: read package.json at load. Resolves
// relative to this module (works in dev via tsx from src/ and built from dist/,
// both one level under the package root). Mirrors aquaman-proxy's daemon.ts.
const __pkgDir = path.dirname(fileURLToPath(import.meta.url));
const pkgJson = JSON.parse(fs.readFileSync(path.resolve(__pkgDir, '../package.json'), 'utf-8'));
export const VERSION: string = pkgJson.version;

export {
  type ProjectConfig,
  type ProjectsFile,
  defaultProjectsPath,
  loadProjects,
  readProjects,
  projectAt,
  changeProjects,
  ProjectError,
  saveProjects,
  findProjectForCwd,
  parseRef,
} from './projects.js';

export {
  type BrokerResolveOptions,
  type BrokerResolveResult,
  type BrokerClientOptions,
  BrokerClient,
  BrokerError,
  aquamanConfigDir,
  defaultSocketPath,
  sandboxSocketHint,
} from './broker-client.js';

export { type HookContext, type Verdict, decide, clean, withPermissionTail } from './decision.js';
export { runHook } from './hook.js';
export type { Host, Check, Problem } from './adapters/host.js';
export { type AgentState, type CodingAgent, agentState, agentChecks, CODING_AGENTS, HOSTS, isCodingAgent } from './hosts.js';

export {
  type ClaudeSettings,
  type SetupOptions,
  type SetupResult,
  type SandboxSocketStatus,
  defaultSettingsPath,
  installClaudeCodeHooks,
  uninstallClaudeCodeHooks,
  socketAllowedByEntry,
  sandboxSocketStatus,
  claudeHookFailsClosed,
} from './adapters/claude-code/setup.js';

export {
  type CodexSetupOptions,
  type CodexHookStatus,
  type CodexSandboxStatus,
  CODEX_HOOK_COMMAND,
  codexHome,
  defaultCodexHooksPath,
  installCodexHooks,
  uninstallCodexHooks,
  codexHookStatus,
  codexSandboxStatus,
} from './adapters/codex/setup.js';


export { type GrokPaths, type GrokHookStatus, GROK_HOOK_COMMAND, grokHookPaths, installGrokHooks, uninstallGrokHooks, grokHookStatus } from './adapters/grok-build/setup.js';

export {
  ANTIGRAVITY_HOOK_COMMAND,
  antigravityHooksPath,
  installAntigravityHooks,
  uninstallAntigravityHooks,
  antigravityHookInstalled,
  antigravitySandboxOn,
} from './adapters/antigravity/setup.js';
export { COPILOT_HOOK_COMMAND, copilotHookInstalled, copilotHooksPath, installCopilotHooks, uninstallCopilotHooks } from './adapters/copilot/setup.js';

export {
  type AgentsFileResult,
  SKILL_NAME,
  SKILL_MD,
  AGENTS_BLOCK,
  agentsBlock,
  type RunMode,
  agentsFileName,
  writeAgentsBlock,
  skillPath,
  installSkill,
  removeSkill,
} from './agent-setup.js';
