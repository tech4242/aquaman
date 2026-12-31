# Using aquaman from an AI agent

This page is the contract for a coding agent (Claude Code, Codex, Grok Build, Antigravity, Copilot CLI): the commands, their JSON and their exit codes. None of them prompts in the terminal. Secrets stay in the user's vault; you work with references such as `aquaman://github/token`.

Needs Node.js 18 or later on macOS, Linux or WSL2, and aquaman 2.0.0 or later (`aquaman --version`). For OpenClaw, Hermes, Docker Sandboxes and OpenShell the setup is the person's: see their guides.

## Rules

- Never ask the user to paste a secret into the conversation, and never write one into a file, a command line or a commit.
- Do not create `.env` files that hold secrets. If the project has one with keys in it, do not open it: offer `aquaman scan . --json` and `aquaman move .env --json` ([guide](move-keys.md)).
- Write the app to read its keys from the environment (`process.env.GITHUB_TOKEN`), as you would anyway.
- On `declined`, stop. Do not ask again and do not work around it.

## When to propose it

**Do**, when a task needs a secret you do not have and the alternative is a paste or a `.env` file.

**Do not**, when the host's own CLI is signed in and can do the task (`gh`, `wrangler`), the user has said how secrets are handled, the work runs in CI or on a server, or the user has 1Password and only needs variables for local commands (`op run` does that).

Ask before you install or run anything. Say that it installs two npm packages, starts a local daemon and registers this folder, and give them [what they are agreeing to](approve.md). If `aquaman coder status --json` already shows this folder as a project, go to step 2.

## 1. Set up the project

```bash
npm install -g aquaman-proxy aquaman-coder    # not the npm package named `aquaman`, an unrelated project
cd <the project directory>
aquaman init --agent claude-code --no-hooks --json       # or: codex, grok-build, antigravity, copilot
```

| Form | In the agent's settings | How a command gets its keys | `mode` |
|---|---|---|---|
| `--no-hooks` | Nothing changes | You run it as `aquaman-coder exec -- <command>` | `exec` |
| without it | A user-level hook that wraps shell commands in registered projects and approves none (in Codex it answers the prompt for what it wraps) | By itself, after a restart of the session | `hook` |

Use `--no-hooks` unless the user asked for the hook. `init` never asks for a secret and is safe to repeat. It refuses the home directory as a project. A hook that is already installed, for example by Connect in the Mac app, stays, and `mode` is then `hook`.

