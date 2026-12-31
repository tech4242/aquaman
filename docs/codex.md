# Give Codex a token without a .env file

Codex can read the `.env` files in your workspace. With aquaman the key stays in your vault and is set for one command at a time, so it is not in a file Codex can read or in the transcript.

## Set up

**In the Mac app:** open **Codex**, press **Connect**, then open a project in Codex and say "Set this project up with aquaman". This installs the [hooks](#with-the-hooks-no-prefix) described below.

**In a terminal:**

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent codex --no-hooks
```

`init` starts the daemon, installs a skill, registers the folder and adds a short block to `AGENTS.md` ([full list, and how to undo it](approve.md)). Codex then runs commands that need a key as `aquaman-coder exec -- <command>`.

**Let the sandbox reach the daemon.** Only you can do this. Add a permissions profile to `~/.codex/config.toml`; it is the setting that opens the way to the daemon, and it also gives Codex's commands network access and every other Unix socket:

```toml
default_permissions = "aquaman"

[permissions.aquaman]
extends = ":workspace"

[permissions.aquaman.network]
enabled = true
```

## With the hooks: no prefix

`aquaman init --agent codex` also writes hooks to `~/.codex/hooks.json`. Start `codex` and approve them in its startup review; Codex skips new hooks until you do. Shell commands in registered projects are then wrapped for you.

## Add a key

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

A dialog waits 90 seconds for you to type the token. Codex gets the reference, not the value. If the token is already in your vault, add `--from '<locator>'` and approve that item instead: [worked example with 1Password](claude-code.md#worked-example-two-tokens-that-are-already-in-1password), the same for Codex.

Your app does not change: it reads `GITHUB_TOKEN` from its environment, and holds it while it runs. In CI and production the same name is filled from that platform's secrets.

## Good to know

- Injected values are removed from the output of wrapped commands. When a command prints something else that looks like a secret, Codex gets the output with the secret taken out.
- Your `forbidden` rules (`~/.codex/rules/`) hold for the original command when the hook has wrapped it.
- If the daemon is not running, the hook refuses shell commands in the project. After a reboot run `aquaman init --agent codex --no-hooks` again, or [start it at login](autostart.md).
- For the model key of a provider you define yourself, see [helper commands](helper-commands.md).
- With the hooks, `aquaman coder doctor` checks them, their trust state and the sandbox profile. Without them, `init` says what the sandbox still needs.
