# Give Copilot CLI a token without a .env file

Copilot CLI runs shell commands with whatever is in the environment and can read `.env` files in the workspace. aquaman keeps the secret in your vault and sets it for each command that needs it, so it is not in a file Copilot CLI can read or in the conversation.

## Set up

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent copilot --no-hooks
```

That starts the aquaman daemon, installs the `aquaman-credentials` skill in `~/.agents/skills/`, registers the directory as a project and adds a short block to `AGENTS.md`. No setting of Copilot CLI changes. It then runs the commands that need a key as `aquaman-coder exec -- <command>`. The full list of what changes, and how to undo it, is in [Your agent asked to use aquaman](approve.md).

## Add a credential

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog opens and waits 90 seconds for you; you type the token there, or approve one that is already in your vault (`--from '<locator>'`, [all forms](agent-setup.md#an-item-that-is-already-in-the-vault)). Copilot CLI gets the reference, not the value. The commands it runs hold the token while they run.

## With the hooks, so commands need no prefix

`aquaman init --agent copilot` without `--no-hooks` also writes a file of its own, `~/.copilot/hooks/aquaman.json` (or in the folder `COPILOT_HOME` names). It acts only in directories registered with aquaman. Start Copilot CLI again afterwards.

`aquaman coder setup copilot --uninstall` takes it out again. In the Mac app, the page of Copilot CLI shows what was written and has a button for it.

## The sandbox

Copilot's sandbox is off unless you switch it on. A command in it cannot reach aquaman and runs without its keys. If a command needs one, let it run outside the sandbox. `aquaman coder doctor` tells you when the sandbox is switched on in Copilot's settings.

## Your permission rules

The hook approves nothing. A command you deny, with `--deny-tool 'shell(git push)'` for example, is still stopped when aquaman has wrapped it.

## Good to know

- Output of wrapped commands is scrubbed of the injected values, and tokens in the output of Copilot's other tools are taken out before the model reads them.
- If the daemon is not running, the hook refuses shell commands in the project instead of running them without their credentials. `aquaman` commands are never refused.
- `aquaman scan` looks for keys in `~/.copilot/mcp-config.json`, and with `--chats` in what you typed to Copilot CLI.
- `aquaman coder doctor` checks the hooks.

Tried with Copilot CLI 1.0.129 and a stand-in for the model's API: the value set, the output redacted, the exit status kept, a `--deny-tool` rule on the command, and a command in the sandbox.

More: [aquaman-coder README](../packages/coder/README.md) · [contract for agents](agent-setup.md)
