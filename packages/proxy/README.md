# aquaman-proxy: the daemon and the command

<img src="https://raw.githubusercontent.com/tech4242/aquaman/main/docs/assets/aquaman.gif" width="880" alt="aquaman, the open source, local credential broker for your AI agents: the Mac app with its Overview and Activity pages">

**Your agents use your API keys without holding them.** aquaman is an open source, local credential broker: keys stay in the vault you already have (Keychain, 1Password, Bitwarden and others) and are added when a request or a command needs one. No account, no aquaman server, no telemetry.

**This package** is the core: the daemon that reads your vault, asks you, applies your rules and writes the log, and the `aquaman` command. The Mac app and every adapter talk to it.

## Install

```bash
npm install -g aquaman-proxy
aquaman setup                 # pick your vault
aquaman start                 # start the daemon in the background
```

Node.js 18 or later on macOS, Linux or WSL2. On Linux run `sudo aquaman polkit install` once, so that approvals can ask for your account password.

## Use

```bash
aquaman scan                              # find keys that lie in plain text; reads only
aquaman move .env                         # move them into your vault, after your yes
aquaman credentials add github token      # store a key yourself, hidden input
aquaman agents                            # who can use your keys; `off openclaw` cuts it off
aquaman audit tail                        # every use, on your machine
aquaman doctor                            # check the setup
```

`aquaman --help` lists everything.

| To | Guide |
|---|---|
| Move keys out of `.env` files | [Move keys](https://aquaman.sh/docs/move-keys/) |
| Limit what a key may be used for | [Request policies](https://aquaman.sh/docs/configuration/#request-policies) |
| Pick or change the vault | [Vaults](https://aquaman.sh/docs/configuration/#vaults) |
| Give a key to Docker Sandboxes or OpenShell | [Docker Sandboxes](https://aquaman.sh/docs/docker-sandboxes/), [OpenShell](https://aquaman.sh/docs/openshell/) |
| Print an approved key for a host's helper command | [`aquaman get`](https://aquaman.sh/docs/helper-commands/) |
| Start it at every login | [Autostart](https://aquaman.sh/docs/autostart/) |

## For adapter authors

The daemon listens on a Unix socket (`~/.aquaman/proxy.sock`, `0600`) and, when a host needs it, on `127.0.0.1` behind a token. A request to `/<service>/<path>` is checked against the policy, gets its key and goes to that service. 28 services are built in; `services.yaml` adds others.

`POST /broker/resolve` is the one endpoint that returns a value: only for a reference that is declared and that a person approved, and with a log entry written first. The proxy an OpenClaw gateway starts does not serve it. Boundaries between the packages: [PACKAGES.md](https://github.com/tech4242/aquaman/blob/main/docs/PACKAGES.md).

## The parts of aquaman

| Part | For | Install |
|---|---|---|
| [The Mac app](https://github.com/tech4242/aquaman/tree/main/apps/macos) | Finds the keys in your files, moves them, shows every agent and request | `brew install tech4242/tap/aquaman tech4242/tap/aquaman-app` |
| **`aquaman-proxy`** (this one) | The daemon and the `aquaman` command. Everything else talks to it | `npm install -g aquaman-proxy` |
| [`aquaman-coder`](https://github.com/tech4242/aquaman/tree/main/packages/coder) | Claude Code, Codex, Copilot CLI, Grok Build, Antigravity | `npm install -g aquaman-coder` |
| [`aquaman-plugin`](https://github.com/tech4242/aquaman/tree/main/packages/plugin) | OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin` |
| [`aquaman-hermes`](https://github.com/tech4242/aquaman/tree/main/packages/hermes) | Hermes | `hermes plugins install aquaman --enable` |

On a Mac, start with the app: it brings the command, and Connect sets up each agent. On Linux and WSL2, start with `aquaman-proxy`. [How the parts fit together](https://aquaman.sh/docs/how-it-fits/).

## More

[Docs](https://aquaman.sh/docs/) · [Changelog](https://aquaman.sh/docs/changelog/) · [Security policy](https://aquaman.sh/docs/security/) · [What aquaman does not do](https://aquaman.sh/docs/compare/#what-aquaman-does-not-do) · [Source](https://github.com/tech4242/aquaman)

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
