# Give Antigravity a token without a .env file

Antigravity can read the `.env` files in your workspace. With aquaman the key stays in your vault and is set for one command at a time, so it is not in a file Antigravity can read or in the conversation.

## Set up

**In the Mac app:** open **Antigravity**, press **Connect**, then open a project in Antigravity and say "Set this project up with aquaman". This installs the [hooks](#with-the-hooks-no-prefix) described below.

**In a terminal:**

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent antigravity --no-hooks
```

`init` starts the daemon, installs a skill, registers the folder and adds a short block to `AGENTS.md` ([full list, and how to undo it](approve.md)). Antigravity then runs commands that need a key as `aquaman-coder exec -- <command>`.

## Add a key

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog waits 90 seconds for you to type the token, or to approve one already in your vault (`--from '<locator>'`, [all forms](agent-setup.md#an-item-that-is-already-in-the-vault)). Antigravity gets the reference, not the value.

## With the hooks: no prefix

`aquaman init --agent antigravity` also writes one entry named `aquaman` into `~/.gemini/config/hooks.json`, which Antigravity's app, terminal program and IDE share. It sets keys only in registered folders, and takes secrets out of tool output everywhere. Restart Antigravity afterwards.

`aquaman coder setup antigravity --uninstall` takes it out, as does the button on Antigravity's page in the Mac app.

## Your permission rules

The hook approves nothing, and a `deny` rule still stops a wrapped command. To let a command run unasked, allow its three parts in `~/.gemini/antigravity-cli/settings.json`:

```json
{ "permissions": { "allow": ["command(npm test)", "command(aquaman-coder exec)", "command(exit)"] } }
```

Only with the hooks: without them the second rule covers every command behind the prefix.

## Good to know

- **The sandbox** does not let a command reach aquaman, and no setting opens it for one program. The command runs without the key and says so; the agent can ask to run it outside (`BypassSandbox`), which your permissions decide.
- Injected values, and tokens in the output of other tools, are removed before the model reads them.
- If the daemon is not running, the hook refuses shell commands in the project.
- `aquaman scan` finds keys in `~/.gemini/config/mcp_config.json`, and in `.agents/mcp_config.json` in your projects.
- `aquaman coder doctor` checks the hooks and tells you when the sandbox is on. Run with `agy` 1.6.5 and a stand-in for the model's API.
