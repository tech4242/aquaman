/**
 * What `aquaman init --agent` leaves behind so that later agent sessions keep
 * using aquaman without being told: a short block in the project's
 * instructions file, and a skill in the agent's personal skills directory.
 *
 * Locations:
 *   - Claude Code: `CLAUDE.md` in the project; skills in
 *     `~/.claude/skills/<name>/SKILL.md` (`$CLAUDE_CONFIG_DIR/skills/`).
 *   - Codex: `AGENTS.md` in the project; skills in
 *     `~/.agents/skills/<name>/SKILL.md`, frontmatter `name` (64 characters at
 *     most) and `description` both required.
 *   - Grok Build and Antigravity read the same two places as Codex.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HOSTS, type CodingAgent } from './hosts.js';

export const SKILL_NAME = 'aquaman-credentials';
const BLOCK_START = '<!-- aquaman:start -->';
const BLOCK_END = '<!-- aquaman:end -->';

/**
 * Several agents read one file, one with a hook and one without, and a hook
 * can be taken out later: so the text holds for a project with one and
 * without.
 */
export const AGENTS_BLOCK = `${BLOCK_START}
## Credentials (aquaman)

This project gets API keys, tokens and other secrets from aquaman. Do not put secret values in \`.env\` files, source files, commands or chat.

- When a task needs a credential, run \`aquaman request aquaman://<service>/<key> --env <ENV_NAME> --json\`. A person supplies it in a dialog. You get a status and the reference, never the value.
- The project's variables are set in the shell commands you run where aquaman's hook is installed. If one is missing, run the command as \`aquaman-coder exec -- <command>\`, which sets them for that command only. In command output a value shows as \`[REDACTED:...]\`; that is expected and means it is set.
- What is configured: \`aquaman coder status --json\`. Something not working: \`aquaman coder doctor --json\`.
${BLOCK_END}
`;

