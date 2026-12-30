# Give Antigravity a token without a .env file

Antigravity runs shell commands with whatever is in the environment and can read `.env` files in the workspace. aquaman keeps the secret in your vault and sets it for each command that needs it, so it is not in a file Antigravity can read or in the conversation.

## Set up

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent antigravity --no-hooks
```

That starts the aquaman daemon, installs the `aquaman-credentials` skill in `~/.agents/skills/`, registers the directory as a project and adds a short block to `AGENTS.md`. No setting of Antigravity changes. It then runs the commands that need a key as `aquaman-coder exec -- <command>`. The full list of what changes, and how to undo it, is in [Your agent asked to use aquaman](approve.md).

## Add a credential

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog opens and waits 90 seconds for you; you type the token there, or approve one that is already in your vault (`--from '<locator>'`, [all forms](agent-setup.md#an-item-that-is-already-in-the-vault)). Antigravity gets the reference, not the value. The commands it runs hold the token while they run.

## With the hooks, so commands need no prefix

`aquaman init --agent antigravity` without `--no-hooks` also writes one entry named `aquaman` into `~/.gemini/config/hooks.json`, the file Antigravity's app, terminal program and IDE share. It acts only in directories registered with aquaman. Start Antigravity again afterwards.

`aquaman coder setup antigravity --uninstall` takes it out again. In the Mac app, the page of Antigravity shows what was written and has a button for it.

## The sandbox

Antigravity's terminal sandbox does not let a command reach aquaman, and no setting opens it for one program. A command runs there without the key and says so; the agent can then ask to run it outside the sandbox (`BypassSandbox`), which your permissions decide. `aquaman coder doctor` tells you when the sandbox is switched on in the settings of the terminal program (`enableTerminalSandbox`).

## Your permission rules

The hook approves nothing. A `deny` rule on a command still stops it when aquaman has wrapped it. To let a command run without being asked, allow the three parts of what is run, in `~/.gemini/antigravity-cli/settings.json`:

```json
{ "permissions": { "allow": ["command(npm test)", "command(aquaman-coder exec)", "command(exit)"] } }
```

Do this only with the hooks. Without them the second rule would cover every command behind the prefix.

## Good to know

- Output of wrapped commands is scrubbed of the injected values, and tokens in the output of Antigravity's other tools are taken out before the model reads them.
- If the daemon is not running, the hook refuses shell commands in the project instead of running them without their credentials. `aquaman` commands are never refused.
- `aquaman scan` looks for keys in `~/.gemini/config/mcp_config.json`, and in `.agents/mcp_config.json` inside your projects.
- `aquaman coder doctor` checks the hooks.

Tried with the terminal program `agy` 1.6.5 and a stand-in for the model's API: the value set, the output redacted, the exit status kept, a `deny` rule on the command, and the message in the sandbox.

More: [aquaman-coder README](../packages/coder/README.md) · [contract for agents](agent-setup.md)
