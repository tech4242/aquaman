# Docker Sandboxes secrets from 1Password, Bitwarden or your keychain

Docker Sandboxes (`sbx`) already keeps credentials out of the sandbox: a proxy on your machine injects them and the agent sees a placeholder. By default the values come from your OS keychain. With aquaman they come from any vault it supports, only for references you approved, with a log entry for each read.

```bash
npm install -g aquaman-proxy
aquaman setup                                 # pick your vault
aquaman daemon &                              # start the daemon
aquaman credentials add github token          # store the secret, if it is not there yet
aquaman request aquaman://github/token        # allow handing it out, in a dialog

sbx secret set github \
  --command "$(command -v node) $(command -v aquaman) get aquaman://github/token" \
  --refresh on-demand
```

`sbx` runs the command from a background service without your shell's `PATH`, hence the absolute paths. Repeat the last two steps per service.

## A secret already in your vault

Link it in place of `credentials add`. You approve the item in a dialog:

```bash
aquaman credentials link github/token 'op://Private/GitHub/token'   # 1Password
aquaman credentials link github/token 'bw://GitHub/password'        # Bitwarden, after `aquaman unlock`
```

- aquaman only reads the item. The [other vaults' forms](agent-setup.md#an-item-that-is-already-in-the-vault) work the same way.
- `aquaman request` stays a step of its own: a link alone does not let `aquaman get` hand the value out.
- A changed value reaches `sbx` once the daemon's cache expires, 15 minutes by default with 1Password and Bitwarden.

**Bitwarden:** the daemon starts with the vault locked, and `aquaman unlock` opens it. Until then `aquaman get` prints nothing and exits non-zero. [How the session works](bitwarden.md#the-bitwarden-session).

## A service sbx does not know

Give the secret its hosts and variable name. For Stripe:

```bash
aquaman credentials add stripe secret_key
aquaman request aquaman://stripe/secret_key

sbx secret set-custom \
  --host api.stripe.com \
  --env STRIPE_SECRET_KEY \
  --command "$(command -v node) $(command -v aquaman) get aquaman://stripe/secret_key"
```

Since sbx 0.51 a custom secret without hosts is not substituted. Both forms were run with sbx 0.54.0.

## Good to know

- The value is handed to `sbx`, so this decides where secrets live and records who read them. It does not hide them from `sbx`.
- After a reboot `sbx` cannot read the secret until the daemon runs again: [start it at login](autostart.md).
- In a script, pass `--force` instead of piping a confirmation (sbx 0.48+).
- Cloud sandboxes cannot use this: Docker's documentation says their secret commands do not support `--command`.

## If you are an agent

Hand the setup to the person: it asks questions and takes the secret, hidden or in a dialog. Never ask for a secret in the conversation, and use a locator only if the person gave it to you.
