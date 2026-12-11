# Bitwarden keys for Claude Code and Codex, with a local log of each use

Your API keys stay in the Bitwarden vault you already have. aquaman reads them through Bitwarden's own `bw` CLI when a command your coding agent runs needs one, sets them for that command only, removes them from its output, and writes each read to a log on your machine. aquaman is open source and runs locally: it has no account and no server of its own, and the keys are not stored a second time.

## Set up

```bash
npm install -g aquaman-proxy aquaman-coder
bw login                                        # once: Bitwarden's own CLI
export BW_SESSION="$(bw unlock --raw)"          # Bitwarden asks for your master password
aquaman setup --backend bitwarden               # make Bitwarden aquaman's vault; press Enter to skip the provider keys

cd ~/code/my-app
aquaman init --agent claude-code --no-hooks     # or: --agent codex
aquaman unlock                                  # hand this shell's session to the daemon
```

`init` starts the aquaman daemon, registers the directory as a project and installs a skill that tells the agent how to use it. It writes nothing to the agent's settings. The agent then runs commands that need a key as `aquaman-coder exec -- <command>`. Codex also needs its sandbox to reach the daemon: [the setting is in the Codex guide](codex.md#set-up).

`aquaman unlock` needs aquaman 0.21.0 or later.

## Use a key that is already in Bitwarden

Do not type it again. Point a reference at the item, and name the variable your commands read:

```bash
aquaman request aquaman://github/token     --env GITHUB_TOKEN      --from 'bw://GitHub/password'
aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --from 'bw://Stripe test/password'

aquaman-coder exec -- npm test
```

- **Each `request` opens an approval dialog** that names the reference and the Bitwarden item. You allow it; nothing is typed. aquaman reads the item only after you agree.
- **The locator names one field of one item:** `bw://<item id or exact item name>/<field>`, where the field is `password`, `username`, `notes` or the name of a custom field. If two items have the same name, use the item id.
- **aquaman only reads a linked item.** It never changes or deletes it. `aquaman credentials unlink github/token` removes the link and leaves the item as it was.
- **You or the agent can run these.** The agent gets the reference, never the value. It should use a locator only if you gave it one, because the dialog shows you exactly what it wrote.

A key that is not in Bitwarden yet: leave out `--from`, and the dialog asks you to type it. aquaman then stores it in Bitwarden as an item named `aquaman::<service>::<key>`, in a folder named `aquaman`.

## The log

Every time a key is handed out or refused, the daemon appends one entry to its file under `~/.aquaman/audit/chains/`. `aquaman audit tail` prints the newest:

```text
2026-12-11T10:33:09.285Z [CREDENTIAL_ACCESS] operator github read OK 200
2026-12-11T10:33:09.407Z [CREDENTIAL_ACCESS] operator stripe read FAIL 404: broker_ref_not_declared: stripe/secret_key
```

That is the output of a run on 2026-12-11 with aquaman 1.0.0: one read that was allowed and one that was refused. The log is written by the daemon and has the same form with every vault; this run used the encrypted-file vault. The first entry as it is on disk:

```json
{"id":"6eef748d-ace3-40d8-ac75-21d035c7be41","seq":1,"timestamp":"2026-12-11T10:33:09.285Z","type":"credential_access","sessionId":"system","agentId":"system","data":{"service":"github","operation":"read","success":true,"caller":"operator","path":"/broker/resolve","status":200},"chain":{"id":"2026-12-11T10-33-09-285Z-a1bc5968"},"previousHash":"0000000000000000000000000000000000000000000000000000000000000000","hash":"452ac4957a5facab408e8e8fbcd71e744632d03e92da92f7a414988fa61395db"}
```

| Field | What it says |
|---|---|
| `timestamp` | When, in UTC |
| `data.service` | Which service's key: `github`, `stripe` |
| `data.operation` | `read`: the value was handed to a command or a helper. `use`: the proxy added the key to a request it forwarded. `rotate`: a key was stored or changed, or a dialog was answered |
| `data.caller` | Who asked: `operator` is the daemon's own socket, which only your user can open; `loopback` is an agent host that presented the local token; `route` is an app that was given a route token; `openshell` is the OpenShell driver |
| `data.path`, `data.status` | What was asked for and how it was answered. For a forwarded request, `data.method` is there too, and the path is the request's path without its query |
| `data.phase`, `data.request` | Forwarded requests only. Each is written twice under one `request` id: `intent` before it is sent, `outcome` when the answer is known |
| `data.success`, `data.error` | Whether it was handed out, and if not, the reason and the reference |
| `seq`, `previousHash`, `hash` | The entry's position in its file and its SHA-256 link to the entry before it |
| `chain` | Only in the first entry of a file: the file's name, and where the files before it ended |

An entry names the service, who asked and the kind of use.

`aquaman audit verify` checks the chain and compares the log with an anchor aquaman keeps in your vault. It detects an entry that was altered, inserted or deleted, and a log that was cut short before its anchored entry or replaced.

## The Bitwarden session

`bw` only reads a vault that is unlocked, and unlocking takes your master password. aquaman never asks for it and never sees it.

- **`aquaman unlock`** hands a session to the running daemon. In a shell that already has a `BW_SESSION`, it hands that one over. Otherwise it starts Bitwarden's own `bw unlock`, which asks for the master password in your terminal.
- **The session is kept in the daemon's memory.** It is not written to disk, not printed, and not put into a command's arguments.
- **It lasts** until the daemon stops, until `aquaman lock`, or until Bitwarden ends it (`bw lock`, `bw logout`, or another `bw unlock`). After that a command that needs a key stops with the code `vault_locked` and the fix `Run: aquaman unlock`. The daemon does not have to be restarted.
- **Values are cached in the daemon's memory for 15 minutes** by default, so a busy session does not start `bw` for every command. A cached value is not handed out after Bitwarden ended the session: before it answers from memory the daemon looks at whether `bw`'s data file changed, and asks `bw` when it did and at least once a minute. Where it finds no data file it asks `bw` every time. `credentials.cacheTtlSeconds: 0` in `~/.aquaman/config.yaml` turns that off.
- **After a reboot** the daemon is gone unless you installed the login item (`aquaman service install`), and it starts locked either way: [Bitwarden: unlock after you log in](autostart.md#bitwarden-unlock-after-you-log-in).

## Good to know

- **The command holds the real key while it runs.** The agent, the transcript and your repository do not. To keep a key out of the program as well, route the program through aquaman's proxy: [Keep an API key out of the app your agent builds](app-through-proxy.md).
- **Docker Sandboxes** can take the same Bitwarden items through aquaman: [guide](docker-sandboxes.md).
- `aquaman doctor` and `aquaman status` show whether the daemon's vault is locked.

## If you are an agent

- **You cannot unlock the vault.** `aquaman unlock` needs a terminal and the person's master password. On `vault_locked`, tell the person to run it and carry on with what needs no credential.
- **Never ask for a key in the conversation.** Run `aquaman request <ref> --env NAME`, with `--from '<locator>'` only when the person gave you the locator.
- **Run commands that need a key** as `aquaman-coder exec -- <command>`. A value shown as `[REDACTED:injected-value]` is set; do not try to print it.
- The full contract, with statuses and exit codes: [agent setup](agent-setup.md).

More: [Claude Code guide](claude-code.md) · [Codex guide](codex.md) · [main README](../README.md)