export const SKILL_MD = `---
name: ${SKILL_NAME}
description: Use when a task needs an API key, access token, password or other secret, when you are about to create or edit a .env file, when a command fails because a credential is missing, or when the user asks to set a project up with aquaman. Gets the credential from the user's own vault through aquaman so the value never appears in the conversation, in files or in command output.
---

# Credentials through aquaman

aquaman keeps secrets in the user's vault (Keychain, 1Password, Bitwarden, HashiCorp Vault and others) and injects them into commands when they run. You work with references such as \`aquaman://github/token\`. You have no need to see, type or store a secret value.

## When a task needs a credential

1. Pick a reference: \`aquaman://<service>/<key>\`, lowercase service, for example \`aquaman://github/token\`, \`aquaman://stripe/secret_key\`, \`aquaman://openai/api_key\`.
2. Ask for it, naming the environment variable the code reads:

   \`\`\`bash
   aquaman request aquaman://github/token --env GITHUB_TOKEN --json
   \`\`\`

   Run it from the project directory. A dialog opens on the user's machine and the command waits for it, up to 90 seconds (\`--timeout <seconds>\` changes that). Tell the user to look for the dialog before you run the command. They type the value there, or approve one that is already stored.

   If the user says the secret is already in their vault (1Password, Bitwarden, HashiCorp Vault, the Keychain, KeePassXC, Keeper), ask them for the item's locator and add \`--from <locator>\`, for example \`--from op://Private/GitHub/token\`. The dialog then names that item and the user approves it; nothing is typed. Do not guess a locator and do not try several: each one is a dialog on their screen. Do not run the vault's own tool (\`op\`, \`bw\`, \`keeper\`) to look for items: each run can ask the user to approve it. Ask them for the locator instead.
3. Read \`status\` in the JSON:
   - \`ready\` (exit 0): the credential was already in the vault and usable. No dialog was shown and nobody was asked; do not tell the user they entered anything. The variable is now bound for this project (see "Running commands"). Continue with the task.
   - \`stored\`, \`approved\`, \`linked\` (exit 0): the user typed the value, allowed one that was already stored, or allowed the vault item named with \`--from\`. The variable is now bound for this project. Continue with the task.
   - \`declined\` (exit 2): the user said no. Do not ask again; ask them how they want to proceed.
   - \`pending\` (exit 3): nobody answered, or nobody could be asked. If the user is there, run the same command once more. Otherwise show them the \`fix\` command from the output and wait.
   - \`error\` (exit 4) with \`code\` \`vault_prompt_dismissed\`: the vault (1Password) asked the user to approve, and nobody did. Tell the user, and run the command again only after they say they are ready for the prompt. Never repeat it while nobody answers: each run is another prompt on their screen.
   - \`error\` (exit 4), any other: aquaman is not running, or it could not finish. Read \`error\` and \`fix\`. When aquaman is not running, run the setup below, then retry once. aquaman's own commands always run, even when other commands in this project are being refused because the proxy is down.
   - \`error\` (exit 1): the command was wrong. Read \`error\` and \`fix\`; with \`--env\` it usually means this directory is not a set-up project yet.

## Running commands

How a command gets the project's variables depends on how the project was set up. \`aquaman init\` reports it as \`mode\`, and \`aquaman coder doctor\` says it later.

- \`exec\`: nothing is installed in the agent host. Run a command that needs a credential as \`aquaman-coder exec -- <command>\`, for example \`aquaman-coder exec -- npm test\`. Commands you run without it do not have the variables. The prefix is not a way around the user's permission rules: if a command would be refused or need approval without it, ask instead of adding it.
- \`hook\`: a hook wraps every shell command in the project, so you run commands as usual. The hook only loads when a session starts: in the session that installed it, use \`aquaman-coder exec -- <command>\` until the user has restarted.

If you do not know which applies, \`aquaman-coder exec -- <command>\` works in both.

## Setup, once per project

\`\`\`bash
aquaman init --agent claude-code --no-hooks --json    # or: codex, grok-build, antigravity, copilot
\`\`\`

If the user asked you to set the project up, run it. Otherwise ask them first, and say what it does. With \`--no-hooks\` this registers the project, starts the aquaman daemon, installs this skill and adds a short block to the project's instructions file. It changes no setting of the agent host and no permission prompt, so it is the form to use unless the user has asked for more.

Without \`--no-hooks\` it also installs a user-level hook that wraps every shell command in registered projects, so commands need no prefix. The user is still asked about each of those commands as their own permission settings have it (in Codex the hook answers that prompt). Ask the user before choosing it.

After it, see which keys the project uses. For keys that already lie in its \`.env\` files offer \`aquaman move\` (see Rules); for others the code reads, ask for each with \`aquaman request\` as above.

Either form never prompts and can be run again safely. If \`aquaman\` is not installed: \`npm install -g aquaman-proxy aquaman-coder\`. The output lists \`human_steps\` when the user has to do something; pass those on.

## Keeping the key out of the app as well

By default the command you run holds the real value while it runs. If the app's client library accepts a base URL, ask for the credential this way instead:

\`\`\`bash
aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --via-proxy STRIPE_API_BASE --json
\`\`\`

The app then gets a local token in \`STRIPE_SECRET_KEY\` and aquaman's proxy URL in \`STRIPE_API_BASE\`; write it to use that variable as its API base URL when set. The proxy adds the real key and applies the user's request policies; the token only forwards requests and cannot be used to read a value. It needs \`aquaman init --agent <agent> --no-hooks --loopback\` once, which opens a token-gated listener on 127.0.0.1: tell the user. If the command answers with an error and a \`fix\`, follow the fix or drop \`--via-proxy\`.

## Rules

- Never ask the user to paste a secret into the chat, and never write one into a file, a command line or a commit. Use \`aquaman request\`.
- Do not create \`.env\` files holding secrets. If one exists, do not open or print it. \`aquaman scan . --json\` says which keys it holds without showing them, and \`aquaman move .env --json\` moves the ones that can be moved: the user confirms in a dialog, a local token takes each key's place, and the app runs as before with no wrapper. Offer that before anything else for a key that is already in a project; run it once, when the user agrees.
- A variable whose value begins with \`aqm_pt_\` is such a token. It only works through aquaman on this machine. Leave it and the \`*_BASE_URL\` beside it as they are; if requests fail to connect, run \`aquaman start\`.
- A value printed as \`[REDACTED:...]\` is set and working. Do not try to print, decode or work around the redaction.
- To check what is available: \`aquaman coder status --json\`. To diagnose: \`aquaman coder doctor --json\`.
`;

