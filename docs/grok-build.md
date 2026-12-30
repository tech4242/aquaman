# Give Grok Build a token without a .env file

Grok Build (formerly Cursor) runs shell commands with whatever is in the environment and can read `.env` files in the workspace. aquaman keeps the secret in your vault and sets it for each command that needs it, so it is not in a file Grok Build can read or in the conversation.

## Set up

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent grok-build --no-hooks
```

That starts the aquaman daemon, installs the `aquaman-credentials` skill in `~/.agents/skills/`, registers the directory as a project and adds a short block to `AGENTS.md`. No setting of Grok Build changes. It then runs the commands that need a key as `aquaman-coder exec -- <command>`. The full list of what changes, and how to undo it, is in [Your agent asked to use aquaman](approve.md).

## Add a credential

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog opens and waits 90 seconds for you; you type the token there, or approve one that is already in your vault (`--from '<locator>'`, [all forms](agent-setup.md#an-item-that-is-already-in-the-vault)). Grok Build gets the reference, not the value. The commands it runs hold the token while they run.

## With the hooks, so commands need no prefix

`aquaman init --agent grok-build` without `--no-hooks` also writes hooks, at user level; they act only in directories registered with aquaman. Grok Build is two programs, and each has a file of its own:

| Program | File |
|---|---|
| `grok` in the terminal | `~/.grok/hooks/aquaman.json`, which is aquaman's alone |
| The app | an entry in `~/.cursor/hooks.json`, beside your own |

Setup writes the file of each program that is used on this machine. Start Grok Build again afterwards, and start `grok` in the project's folder once and trust it: until then it does not read `AGENTS.md`. If you use both, `grok` says at each start that two hooks did not load: it looks at the app's file too and does not run it.

`aquaman coder setup grok-build --uninstall` takes them out again. In the Mac app, the page of Grok Build shows what was written and has a button for it.

## Your permission rules

The hook approves nothing. In the terminal program a `deny` rule on a command still stops it when aquaman has wrapped it. To let a command run there without being asked, allow the three parts of what is run, in `~/.grok/config.toml`:

```toml
[permission]
rules = [
  { action = "allow", tool = "bash", pattern = "npm test" },
  { action = "allow", tool = "bash", pattern = "aquaman-coder exec *" },
  { action = "allow", tool = "bash", pattern = "exit" },
]
```

Do this only with the hooks. Without them the second rule would cover every command behind the prefix.

## Good to know

- **The app's sandbox does not let a command reach aquaman.** A command runs there without the key and says so; the agent can then ask to run it outside the sandbox. The sandbox profiles of the terminal program, `workspace` and `strict`, do let it through on macOS.
- Output of wrapped commands is scrubbed of the injected values. In the terminal program, tokens in the output of its other tools are taken out as well; for the app aquaman can only warn.
- If the daemon is not running, the hook refuses shell commands in the project instead of running them without their credentials. `aquaman` commands are never refused.
- `aquaman scan` looks for keys in `~/.cursor/mcp.json` and `~/.grok/config.toml`, and in the files of those names inside your projects.
- `aquaman coder doctor` checks the hooks.

Tried with the terminal program `grok` 2.0.31 and a stand-in for the model's API: the value set, the output redacted, the exit status kept and a `deny` rule on the command.

More: [aquaman-coder README](../packages/coder/README.md) · [contract for agents](agent-setup.md)
