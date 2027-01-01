# Your agent asked to use aquaman

Your coding agent needs an API key for the task you gave it. Instead of asking you to paste the key into the chat, it proposes aquaman: a small open source tool that runs on your machine, keeps the key in the vault you already use, and sets it only for the commands that need it. The agent works with a reference such as `aquaman://github/token`.

This page is what you are agreeing to.

## What gets installed and changed

```bash
npm install -g aquaman-proxy aquaman-coder
aquaman init --agent claude-code --no-hooks        # or: codex, grok-build, antigravity, copilot
```

| Where | What |
|---|---|
| Global npm packages | `aquaman-proxy` and `aquaman-coder`, published from GitHub Actions with provenance |
| `~/.aquaman/` | Config, the list of projects, the audit log, the daemon's socket |
| A background process | `aquaman daemon`, running as you until you log out. It starts at login only if you [approve that](autostart.md) |
| `~/.claude/skills/aquaman-credentials/` or `~/.agents/skills/aquaman-credentials/` | A short instruction file for the agent |
| `CLAUDE.md` or `AGENTS.md` in this project | A short marked block saying the project uses aquaman |

Your agent's settings and permission prompts do not change. There is no aquaman account and no telemetry. What goes out is the API calls your own commands make and, if your vault is an online one, the traffic to it.

## What you will see

When the agent asks for a key, a system dialog titled "aquaman" opens. It names the credential, says what happens if you agree and where the request came from.

- **A new key:** you type it and choose "Store in vault". It goes from the dialog into your vault: the macOS Keychain by default on a Mac.
- **A key already in your vault:** the agent can send the item's address, for example `op://Private/GitHub/token` ([forms](agent-setup.md#an-item-that-is-already-in-the-vault)). Nothing is typed. Read the address in the dialog: it is the item aquaman will read, now and each time the key is used. aquaman never changes, copies or deletes that item.
- **You cancel:** the agent is told `declined` and instructed not to ask again. Nothing is read or recorded in the vault.

On macOS aquaman never asks for your login, Apple ID or password-manager password; a dialog that does is not this one. On Linux the approval is your account password, asked by the system ([approvals on Linux](agent-setup.md#approvals-on-linux)).

## What the agent can do afterwards

- Run commands in this project that use the key: `aquaman-coder exec -- <command>`. The command holds the real value while it runs, as with a `.env` file.
- It does not see the value. In a command's output it reads `[REDACTED:injected-value]`, and the key is not in the chat, the transcript or your repository.
- Every use is logged on your machine: `aquaman audit tail`.

aquaman is not a sandbox: [what it does not do](compare.md#what-aquaman-does-not-do).

## Two things the agent may ask for later

- **A hook, so commands need no prefix.** `aquaman init` without `--no-hooks` adds a hook to your agent's settings that wraps every shell command in registered projects. Your permission rules go on applying. With Codex the hook also answers the prompt for what it wraps.
- **Keeping the key out of your app as well.** With `--loopback` and `--via-proxy` the app holds a local token and aquaman adds the key to its requests ([guide](app-through-proxy.md)). This opens a listener on `127.0.0.1` that forwards only requests carrying aquaman's own tokens.

## Undo

If you moved keys out of `.env` files, [put them back first](move-keys.md#stop-using-aquaman): the apps need aquaman running until then.

```bash
aquaman keys                                   # moved keys; then: aquaman keys restore <id>
aquaman coder setup claude-code --uninstall    # the hook, if you added it; or: codex, grok-build, ...
aquaman service uninstall                      # the login item, if you added it
aquaman coder project remove <name>            # forget the project
aquaman stop                                   # stop the daemon
aquaman credentials delete <service> <key>     # remove a stored key
aquaman credentials unlink <service>/<key>     # stop reading an item of yours; the item stays
npm uninstall -g aquaman-proxy aquaman-coder   # or: brew uninstall aquaman-app aquaman
```

Then delete the skill folder, the marked block in `CLAUDE.md` or `AGENTS.md`, and `~/.aquaman`.
