# Start the aquaman daemon at login

`aquaman daemon` runs until you log out. A login item starts it at every login and restarts it if it crashes:

```bash
aquaman service install      # asks one y/N question, then installs and starts it
aquaman service status
aquaman service uninstall    # stops it and removes the file
```

All take `--json`. `install --dry-run` prints the file and changes nothing.

## What is installed

| | macOS | Linux |
|---|---|---|
| Kind | launchd agent `sh.aquaman.daemon` | systemd user unit `aquaman.service` |
| File | `~/Library/LaunchAgents/sh.aquaman.daemon.plist` | `~/.config/systemd/user/aquaman.service` |
| Restarts | unless the daemon exits cleanly | when it fails |
| Log | `~/.aquaman/daemon.log` | `journalctl --user -u aquaman.service` |

- The file holds a `PATH` and, if you set one, `AQUAMAN_CONFIG_DIR`. Never a secret.
- It names Node and aquaman by absolute path. After moving either, run `install` again; `status` says when it is needed.
- A daemon that is already running is replaced. `aquaman stop` still works, until the next login.

## A person decides

An agent may run `aquaman service install`, so it installs only after a yes: one y/N at a terminal, otherwise a dialog that names the program and says how to remove it. No flag skips the question.

| Status | Exit code | Meaning |
|---|---|---|
| `installed` | 0 | Installed and loaded. `runs` says so when it is another copy of aquaman than the one you ran |
| `already_installed` | 0 | Nothing to do; nobody was asked |
| `dry_run` | 0 | Nothing was changed |
| `declined` | 2 | A person said no |
| `pending` | 3 | Nobody could be asked. `fix` is the step for a person |
| `error` | 4 | The proxy on the socket does not take the question |
| `error` | 1 | Refused, or a system tool failed. `error` and `fix` say which |

`aquaman init --agent <agent> --service` asks for the same after setup and reports it as `service`.

## Bitwarden: unlock after you log in

`bw` needs a session that only your master password produces, and the login item holds no secret. So the daemon starts with the vault locked, and answers `vault_locked` until you run this once in a terminal:

```bash
aquaman unlock
```

Bitwarden asks for the password, not aquaman, and the session stays in the daemon's memory ([how it works](bitwarden.md#the-bitwarden-session)).

| Exit code | Meaning |
|---|---|
| 0 | Unlocked, now or already |
| 1 | Cannot run here: another vault, no terminal, or `bw` missing or not logged in |
| 2 | Bitwarden did not unlock: wrong password, or you cancelled |
| 3 | The daemon is not running |
| 4 | The daemon refused the session |

- **While locked**, an agent's commands run without the project's keys. Claude Code, Codex and Grok Build are told why. `aquaman-coder exec` and `aquaman request` stop with the same fix.
- **`aquaman lock`** makes the daemon forget the session and its cached values. To end the session everywhere, run `bw lock`.
- **Commands that read the vault from your shell** (`setup`, `credentials add`, `list`, `delete`, `unlink`, `audit verify`) need a session there. Use one for both: `export BW_SESSION="$(bw unlock --raw)"`, then `aquaman unlock`. Unlocking twice ends the first session.

## Limits

- **`encrypted-file` and `1password` are refused.** The first needs its password in the environment, which would have to be stored on disk; the second would ask for Touch ID on every read without a terminal. Start the daemon by hand there.
- **Your shell's variables do not reach it.** `VAULT_TOKEN` or `OP_SERVICE_ACCOUNT_TOKEN` exported in a shell is not there; `install` lists the names (`env_not_passed`).
- **Linux without a login session** needs lingering: `loginctl enable-linger <user>`. aquaman says so and does not run it.
- **On a Mac without a desktop session** there is no dialog: run the command in a terminal. On Linux the dialog is a prompt for your account password ([setup](agent-setup.md#approvals-on-linux)).

## If you are an agent

Propose this only when the person runs an always-on host or asks why the daemon was gone. Run `aquaman service install --json`; on `declined` stop, on `pending` pass on the `fix`. Do not write the file yourself. `aquaman unlock` is for the person: it needs a terminal and their master password.
