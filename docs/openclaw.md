# Keep API keys out of the OpenClaw gateway process

OpenClaw runs your agents, plugins and channels in one gateway process, so a key in its config or environment can be read by anything that runs there. With aquaman the gateway holds a local token, and a proxy on your machine adds the real key from your vault.

**In the Mac app:** open **OpenClaw** and press **Connect**. It shows what will change first.

**In a terminal:**

```bash
openclaw plugins install clawhub:@tech4242/aquaman-plugin   # plugin + proxy
openclaw aquaman setup                                      # pick your vault, store keys, wire OpenClaw
openclaw                                                    # the proxy starts with the gateway
```

From npm: `npm install -g aquaman-proxy && aquaman openclaw setup`. Needs OpenClaw 2026.6.5 or later. Check with `aquaman openclaw doctor`.

## What is routed

| Credential | Where it is |
|---|---|
| Anthropic and OpenAI keys, Telegram bot token | In your vault only. Requests go through the proxy and are logged |
| Tokens of other channels (Discord, Slack, Matrix and so on) | Copied into your vault. The gateway goes on using the token in `openclaw.json`; aquaman does not route these channels |

`aquaman openclaw doctor` lists which of yours is which.

## What setup changes

Setup asks for your Anthropic and OpenAI keys with hidden input (Enter skips one), stores them, and has OpenClaw set this in `openclaw.json`:

```json
{
  "secrets": {
    "providers": {
      "aquaman": { "source": "exec", "pluginIntegration": { "pluginId": "aquaman-plugin", "integrationId": "aquaman" } }
    }
  },
  "models": {
    "providers": {
      "anthropic": {
        "apiKey": { "source": "exec", "provider": "aquaman", "id": "anthropic/api_key" },
        "baseUrl": "http://127.0.0.1:8585/anthropic"
      },
      "openai": {
        "apiKey": { "source": "exec", "provider": "aquaman", "id": "openai/api_key" },
        "baseUrl": "http://127.0.0.1:8585/openai/v1"
      }
    }
  }
}
```

Telegram is routed the same way (`channels.telegram.apiRoot` and `botToken`) once its token is in your vault: run `aquaman credentials add telegram bot_token` before setup, or `aquaman move openclaw`. A channel with several accounts, a `tokenFile` or an `apiRoot` of its own is left alone. The references resolve to a token that only opens the local proxy.

aquaman does not write `openclaw.json` itself: it hands OpenClaw one patch (`openclaw config patch --stdin`), so OpenClaw validates it and keeps its backups. Running setup again is safe.

- **Your own `baseUrl` is left alone**, and so is that provider's key.
- **A key already in `openclaw.json` stays there** and that provider is not routed. `aquaman move openclaw` moves it ([guide](move-keys.md#hermes-and-openclaw)). It was readable by everything in the gateway, so rotate it if you are unsure what ran there.
- **The patch is saved instead of applied** when `openclaw` is not on the `PATH`, the config is read-only (`OPENCLAW_CONFIG_READONLY=1`, `OPENCLAW_NIX_MODE=1`) or uses `$include`. Setup prints where it is and how to apply it.
- **Keep the config one file of standard JSON.** With comments, trailing commas or `$include` the plugin cannot see where a key would go, answers with a placeholder, and routed calls fail with 401.
- **Profiles:** `aquaman openclaw setup --profile <name>`, and the same for `doctor`. `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` are honoured, by `openclaw aquaman setup` too.

## Day to day

- **Rotate a key:** `aquaman credentials add anthropic api_key`, then restart the gateway. `openclaw.json` does not change.
- **Use a key already in your vault:** `aquaman credentials link anthropic/api_key '<locator>'` ([forms](agent-setup.md#an-item-that-is-already-in-the-vault)). The dialog is shown by `aquaman daemon`: run it beside the gateway, link, then stop it.
- **Tokens of other channels stay in `openclaw.json`.** OpenClaw sends them itself. `aquaman openclaw migrate --auto` copies them into your vault and leaves them there.
- **Limit what a key can do:** [request policies](configuration.md#request-policies).
- **Cut OpenClaw off:** `aquaman agents off openclaw`, or the switch in the Mac app.

## Good to know

- **A leftover `auth-profiles.json`** stops providers on OpenClaw 2026.8.1 and later. Run `openclaw doctor --fix` once.
- **Do not export provider keys** where OpenClaw runs. An exported `OPENAI_API_KEY` wins over the reference and the proxy answers 401.
- **OpenClaw 2026.11 and later** prints "can't verify where this plugin came from" and `openclaw plugins doctor` exits 1. The plugin still loads and routes.
- **The proxy starts with the gateway**, so OpenClaw alone needs no login item. If `aquaman daemon` runs too, the gateway uses that one.
- aquaman is not a sandbox. For a harder boundary, run the gateway as another OS user or in a sandbox.
- Setup was run on OpenClaw 2026.6.10, 2026.10.33, 2026.11.10, 2026.11.35 and 2026.12.23.

## If you are an agent

Hand the setup to the person: it asks which vault to use and takes the keys from them. Never ask for a key in the conversation. You may run `aquaman openclaw doctor`; it changes nothing.
