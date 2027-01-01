# aquaman-plugin: API keys for OpenClaw

<img src="https://raw.githubusercontent.com/tech4242/aquaman/main/docs/assets/aquaman.gif" width="880" alt="aquaman, the open source, local credential broker for your AI agents: the Mac app with its Overview and Activity pages">

**Your agents use your API keys without holding them.** aquaman is an open source, local credential broker: keys stay in the vault you already have (Keychain, 1Password, Bitwarden and others) and are added when a request or a command needs one. No account, no aquaman server, no telemetry.

**This package** connects the [OpenClaw](https://openclaw.ai) gateway. It starts [`aquaman-proxy`](https://www.npmjs.com/package/aquaman-proxy) with the gateway, and model and Telegram requests go through it, so those keys are not in the gateway process.

## Install

```bash
openclaw plugins install clawhub:@tech4242/aquaman-plugin   # plugin + proxy
openclaw aquaman setup                                      # pick your vault, store keys, wire OpenClaw
openclaw                                                    # the proxy starts with the gateway
```

OpenClaw 2026.6.5 or later. From npm: `npm install -g aquaman-proxy && aquaman openclaw setup`. In the Mac app: **Connect** on OpenClaw's page.

## Use

| In OpenClaw | In a terminal | |
|---|---|---|
| `openclaw aquaman setup` | `aquaman openclaw setup` | Set up, or change the setup |
| `openclaw aquaman doctor` | `aquaman openclaw doctor` | Whether the proxy runs and what is routed, with a fix for each problem |
| `openclaw aquaman status` | `aquaman openclaw status` | Vault, services and rules |
| `openclaw aquaman credentials add`, `list` | `aquaman credentials add`, `list` | Your keys, by name |
| `openclaw aquaman audit-tail` | `aquaman audit tail` | Recent uses |
| `openclaw aquaman policy-list`, `services-list` | `aquaman policy list`, `aquaman services list` | Rules and services |

In a chat: `/aquaman-status`. The [guide](https://aquaman.sh/docs/openclaw/) has what setup changes, Telegram, profiles and troubleshooting.

## What the plugin does in the gateway

- **Routes model and Telegram traffic** by OpenClaw's own settings (`baseUrl`, `apiRoot`), which setup changes through `openclaw config patch`. Tokens of other channels are copied into your vault, and the gateway goes on using those in `openclaw.json`.
- **Answers OpenClaw's secret references** with a token for the local proxy, never with a key, and only when the reference's address is that proxy.
- **Starts one program,** `aquaman` from the exact-pinned `aquaman-proxy` package (or, if that is missing, the one on your `PATH`), with a chosen list of environment variables. That proxy serves no endpoint that returns a key. If `aquaman daemon` runs, the gateway uses that one.
- **Replaces the global `fetch`** for the hosts of the services in `services` only, and sends those requests to the proxy over a Unix socket.
- **Registers** the tool `aquaman_status`. It writes no file and sets no environment variable.

## Scanner findings

`openclaw security audit --deep` reports two that are expected:

- **`dangerous-exec`**: the plugin starts the proxy as a process of its own. That is what keeps the keys out of the gateway.
- **`tools_reachable_permissive_policy`**: about your tool policy, not this plugin. Set `"tools": { "profile": "coding" }` if your agents handle untrusted input.

If you have a `plugins.allow` list, it governs OpenClaw's own plugins too: keep `anthropic` and `openai` in it. Setup adds itself to an existing list and never creates one.

## Settings

Set by setup, under the plugin's entry in `openclaw.json`:

| Key | Default | |
|---|---|---|
| `backend` | `"keychain"` | The vault setup recorded. The proxy reads it from `~/.aquaman/config.yaml` |
| `services` | `["anthropic", "openai"]` | Services whose hosts the plugin redirects |
| `autoGenerateAuthProfiles` | | Not used; accepted so that an older config stays valid |

Everything else is in [`~/.aquaman/config.yaml`](https://aquaman.sh/docs/configuration/).

## The parts of aquaman

| Part | For | Install |
|---|---|---|
| [The Mac app](https://github.com/tech4242/aquaman/tree/main/apps/macos) | Finds the keys in your files, moves them, shows every agent and request | `brew install tech4242/tap/aquaman tech4242/tap/aquaman-app` |
| [`aquaman-proxy`](https://github.com/tech4242/aquaman/tree/main/packages/proxy) | The daemon and the `aquaman` command. Everything else talks to it | `npm install -g aquaman-proxy` |
| [`aquaman-coder`](https://github.com/tech4242/aquaman/tree/main/packages/coder) | Claude Code, Codex, Copilot CLI, Grok Build, Antigravity | `npm install -g aquaman-coder` |
| **`aquaman-plugin`** (this one) | OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin` |
| [`aquaman-hermes`](https://github.com/tech4242/aquaman/tree/main/packages/hermes) | Hermes | `hermes plugins install aquaman --enable` |

On a Mac, start with the app: it brings the command, and Connect sets up each agent. On Linux and WSL2, start with `aquaman-proxy`. [How the parts fit together](https://aquaman.sh/docs/how-it-fits/).

## More

[Docs](https://aquaman.sh/docs/) · [Changelog](https://aquaman.sh/docs/changelog/) · [Security policy](https://aquaman.sh/docs/security/) · [What aquaman does not do](https://aquaman.sh/docs/compare/#what-aquaman-does-not-do) · [Source](https://github.com/tech4242/aquaman)

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