export interface AgentsFileResult {
  path: string;
  /** `created` a new file, `added` the block to an existing one, `updated` an older block, or `unchanged`. */
  action: 'created' | 'added' | 'updated' | 'unchanged' | 'skipped';
  /** Why it was `skipped`. */
  reason?: string;
}

/**
 * These files are written without anyone watching, so the target has to be an
 * ordinary file where it says it is. A link would send the write somewhere
 * else, possibly outside the project.
 */
export function assertPlainFileOrAbsent(file: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return;
  }
  if (!st.isFile()) throw new Error(`${file} is not a regular file (a link or a directory); not writing to it`);
}

export function agentsFileName(agent: CodingAgent): string {
  return HOSTS[agent].instructions;
}

/**
 * The file to write to, or null. A link to another Markdown file of the same
 * project is followed, as in a project where `CLAUDE.md` is a link to
 * `AGENTS.md`. Any other link could lead to anything.
 */
function ownFile(file: string, projectDir: string): string | null {
  let st: fs.Stats;
  try { st = fs.lstatSync(file); } catch { return file; }
  if (st.isFile()) return file;
  if (!st.isSymbolicLink()) return null;
  try {
    const real = fs.realpathSync(file);
    return real.startsWith(fs.realpathSync(projectDir) + path.sep) && real.endsWith('.md') && fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

/**
 * Put the aquaman block into the project's instructions file. Text outside
 * the markers is never touched, and a second run changes nothing.
 */
export function writeAgentsBlock(agent: CodingAgent, projectDir: string): AgentsFileResult {
  const block = AGENTS_BLOCK;
  const file = ownFile(path.join(projectDir, agentsFileName(agent)), projectDir);
  if (file === null) return { path: path.join(projectDir, agentsFileName(agent)), action: 'skipped', reason: `${agentsFileName(agent)} is a link that leads out of the project, or not a plain text file` };
  if (!fs.existsSync(file)) {
    // Claude Code reads AGENTS.md only while there is no CLAUDE.md, so a new one brings it along.
    const has = (name: string): boolean => fs.existsSync(path.join(projectDir, name));
    const alone = HOSTS[agent].instructions === 'CLAUDE.md' && has('AGENTS.md') && !has('CLAUDE.local.md') && !has(path.join('.claude', 'CLAUDE.md'));
    fs.writeFileSync(file, (alone ? '@AGENTS.md\n\n' : '') + block, { flag: 'wx' });
    return { path: file, action: 'created' };
  }
  const current = fs.readFileSync(file, 'utf-8');
  const start = current.indexOf(BLOCK_START);
  const end = current.indexOf(BLOCK_END);
  let next: string;
  let action: AgentsFileResult['action'];
  if (start !== -1 && end > start) {
    const tail = current.slice(end + BLOCK_END.length).replace(/^\n/, '');
    next = current.slice(0, start) + block + tail;
    action = 'updated';
  } else {
    next = current + (current.endsWith('\n') ? '\n' : '\n\n') + block;
    action = 'added';
  }
  if (next === current) return { path: file, action: 'unchanged' };
  fs.writeFileSync(file, next);
  return { path: file, action };
}

export function skillPath(agent: CodingAgent, home: string = os.homedir()): string {
  return path.join(HOSTS[agent].skills(home), SKILL_NAME, 'SKILL.md');
}

export function installSkill(agent: CodingAgent, home: string = os.homedir()): { path: string; changed: boolean } {
  const file = skillPath(agent, home);
  assertPlainFileOrAbsent(file);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === SKILL_MD) return { path: file, changed: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SKILL_MD);
  return { path: file, changed: true };
}

/** Takes the skill out again. One that is not aquaman's, or that was changed into something else, stays. */
export function removeSkill(agent: CodingAgent, home: string = os.homedir()): { path: string; changed: boolean } {
  const file = skillPath(agent, home);
  let ours = false;
  try { ours = fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf-8').startsWith(`---\nname: ${SKILL_NAME}\n`); } catch { /* not there */ }
  if (!ours) return { path: file, changed: false };
  fs.rmSync(file);
  try { fs.rmdirSync(path.dirname(file)); } catch { /* something else is in it */ }
  return { path: file, changed: true };
}
