# Bitwarden keys for Claude Code and Codex, with a local log of each use

Your API keys stay in your Bitwarden vault. aquaman reads them through Bitwarden's own `bw` CLI when a command needs one, sets them for that command only, removes them from its output and logs each read on your machine.

## Set up

```bash
npm install -g aquaman-proxy aquaman-coder
bw login                                        # once: Bitwarden's own CLI
export BW_SESSION="$(bw unlock --raw)"          # Bitwarden asks for your master password
aquaman setup --backend bitwarden

cd ~/code/my-app
aquaman init --agent claude-code --no-hooks     # or: codex, grok-build, antigravity, copilot
aquaman unlock                                  # hand this shell's session to the daemon
```

`init` starts the daemon, registers the folder and installs a skill for the agent, which then runs commands that need a key as `aquaman-coder exec -- <command>`. Codex also needs [its sandbox opened](codex.md#set-up).

## Use a key that is already in Bitwarden

```bash
aquaman request aquaman://github/token      --env GITHUB_TOKEN      --from 'bw://GitHub/password'
aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --from 'bw://Stripe test/password'

aquaman-coder exec -- npm test
```

- Each `request` opens a dialog that names the item. You allow it and type nothing.
- The locator is `bw://<item id or exact name>/<field>`: `password`, `username`, `notes` or a custom field. If two items share a name, use the id.
- aquaman only reads a linked item. `aquaman credentials unlink github/token` removes the link.
- Without `--from` you type a new key, and aquaman stores it as `aquaman::<service>::<key>` in a folder named `aquaman`.

## The log

`aquaman audit tail` prints the newest entries, one per key handed out or refused:

```text
2026-12-11T10:33:09.285Z [CREDENTIAL_ACCESS] operator github read OK 200
2026-12-11T10:33:09.407Z [CREDENTIAL_ACCESS] operator stripe read FAIL 404: broker_ref_not_declared: stripe/secret_key
```

`aquaman audit verify` checks it. What an entry holds and what the check detects: [the audit log](configuration.md#the-audit-log).

## The Bitwarden session

`bw` reads only an unlocked vault, and unlocking takes your master password. aquaman never sees it.

- **`aquaman unlock`** hands a session to the running daemon. If the shell has a `BW_SESSION`, it hands that over; otherwise it starts Bitwarden's own `bw unlock` in your terminal.
- **It is kept in the daemon's memory**: not on disk, not printed, not in a command's arguments.
- **It lasts** until the daemon stops, you run `aquaman lock`, or Bitwarden ends it (`bw lock`, `bw logout`, another `bw unlock`). Then commands stop with `vault_locked` and the fix `Run: aquaman unlock`.
- **Values are cached for 15 minutes**, and not handed out once Bitwarden ended the session. `credentials.cacheTtlSeconds: 0` turns the cache off.
- **After a reboot** start the daemon again, or let the login item do it. It starts locked: [unlock after you log in](autostart.md#bitwarden-unlock-after-you-log-in).

## Good to know

- The command holds the real key while it runs; the agent, the transcript and your repository do not. To keep it out of the program as well, [route it through the proxy](app-through-proxy.md).
- `aquaman status` shows whether the vault is locked.
- Agents cannot unlock the vault: on `vault_locked`, tell the person to run `aquaman unlock`. [The contract](agent-setup.md).
