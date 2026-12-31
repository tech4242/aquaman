# Keep provider keys out of the Hermes agent process

Hermes reads provider keys from its environment. With aquaman it gets a local token instead, and a proxy on your machine adds the real key from your vault.

**In the Mac app:** open **Hermes** and press **Connect**. It shows what will change first.

**In a terminal:**

```bash
hermes plugins install aquaman --enable    # the plugin, from the Hermes plugin catalog
npm install -g aquaman-proxy               # the proxy it talks to
aquaman setup                              # pick your vault
aquaman credentials add anthropic api_key  # and/or: openai api_key
aquaman hermes setup                       # turn on the local listener, point Hermes at it
aquaman daemon &                           # start the proxy
aquaman hermes doctor                      # verify
```

The proxy does the work and is installed separately. The plugin adds `/aquaman-status`, an `aquaman_status` tool, a check at session start and a source for project secrets.

## What setup changes

`aquaman hermes setup` stores six settings by running `hermes config set` for each (`--dry-run` prints them):

```bash
AQUAMAN_LOOPBACK_URL=http://127.0.0.1:8585
AQUAMAN_LOOPBACK_TOKEN=aqm_lb_...
ANTHROPIC_BASE_URL=http://127.0.0.1:8585/anthropic
ANTHROPIC_API_KEY=aqm_lb_...
OPENAI_BASE_URL=http://127.0.0.1:8585/openai/v1
OPENAI_API_KEY=aqm_lb_...
```

- The "keys" are the listener's token, which the proxy swaps for the real key. Your choice of provider and model stays as it is.
- Setup and the plugin never open Hermes's `.env`. Setup asks Hermes for these six names only (`hermes config get <NAME> --raw`).
- **A real key already in Hermes stops setup.** `aquaman move hermes` moves it into your vault and changes the settings in one go ([guide](move-keys.md#hermes-and-openclaw)). By hand: store it, then `aquaman hermes setup --replace-keys`.
- **A key already in your vault** can be linked: `aquaman credentials link openai/api_key '<locator>'` ([forms](agent-setup.md#an-item-that-is-already-in-the-vault)).

## Project secrets

The plugin can also read secrets such as a GitHub token from your vault when Hermes starts (Hermes 0.18.1 or later). Bind them in `~/.hermes/config.yaml`:

```yaml
secrets:
  aquaman:
    enabled: true
    env:
      GITHUB_TOKEN: aquaman://github/token
```

Then store the secret and approve it with `aquaman request aquaman://github/token`. They reach the processes Hermes starts from then on, not the first one. These values do enter Hermes's environment, unlike the provider keys, which this source refuses to hand out.

## Versions and profiles

- **Hermes 0.21.4 or later** is needed for setup. On an earlier one, add the lines `aquaman hermes configure` prints to its `.env` yourself; `status` and `doctor` then report the settings as not checked.
- **Profiles:** `--profile <name>` on `setup`, `status`, `doctor` and `configure`. Set up each profile, also with `gateway.multiplex_profiles`.
- **Without the plugin catalog** install the plugin from PyPI: `pip install aquaman-hermes`, `aquaman-hermes install`, `hermes plugins enable aquaman`.
- **Updates:** `hermes plugins update aquaman` for the plugin, `npm install -g aquaman-proxy` for the proxy. The catalog can be a release behind, because Hermes reviews each one.
- Setup was run on Hermes 1.1.2, 1.0.2, 0.23.4 and 0.23.1; CI repeats it on 1.1.2, and checks on 0.19.0 that nothing is stored.

## On Linux

- `aquaman setup` picks the [vault](configuration.md#vaults): the keyring, else systemd-creds, else an encrypted file.
- Approvals ask for your account password after `sudo aquaman polkit install`, once ([details](agent-setup.md#approvals-on-linux)).
- `aquaman service install` starts the daemon at login. For a machine nobody logs in to, see [autostart](autostart.md#limits).

## Good to know

- The listener is on `127.0.0.1`, off until setup, and every request needs the token. The plugin talks to this machine only.
- A managed `/etc/hermes/.env` overrides your settings and bypasses the proxy; `aquaman hermes doctor` finds it.
- If other users can read Hermes's `.env`, `doctor` fails until you run `chmod 600` on it.
- After a reboot the daemon is gone, and Hermes's model calls fail, unless you [start it at login](autostart.md).
- **Cut Hermes off:** `aquaman agents off hermes`, or the switch in the Mac app.

## If you are an agent

Hand the setup to the person: it asks questions and takes the key, hidden. Never ask for a key in the conversation. You may run `aquaman hermes doctor`; it changes nothing.
