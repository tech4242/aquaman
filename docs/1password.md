# 1Password keys for Claude Code and Codex: one vault read per key, not one per command

With `op run` around each command, every command your agent runs starts the 1Password CLI, and with the desktop app each start can ask for Touch ID. With aquaman the commands ask a daemon on your machine, which reads each key from 1Password once and keeps it in memory for 15 minutes. The keys stay in 1Password.

## Set up

```bash
npm install -g aquaman-proxy aquaman-coder
aquaman setup --backend 1password               # the op CLI has to be signed in
aquaman daemon                                  # in a terminal of its own; approve 1Password once

cd ~/code/my-app                                # in another terminal
aquaman init --agent claude-code --no-hooks     # or: codex, grok-build, antigravity, copilot
```

`init` registers the folder and installs a skill for the agent, which then runs commands that need a key as `aquaman-coder exec -- <command>`. Codex also needs [its sandbox opened](codex.md#set-up).

## Use the items you already have

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN --from 'op://Private/GitHub/token'
aquaman request aquaman://npm/token    --env NPM_TOKEN    --from 'op://Private/npm/token'

aquaman-coder exec -- npm test
```

- Each `request` opens a dialog that names the item. You allow it and type nothing.
- The locator is 1Password's own: `op://<vault>/<item>/[<section>/]<field>`. An item whose name has other characters than letters, digits, spaces, `.`, `_` and `-` is addressed by its ID.
- aquaman only reads a linked item. `aquaman credentials unlink github/token` removes the link.
- Without `--from` you type a new key, and aquaman stores it in a 1Password vault named `aquaman`. [Choose another one](move-keys.md#which-1password-vault-or-folder).

## How often 1Password asks you

- **At most once per key per 15 minutes,** and for aquaman's own records in the vault. Later commands get the value from the daemon's memory. Change it with `credentials.cacheTtlSeconds` in `~/.aquaman/config.yaml`; `0` turns it off.
- **Run the daemon in a terminal of your own.** 1Password keeps a Touch ID approval for the terminal `op` runs in, for 10 minutes after its last use. A daemon without a terminal would ask on every read, so `aquaman init --agent` and `aquaman start` start one only with a service account, and the login item never does.
- **If you dismiss the prompt**, the request fails with `vault_prompt_dismissed` and the agent stops instead of trying again.

The cached value is only in the daemon's memory, and every command's read is still logged.

## No prompt at all: a service account

With `OP_SERVICE_ACCOUNT_TOKEN` set, `op` signs in as a [service account](https://developer.1password.com/docs/service-accounts/) and does not use the desktop app:

```bash
export OP_SERVICE_ACCOUNT_TOKEN=...             # in your own terminal, not in the agent's session
aquaman daemon &
```

- Give the account read access to the vault your items are in, and read and write access to the `aquaman` vault.
- The agent's commands never see the token. It is not written into a login item either, so start the daemon by hand.
- `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` win if they are set.

## Good to know

- The command holds the real key while it runs; the agent, the transcript and your repository do not. To keep it out of the program as well, [route it through the proxy](app-through-proxy.md).
- If `op run` is enough for you, it is the smaller tool: [what aquaman adds](claude-code.md#worked-example-two-tokens-that-are-already-in-1password).
- Agents: use `--from` only with a locator the person gave you. [The contract](agent-setup.md).
