# Give Grok Build a token without a .env file

Grok Build (formerly Cursor) can read the `.env` files in your workspace. With aquaman the key stays in your vault and is set for one command at a time, so it is not in a file Grok Build can read or in the conversation.

## Set up

**In the Mac app:** open **Grok Build**, press **Connect**, then open a project in Grok Build and say "Set this project up with aquaman". This installs the [hooks](#with-the-hooks-no-prefix) described below.

**In a terminal:**

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent grok-build --no-hooks
```

`init` starts the daemon, installs a skill, registers the folder and adds a short block to `AGENTS.md` ([full list, and how to undo it](approve.md)). Start `grok` in the project once and trust the folder: until then it does not read `AGENTS.md`. Grok Build then runs commands that need a key as `aquaman-coder exec -- <command>`.

## Add a key

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog waits 90 seconds for you to type the token, or to approve one already in your vault (`--from '<locator>'`, [all forms](agent-setup.md#an-item-that-is-already-in-the-vault)). Grok Build gets the reference, not the value.

## With the hooks: no prefix

`aquaman init --agent grok-build` also writes hooks. They set keys only in registered folders, and look for secrets in tool output everywhere. Grok Build is two programs with a file each, and setup writes the ones you use:

| Program | File |
|---|---|
| `grok` in the terminal | `~/.grok/hooks/aquaman.json`, aquaman's alone |
| The app | an entry in `~/.cursor/hooks.json`, beside your own |

Restart Grok Build afterwards. If you use both programs, `grok` reports two hooks that did not load at each start. Those are the app's, which it does not run.

`aquaman coder setup grok-build --uninstall` takes the hooks out, as does the button on Grok Build's page in the Mac app.

## Your permission rules

The hook approves nothing, and in the terminal program a `deny` rule still stops a wrapped command. To let a command run unasked there, allow its three parts in `~/.grok/config.toml`:

```toml
[permission]
rules = [
  { action = "allow", tool = "bash", pattern = "npm test" },
  { action = "allow", tool = "bash", pattern = "aquaman-coder exec *" },
  { action = "allow", tool = "bash", pattern = "exit" },
]
```

Only with the hooks: without them the second rule covers every command behind the prefix.

## Good to know

- **The app's sandbox** does not let a command reach aquaman. The command runs without the key and says so; the agent can ask to run it outside. The terminal program's `workspace` and `strict` profiles let it through on macOS.
- Injected values are removed from output. In the terminal program so are tokens in the output of other tools; in the app aquaman can only warn.
- If the daemon is not running, the hook refuses shell commands in the project.
- `aquaman scan` finds keys in `~/.cursor/mcp.json` and `~/.grok/config.toml`, and in files of those names in your projects.
- `aquaman coder doctor` checks the hooks. Run with `grok` 2.0.31 and a stand-in for the model's API.