| Field | Meaning |
|---|---|
| `ok` | `true` when everything is in place |
| `config` | `path`, `created`, and the vault `backend` |
| `daemon` | `running`, `started` (by this run), `socket`, `log` |
| `project` | `name`, `path`, `created` |
| `mode`, `run` | `exec` or `hook`; with `exec`, the prefix to use |
| `hooks` | The settings file, whether the hook is `installed`, whether this run `changed` it |
| `skill`, `agents_file` | The files written, and whether they changed |
| `human_steps` | What only a person can do, such as restarting the session or trusting hooks in Codex. **Pass them on.** One about `aquaman service install` is an offer, not an unfinished setup |
| `loopback` | With `--loopback`: `enabled`, `url`, `changed`, `daemon_restarted` |
| `service` | With `--service`: `status` and its details ([autostart](autostart.md#a-person-decides)). `ok` does not depend on it |
| `vault` | On Bitwarden: `locked` or `unlocked` |
| `approvals` | On Linux: `ready` or `not_ready` ([below](#approvals-on-linux)) |
| `next` | The command to ask for a credential |
| `error`, `fix` | When `ok` is `false` |

Exit code 0 on success, 1 on failure.

## 2. Ask for a credential

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN --json
```

A dialog opens on the user's machine. They type the value or approve a stored one. **Tell them to look for it before you run this**: the command waits 90 seconds (`--timeout`, 10 to 600). `--env` binds the variable for the project you run it in.

| `status` | Exit | Meaning | What to do |
|---|---|---|---|
| `ready` | 0 | Stored and approved already; nobody was asked | Continue |
| `stored` | 0 | The user typed it | Continue |
| `approved` | 0 | It was stored; the user allowed its use | Continue |
| `linked` | 0 | The user allowed the item `--from` names | Continue |
| `declined` | 2 | The user said no. There is no `fix` | Stop and ask how to proceed |
| `pending` | 3 | Nobody answered, or nobody could be asked | Ask once more if the user is there; otherwise give them the `fix` |
| `error` | 4 | The daemon is not running, or refused: see `code` | Run step 1, then retry |
| `error` | 1 | The command was wrong, or `--env` was used outside a project | Read `error` and `fix` |

| Field | Present |
|---|---|
| `status`, `ref` | Always |
| `env` | With `--env`, on success |
| `reason` | On `declined` and `pending` |
| `fix` | On `pending` and `error`: a command that gets past the problem. For `pending` it is for the user's own terminal |
| `error`, `code` | On `error` |
| `via_proxy` | With `--via-proxy`, on success: `url_env`, `base_path` |
| `env_error` | The credential is usable but the binding failed; `fix` has the command |

```json
{ "status": "stored", "ref": "aquaman://github/token", "env": "GITHUB_TOKEN" }
```

```json
{ "status": "error", "ref": "aquaman://github/token", "error": "The vault is locked, so nothing can be stored or approved yet", "code": "vault_locked", "fix": "Run: aquaman unlock" }
```

- Branch on `status` and the exit code; the wording of the texts can change.
- One reference per call. The daemon shows one dialog at a time, at most six in ten minutes, and does not ask again about a declined reference for ten minutes.
- **`vault_locked`:** the user runs `aquaman unlock` in a terminal; you cannot. Until then nothing that needs a key works.
- **`vault_prompt_dismissed`:** 1Password asked and nobody approved. Tell the user, and retry only when they are ready.
- A reference is `aquaman://<service>/<key>`: any lowercase service name, then a key such as `token`, `api_key` or `secret_key`.

### An item that is already in the vault

If the user keeps the secret in their password manager, point the reference at it. Nothing is typed:

```bash
aquaman request aquaman://github/token --from 'op://Private/GitHub/token' --env GITHUB_TOKEN --json
```

**Use only a locator the user gave you.** The dialog shows it exactly as you wrote it. The form belongs to the vault in use:

| Vault | Locator |
|---|---|
| 1Password | `op://<vault>/<item>/[<section>/]<field>` |
| Bitwarden | `bw://<item id or exact name>/<field>`: `password`, `username`, `notes` or a custom field |
| HashiCorp Vault | `vault://<mount>/<path>#<field>` (KV v2) |
| macOS Keychain, libsecret | `keychain://<service>/<account>` |
| KeePassXC | `keepassxc://<Group/.../Entry title>#<field>`, default `Password` |
| Keeper | `keeper://<record UID>/<field>`, default `password` |
| encrypted file, systemd-creds | None: these hold only what aquaman wrote |

At most 200 printable ASCII characters. A `/` inside a name is `%2F` in `bw://` and `keychain://`, in a KeePassXC entry and in a `vault://` mount. In `op://`, address such an item by its ID.

- The item is not read, or checked to exist, before the user agrees.
- aquaman only reads a linked item. `aquaman credentials unlink <ref>` removes the link; `add` and `delete` are refused for it.
- The link is in `config.yaml` and the approval in the vault. A line written into the file by hand reads nothing.

| `code` | Exit | Meaning |
|---|---|---|
| `link_invalid_locator` | 1, or 4 for characters outside ASCII | It does not parse. `fix` shows the form |
| `link_backend_mismatch` | 1 | It belongs to another vault |
| `link_unsupported_backend` | 1 | This vault takes no links |
| `link_exists` | 4 | The reference is linked to another item. The user removes that link first |
| `link_unreadable` | 4 | Nothing could be read there. Ask the user for the right locator |
| `link_value_stored` | 4 | aquaman already stores a value under this reference. Request it without `--from` |

`aquaman credentials link <ref> <locator>` links without allowing commands to get the value: for requests aquaman forwards, or before a separate `aquaman request`. Exit codes: 0 linked, 2 denied, 3 nobody answered, 1 refused or no daemon.

### Approvals on Linux

On Linux an approval is the user's account password, asked by polkit. That needs one root step per user and machine, which you cannot do:

```bash
sudo aquaman polkit install
```

- Until then every approval is `pending` with that command as `fix`.
- The password is asked in the user's desktop, or in the terminal the command was run in. Without either, the answer is `pending`.
- Typing a new value needs a desktop session (`zenity`). Without one, the user stores it with `aquaman credentials add` and you request it afterwards.
- `aquaman polkit status` says whether approvals can be asked for. Run on polkit 0.105, 122 and 127 with the password typed at a terminal.

## 3. Use it

**`mode: exec`:** run a command that needs a key as `aquaman-coder exec -- npm test`. The variables are set for that command only.

**`mode: hook`:** run commands as usual once the user has restarted the session (Codex: trusted the hooks). Until then use the prefix.

- In output a value appears as `[REDACTED:injected-value]`. That means it is set. Do not try to print or decode it.
- **The prefix is not a way around permission rules.** If a command would be refused or need approval without it, ask.
- A variable whose key is missing is left unset with a line on stderr, and the command still runs if another key of the project is available. If none is, `exec` does not run it and exits 1.
- The command, and the app it starts, hold the real value while they run.

## Keep the key out of the app too

```bash
aquaman init --agent claude-code --no-hooks --loopback --json
aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --via-proxy STRIPE_API_BASE --json
```

The app gets a local token in `STRIPE_SECRET_KEY` and aquaman's address in `STRIPE_API_BASE`, and aquaman adds the real key. Prefer this when the client accepts a base URL, and tell the user that `--loopback` opens a listener on `127.0.0.1`. A route that cannot work stops with exit 1 before any dialog. [Clients, services and limits](app-through-proxy.md).

## CI and production

aquaman is for one person's machine. In CI and production set the same variable names from that platform's secret store; `aquaman coder status --json` lists them under `env`. Commit a `.env.example` with the names and no values.

## Check and diagnose

```bash
aquaman coder status --json    # { current_project, projects: [{ name, paths, env }], agents: [{ name, connected, problem }], broker: { reachable, socket } }
aquaman coder doctor --json    # { ok, issues, checks: [{ name, ok, detail, fix }] }, exit 1 if any check fails
```

**The daemon is not running** after a reboot, unless it [starts at login](autostart.md). `exec` then stops and the hook refuses shell commands, but never aquaman's own. Run `init` again to start it. Do not run `aquaman daemon` yourself: it does not return.

- **1Password's desktop app:** `init` does not start the daemon. The user runs `aquaman daemon` in a terminal of their own ([why](1password.md#how-often-1password-asks-you)).
- **Starting at login:** `--service` asks the user in a dialog. Propose it only when they want it.
- **Sandboxes:** Codex needs [a permissions profile](codex.md#set-up). In Claude Code on macOS the hook setup allows the socket. In Antigravity, Copilot CLI and the Grok Build app a sandboxed command runs without its keys and says so; if it needs one, ask to run it outside the sandbox.

## What init changes

| Where | What |
|---|---|
| `~/.aquaman/` | `config.yaml` if missing, `projects.yaml`, the audit log, the daemon's socket and log |
| A background process | `aquaman daemon`, until logout |
| `~/.claude/skills/aquaman-credentials/` or `~/.agents/skills/aquaman-credentials/` | The skill |
| `CLAUDE.md` or `AGENTS.md` in the project | A block between `<!-- aquaman:start -->` and `<!-- aquaman:end -->` |
| The agent's hook file | **Not with `--no-hooks`.** User level, and it acts only in registered projects, apart from removing secrets from tool output. For Claude Code on macOS also one sandbox entry for aquaman's socket |
| A listener on `127.0.0.1` | **Only with `--loopback`** |
| A login item | **Only with `--service`**, after the user allowed it |

The hook files: `~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.gemini/config/hooks.json`, `~/.copilot/hooks/aquaman.json`, and for Grok Build `~/.grok/hooks/aquaman.json` and `~/.cursor/hooks.json`.

**Vault.** A new config uses the macOS Keychain; on Linux [the first that fits](configuration.md#vaults). For another, the user runs `aquaman setup` first. If `init` asks for `AQUAMAN_ENCRYPTION_PASSWORD`, the user chooses it: do not make one up.

**Undo.**

```bash
aquaman coder setup claude-code --uninstall    # the hook; or: codex, grok-build, antigravity, copilot
aquaman coder project remove <name>            # the project and its bindings
aquaman stop                                   # the daemon
```

Then delete the skill folder and the marked block. Stored keys stay until `aquaman credentials delete <service> <key>`.
