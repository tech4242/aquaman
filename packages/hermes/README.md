# aquaman-hermes: API keys for Hermes

<img src="https://raw.githubusercontent.com/tech4242/aquaman/main/docs/assets/aquaman.gif" width="880" alt="aquaman, the open source, local credential broker for your AI agents: the Mac app with its Overview and Activity pages">

**Your agents use your API keys without holding them.** aquaman is an open source, local credential broker: keys stay in the vault you already have (Keychain, 1Password, Bitwarden and others) and are added when a request or a command needs one. No account, no aquaman server, no telemetry.

**This package** is the plugin for [Hermes](https://github.com/NousResearch/hermes-agent). [`aquaman-proxy`](https://www.npmjs.com/package/aquaman-proxy) keeps the provider keys out of the Hermes process; the plugin shows its state in Hermes and reads project secrets from your vault.

## Install

```bash
hermes plugins install aquaman --enable    # this plugin, from the Hermes plugin catalog
npm install -g aquaman-proxy               # the proxy it talks to
aquaman setup                              # pick your vault
aquaman credentials add anthropic api_key  # hidden input; and/or: openai api_key
aquaman hermes setup                       # point Hermes at the proxy
aquaman daemon &                           # start the proxy
aquaman hermes doctor                      # verify
```

Hermes 0.21.4 or later for the setup. In the Mac app: **Connect** on Hermes's page.

On a Hermes without the plugin catalog, install the plugin from PyPI: `pip install aquaman-hermes`, `aquaman-hermes install`, `hermes plugins enable aquaman`.

## Use

- **`/aquaman-status`**, and the tool `aquaman_status` for the agent: whether the proxy runs and how Hermes is wired.
- **A check at session start** warns when the proxy is down.
- **A secret source** for project secrets, on Hermes 0.18.1 or later:

```yaml
# ~/.hermes/config.yaml
secrets:
  aquaman:
    enabled: true
    env:
      GITHUB_TOKEN: aquaman://github/token
```

Approve each reference with `aquaman request aquaman://github/token`. These values enter Hermes's environment when it starts; model provider keys do not, and are refused here. If the proxy is down, Hermes starts anyway, with a warning.

The [guide](https://aquaman.sh/docs/hermes/) has what setup changes, profiles, Linux and updates.

## What the plugin does in Hermes

- It talks to this machine only (`127.0.0.1`), follows no redirect and uses no proxy variable.
- It does not read or write Hermes's `.env`, and does not install or start the proxy.
- It uses the Python standard library only.
- Hermes looks for plugins after its first read of secrets, so the secret source serves the processes Hermes starts from then on (gateway children, cron sessions, subagents).

## Remove

`hermes plugins remove aquaman`. Installed from PyPI: `hermes plugins disable aquaman`, then `aquaman-hermes uninstall`.

## The parts of aquaman

| Part | For | Install |
|---|---|---|
| [The Mac app](https://github.com/tech4242/aquaman/tree/main/apps/macos) | Finds the keys in your files, moves them, shows every agent and request | `brew install tech4242/tap/aquaman tech4242/tap/aquaman-app` |
| [`aquaman-proxy`](https://github.com/tech4242/aquaman/tree/main/packages/proxy) | The daemon and the `aquaman` command. Everything else talks to it | `npm install -g aquaman-proxy` |
| [`aquaman-coder`](https://github.com/tech4242/aquaman/tree/main/packages/coder) | Claude Code, Codex, Copilot CLI, Grok Build, Antigravity | `npm install -g aquaman-coder` |
| [`aquaman-plugin`](https://github.com/tech4242/aquaman/tree/main/packages/plugin) | OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin` |
| **`aquaman-hermes`** (this one) | Hermes | `hermes plugins install aquaman --enable` |

On a Mac, start with the app: it brings the command, and Connect sets up each agent. On Linux and WSL2, start with `aquaman-proxy`. [How the parts fit together](https://aquaman.sh/docs/how-it-fits/).

## More

[Docs](https://aquaman.sh/docs/) · [Changelog](https://aquaman.sh/docs/changelog/) · [Security policy](https://aquaman.sh/docs/security/) · [What aquaman does not do](https://aquaman.sh/docs/compare/#what-aquaman-does-not-do) · [Source](https://github.com/tech4242/aquaman)

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
