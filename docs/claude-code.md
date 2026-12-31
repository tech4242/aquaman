# Keep API keys out of Claude Code

Claude Code can read your `.env` files and its shell's environment. With aquaman the keys stay in your vault and are set for one command at a time, so they never enter the conversation, the transcript or a file in your repository.

## Set up

**In the Mac app:** open **Claude Code**, press **Connect**, then open a project in Claude Code and say "Set this project up with aquaman". This installs the [hook](#with-the-hook-no-prefix) described below.

**In a terminal:**

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent claude-code --no-hooks
```

`init` starts the daemon, installs a skill, registers the folder and adds a short block to `CLAUDE.md` ([full list, and how to undo it](approve.md)). It never prompts, so you can ask Claude to run it. Claude then runs commands that need a key as `aquaman-coder exec -- <command>`.

Your `deny` and `ask` rules match the text of a command, so write the important ones for the prefixed form too: `Bash(aquaman-coder exec -- git push:*)`.

## With the hook: no prefix

```bash
aquaman init --agent claude-code
```

This also adds a hook to `~/.claude/settings.json`; restart Claude Code afterwards. Shell commands in registered projects are then wrapped for you, your rules keep seeing the original command, and secrets are taken out of what tools return.

## Add a key

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog waits 90 seconds for you to type the token. Claude gets the reference, not the value. If the token is already in your vault, add `--from '<locator>'` and approve that item instead.

Your app does not change: it reads `process.env.GITHUB_TOKEN` as before. In CI and production the same name is filled from that platform's secrets.

**See it work:** ask Claude to run `aquaman-coder exec -- printenv GITHUB_TOKEN`. The transcript shows `[REDACTED:injected-value]`.

## Worked example: two tokens that are already in 1Password

In a terminal of your own (`op` signed in). Leave it open, because [1Password asks per terminal](1password.md#how-often-1password-asks-you):

```bash
aquaman setup --backend 1password
aquaman stop                       # if aquaman is running already
aquaman daemon
```

Then, in the project, you or Claude:

```bash
aquaman init --agent claude-code --no-hooks
aquaman request aquaman://github/token --env GITHUB_TOKEN --from 'op://Private/GitHub/token'
aquaman request aquaman://npm/token    --env NPM_TOKEN    --from 'op://Private/npm/token'

aquaman-coder exec -- npm test
aquaman-coder exec -- npm publish --dry-run
```

You allow each item in a dialog and type nothing. aquaman only reads the items; `aquaman credentials unlink github/token` removes a link. For other vaults only the locator changes ([all forms](agent-setup.md#an-item-that-is-already-in-the-vault)).

**Compared with `op run`:** the command holds the real value while it runs in both cases, and output is masked in both. If that is all you need, `op run` is the smaller tool. aquaman adds that Claude can ask for a key it does not have, one log across all your agents, and the choice of vault. To keep the key out of the command as well, [route the app through the proxy](app-through-proxy.md).

## What happens under the hood

- The hook rewrites each shell command (also those of the Monitor tool) to run under `aquaman-coder exec`, which fetches the project's keys from the daemon over a Unix socket and sets them for that command.
- Injected values and common secret shapes are removed from the output before Claude sees it.
- **The hook approves nothing.** Claude Code asks about each wrapped command. To let one run unasked, allow three things: the command itself, `Bash(aquaman-coder exec *)` and `Bash(exit)`. The last two alone let nothing through (run on Claude Code 2.1.358). Without the hook, do not allow `Bash(aquaman-coder exec *)`: it would cover every command behind the prefix.

## Good to know

- **Sandbox:** it blocks Unix sockets. On macOS the hook setup allows aquaman's socket; with `--no-hooks` add its real path to `sandbox.network.allowUnixSockets` yourself (`aquaman coder status --json` shows it as `broker.socket`). On Linux and WSL2 set `sandbox.network.allowAllUnixSockets: true`.
- **Daemon not running:** `exec` stops and says how to start it, and the hook refuses shell commands in the project. After a reboot run `aquaman init --agent claude-code --no-hooks` again, or [start it at login](autostart.md).
- **Hook cannot start** (aquaman uninstalled, say): the command runs without keys. `aquaman coder setup claude-code --fail-closed` blocks it instead.
- **MCP servers** are not shell commands: [credentials for MCP servers](mcp.md).
- `aquaman coder doctor` checks the daemon and each key, and with the hook also the hook and the sandbox.
