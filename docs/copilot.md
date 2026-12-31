# Give Copilot CLI a token without a .env file

Copilot CLI can read the `.env` files in your workspace. With aquaman the key stays in your vault and is set for one command at a time, so it is not in a file Copilot CLI can read or in the conversation.

## Set up

**In the Mac app:** open **Copilot CLI**, press **Connect**, then open a project in Copilot CLI and say "Set this project up with aquaman". This installs the [hooks](#with-the-hooks-no-prefix) described below.

**In a terminal:**

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent copilot --no-hooks
```

`init` starts the daemon, installs a skill, registers the folder and adds a short block to `AGENTS.md` ([full list, and how to undo it](approve.md)). Copilot CLI then runs commands that need a key as `aquaman-coder exec -- <command>`.

## Add a key

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog waits 90 seconds for you to type the token, or to approve one already in your vault (`--from '<locator>'`, [all forms](agent-setup.md#an-item-that-is-already-in-the-vault)). Copilot CLI gets the reference, not the value.

## With the hooks: no prefix

`aquaman init --agent copilot` also writes a file of its own, `~/.copilot/hooks/aquaman.json` (or in `COPILOT_HOME`). It sets keys only in registered folders, and takes secrets out of tool output everywhere. Restart Copilot CLI afterwards.

`aquaman coder setup copilot --uninstall` takes it out, as does the button on Copilot CLI's page in the Mac app.

## Good to know

- **Permission rules:** the hook approves nothing. A command you deny, with `--deny-tool 'shell(git push)'` for example, is still stopped when wrapped.
- **The sandbox** is off unless you switch it on. A command in it cannot reach aquaman and runs without its keys; let one that needs a key run outside.
- Injected values, and tokens in the output of other tools, are removed before the model reads them.
- If the daemon is not running, the hook refuses shell commands in the project.
- `aquaman scan` finds keys in `~/.copilot/mcp-config.json`, and with `--chats` in what you typed to Copilot CLI.
- `aquaman coder doctor` checks the hooks and tells you when the sandbox is on. Run with Copilot CLI 1.0.129 and a stand-in for the model's API.
