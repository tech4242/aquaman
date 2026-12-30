# 1Password keys for Claude Code and Codex: one vault read per key, not one per command

With `op run` around each command, every command your coding agent runs starts the 1Password CLI, and in desktop-app mode each start can ask for Touch ID. With aquaman the agent's commands ask a daemon on your machine. The daemon reads each key from 1Password once and keeps the value in its memory for 15 minutes, so the number of vault reads follows the number of keys, not the number of commands. The keys stay in 1Password and are not copied into a `.env` file.

## Set up

```bash
npm install -g aquaman-proxy aquaman-coder
aquaman setup --backend 1password               # the op CLI has to be signed in; press Enter to skip the provider keys

cd ~/code/my-app
aquaman init --agent claude-code --no-hooks     # or: codex, grok-build, antigravity, copilot
```

`init` starts the aquaman daemon, registers the directory as a project and installs a skill that tells the agent how to use it. It writes nothing to the agent's settings. The agent then runs commands that need a key as `aquaman-coder exec -- <command>`. Codex also needs its sandbox to reach the daemon: [the setting is in the Codex guide](codex.md#set-up).

## Use the items you already have

Point a reference at each item, and name the variable your commands read. Requires aquaman 1.0.0 or later.

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN --from 'op://Private/GitHub/token'
aquaman request aquaman://npm/token    --env NPM_TOKEN    --from 'op://Private/npm/token'

aquaman-coder exec -- npm test
aquaman-coder exec -- npm publish --dry-run
```

- **Each `request` opens an approval dialog** that names the reference and the 1Password item. You allow it; no key is typed. aquaman reads the item only after you agree.
- **The locator is 1Password's own secret reference:** `op://<vault>/<item>/[<section>/]<field>`. An item with a `/` in its name is addressed by its ID.
- **aquaman only reads a linked item.** It never changes or deletes it. `aquaman credentials unlink github/token` removes the link and leaves the item as it was.
- **You or the agent can run these.** The agent gets the reference, never the value. It should use a locator only if you gave it one, because the dialog shows you exactly what it wrote.

A key that is not in 1Password yet: leave out `--from`, and the dialog asks you to type it. aquaman stores it in a 1Password vault named `aquaman`, which it creates if it is missing, as an item titled `aquaman-<service>-<key>`.

## How often 1Password is asked

- **Once per key per 15 minutes, at most.** The first command that needs `GITHUB_TOKEN` makes the daemon start `op` for that item. Every later command within 15 minutes gets the value from the daemon's memory, and `op` is not started. With the two keys above, a session of a hundred commands reads those two items at most twice per 15 minutes. aquaman's own records in the same vault are read and written on the same schedule.
- **In desktop-app mode, each of those reads can ask you to unlock.** That is 1Password checking that you are there, and aquaman does not remove it. It makes it happen per key and per 15 minutes.
- **Start the daemon in a terminal of your own.** 1Password keeps a Touch ID approval for the terminal `op` runs in, for 10 minutes after its last use. The daemon starts `op` in its own terminal, so you approve once and the reads after it go through. A daemon with no terminal (started by an agent, or as a login item) has nothing to keep the approval for, and every read asks again; `aquaman init --agent` therefore does not start the daemon on this backend and tells you to. For a daemon with no terminal, use a service account (below).
- **A prompt you dismiss is answered as such:** the request fails with the code `vault_prompt_dismissed` and says to approve the prompt and ask once more, so an agent stops instead of trying again.
- **The window is yours to set:** `credentials.cacheTtlSeconds` in `~/.aquaman/config.yaml`, or `AQUAMAN_CACHE_TTL`. `0` turns the cache off.
- **What the cache changes:** for those 15 minutes a command gets the key without you being asked again. The value is held only in the daemon's memory, is never written to disk, and is dropped when the daemon stops.
- **Every command's read is still logged**, cached or not: `aquaman audit tail`.

The cache is tested in the repository: many requests produce one read of the vault and one audit entry each ([`cache-residency.test.ts`](../test/compliance/cache-residency.test.ts)).

## No prompt at all: a service account

1Password's documentation says that with `OP_SERVICE_ACCOUNT_TOKEN` set, `op` signs in as a [service account](https://developer.1password.com/docs/service-accounts/) and does not use the desktop app. The daemon starts `op` with its own environment, so a daemon started from a shell that has the token reads that way:

```bash
export OP_SERVICE_ACCOUNT_TOKEN=...             # in your own terminal, not in the agent's session
aquaman daemon &
```

- **Give the account only the vaults it needs:** read access to the vault your items are in, and read and write access to the `aquaman` vault, where aquaman keeps what it stores itself, its record of the links you approved and the anchor of its log.
- **The agent's commands never see the token.** It is in the daemon's environment; the commands talk to the daemon over a Unix socket.
- **The login item does not carry it.** `aquaman service install` writes no secret into the unit, so with a service account the daemon is started by hand from a shell that has the token. Without one, a login item has no terminal and asks on every read, so on this backend start the daemon in a terminal instead.
- If `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` are set, `op` uses those first.
- `aquaman doctor` prints this advice when the 1Password backend is in use and it finds neither.

## Good to know

- **The command holds the real key while it runs.** The agent, the transcript and your repository do not. To keep a key out of the program as well, route the program through aquaman's proxy: [Keep an API key out of the app your agent builds](app-through-proxy.md).
- **If `op run` is enough for you**, it is the smaller tool: [what aquaman adds to it](claude-code.md#worked-example-two-tokens-that-are-already-in-1password).
- **After a reboot** the daemon is gone unless you installed the login item: [Start the aquaman daemon at login](autostart.md).

## If you are an agent

- **Never ask for a key in the conversation.** Run `aquaman request <ref> --env NAME`, with `--from 'op://...'` only when the person gave you the locator.
- **Run commands that need a key** as `aquaman-coder exec -- <command>`. A value shown as `[REDACTED:injected-value]` is set; do not try to print it.
- The full contract, with statuses and exit codes: [agent setup](agent-setup.md).

More: [Claude Code guide](claude-code.md) · [Codex guide](codex.md) · [main README](../README.md)
