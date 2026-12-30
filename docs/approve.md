# Your agent asked to use aquaman

Your coding agent needs an API key or token for the task you gave it. Instead of asking you to paste the key into the conversation, it is proposing aquaman: a small open-source tool that runs on your machine, keeps the key in the vault you already use, and sets it for the commands that need it. The agent works with a reference such as `aquaman://github/token`; the value goes to those commands, not into the conversation.

This page is what you are agreeing to.

## What gets installed and changed

If you say yes, the agent runs two things:

```bash
npm install -g aquaman-proxy aquaman-coder
aquaman init --agent claude-code --no-hooks        # or: codex, grok-build, antigravity, copilot
```

| Where | What |
|---|---|
| Global npm packages | `aquaman-proxy` and `aquaman-coder`. Published from GitHub Actions with provenance; no install scripts |
| `~/.aquaman/` | A config file, the list of projects, an audit log, and the daemon's socket and log |
| A background process | `aquaman daemon`, running as you until you log out or reboot. It starts at every login only if you approve that (`aquaman service install`, [autostart](autostart.md)) |
| `~/.claude/skills/aquaman-credentials/` (Claude Code) or `~/.agents/skills/aquaman-credentials/` (Codex, Grok Build, Antigravity, Copilot CLI) | A short instruction file that tells the agent to use aquaman when it needs a credential |
| `CLAUDE.md` or `AGENTS.md` in this project | A short marked block saying the project uses aquaman |

Nothing is written to your agent's settings and no permission prompt changes. There is no account and no telemetry, and nothing is sent anywhere except the API calls your own commands make.

## What you will see

When the agent asks for a key, a system dialog titled "aquaman" opens on your screen. It names the credential, for example `github/token`, says what happens to the value if you agree, and says where the request came from. You type the value and choose "Store in vault", or you choose "Cancel".

- The value goes from the dialog into your vault: the macOS Keychain by default on a Mac, or 1Password, Bitwarden, HashiCorp Vault, KeePassXC, Keeper, systemd-creds or an encrypted file.
- The agent is told `stored` and gets the reference. If you cancel, it is told `declined` and is instructed not to ask again or work around it.
- On macOS aquaman never asks for your login, Apple ID or password-manager password. A dialog that does is not this one.
- On Linux the approval is your account password, asked by your system's own prompt (polkit) after a one-time `sudo aquaman polkit install`: [Approvals on Linux](agent-setup.md#approvals-on-linux).

**If the key is already in your vault.** You can give the agent the item's address instead of typing the key again, for example `op://Private/GitHub/token` for 1Password ([the form for each vault](agent-setup.md#an-item-that-is-already-in-the-vault)). The dialog then asks for approval and no key is typed. It names the credential, shows the item address the agent sent on its own line, and has "Allow" and "Deny". Read that line: it is the item aquaman will read. If you choose "Allow":

- aquaman reads that one field of that one item, now and each time the credential is used. It did not read it, or check that it exists, before you agreed.
- aquaman does not change or delete the item, and does not copy the value into a second vault entry. It records the address in `~/.aquaman/config.yaml`, and your approval of it in one hidden item of its own in the vault (`aquaman_internal/link_approvals`). An address that is in the file without that approval is not read.
- What the agent's commands can do with the value is the same as for a key you typed, and the dialog says which case applies.

If you choose "Deny", nothing is read and nothing is recorded.

After that the agent runs commands that need the key as `aquaman-coder exec -- <command>`. The command gets the key in its environment for as long as it runs, and where the key would appear in its output the agent sees `[REDACTED:injected-value]`.

## What the agent can and cannot do afterwards

- It can run commands in this project that use the key. Those commands hold the real value while they run, the same as with a `.env` file.
- The value is not put in the conversation, the transcript or any file in your repository. aquaman hands it to this project's commands; where it would appear in a command's output, the agent sees a redaction marker.
- Every use is written to a log on your machine: `aquaman audit tail`.

aquaman keeps the key out of the conversation. It is not a sandbox and does not separate programs running as you: [what aquaman does not do](compare.md#what-aquaman-does-not-do).

## Two things the agent may ask for later

- **A hook, so commands need no prefix.** `aquaman init` without `--no-hooks` installs a user-level hook in your agent's settings that wraps every shell command in registered projects. Claude Code goes on asking you about those commands as your own permission rules have it; Codex needs the hook to approve what it wraps, so there it answers the prompt. It is more convenient and changes more; say yes only if you want that.
- **Keeping the key out of your app as well.** With `--loopback` and `--via-proxy` the app talks to a local proxy and holds a local token instead of the key. This opens a listener on `127.0.0.1` that only answers requests carrying aquaman's own tokens. See [Keep an API key out of the app a coding agent builds](app-through-proxy.md).

## Undo

```bash
aquaman coder project remove <name>            # forget the project and its bindings
aquaman stop                                   # stop the daemon
aquaman credentials delete <service> <key>     # remove a stored credential
aquaman credentials unlink <service>/<key>     # stop reading an item of your own and remove your approval; the item is not touched
npm uninstall -g aquaman-proxy aquaman-coder
```

Then delete the skill directory, the marked block in `CLAUDE.md` or `AGENTS.md`, and `~/.aquaman`.

Details of every command and field: [Using aquaman from an AI agent](agent-setup.md).
