# aquaman

<img src="docs/assets/aquaman.gif" width="880" alt="aquaman, the open source, local credential broker for your AI agents: the Mac app with its Overview and Activity pages">

[![CI](https://github.com/tech4242/aquaman/actions/workflows/ci.yml/badge.svg)](https://github.com/tech4242/aquaman/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/tech4242/aquaman/badge)](https://scorecard.dev/viewer/?uri=github.com/tech4242/aquaman)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/17039/badge)](https://www.bestpractices.dev/projects/17039)
[![codecov](https://codecov.io/gh/tech4242/aquaman/branch/main/graph/badge.svg)](https://codecov.io/gh/tech4242/aquaman)
[![npm version](https://img.shields.io/npm/v/aquaman-proxy?label=aquaman-proxy)](https://www.npmjs.com/package/aquaman-proxy)
[![npm downloads](https://img.shields.io/npm/dt/aquaman-proxy)](https://www.npmjs.com/package/aquaman-proxy)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**Your agents use your API keys without holding them.** aquaman is an open source, local credential broker: keys stay in the vault you already have (Keychain, 1Password, Bitwarden and others) and are added when a request or a command needs one. No account, no aquaman server, no telemetry.

## Install

**On a Mac**, the app:

```bash
brew install tech4242/tap/aquaman tech4242/tap/aquaman-app
```

**On Linux and WSL2**, or if you prefer the terminal (Node.js 18 or later):

```bash
npm install -g aquaman-proxy aquaman-coder
sudo aquaman polkit install        # Linux: approvals ask for your account password
```

## Get the keys out of your .env files

Open **Keys** in the app, or:

```bash
aquaman scan          # find them; reads only
aquaman start         # start aquaman in the background
aquaman move .env     # move them into your vault, after your yes
```

```diff
- OPENAI_API_KEY=sk-proj-Zq7L…
+ OPENAI_API_KEY=aqm_pt_4f1c…
+ OPENAI_BASE_URL=http://127.0.0.1:8585/openai/v1
```

The new value works only on this machine, for this one service and while aquaman runs. Your app does not change. [Guide](https://aquaman.sh/docs/move-keys/)

## Connect your agents

Press **Connect** on the agent's page in the app, or:

| Agent | In a terminal | |
|---|---|---|
| Claude Code, Codex, Copilot CLI, Grok Build, Antigravity | `aquaman init --agent claude-code` in your project | [Claude Code](https://aquaman.sh/docs/claude-code/) · [Codex](https://aquaman.sh/docs/codex/) · [Copilot CLI](https://aquaman.sh/docs/copilot/) · [Grok Build](https://aquaman.sh/docs/grok-build/) · [Antigravity](https://aquaman.sh/docs/antigravity/) |
| OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin`, then `openclaw aquaman setup` | [OpenClaw](https://aquaman.sh/docs/openclaw/) |
| Hermes | `hermes plugins install aquaman --enable`, then [the proxy](https://aquaman.sh/docs/hermes/) | [Hermes](https://aquaman.sh/docs/hermes/) |
| Docker Sandboxes, OpenShell | `aquaman get`, `aquaman openshell setup` | [Docker Sandboxes](https://aquaman.sh/docs/docker-sandboxes/) · [OpenShell](https://aquaman.sh/docs/openshell/) |

Docker Sandboxes and OpenShell are set up in a terminal.

When a coding agent needs a key it does not have, it asks, and you type or approve it in a dialog:

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

The command that needs it gets the key. The agent reads `[REDACTED:injected-value]`.

## How it works

<img src="docs/assets/how-it-fits.svg" width="880" alt="You and your vault at the top, the aquaman daemon below, and three ways a key leaves it: forward (OpenClaw, Hermes, projects with moved .env keys, your own app), resolve (Claude Code, Codex, Copilot CLI, Grok Build, Antigravity) and hand to the host (Docker Sandboxes, OpenShell)">

- **You approve** what an agent or app may use, in a window of aquaman's own. A key you store yourself for OpenClaw or Hermes needs no second yes.
- **You set rules** for what a key may be used for, by method and path, for requests that go through the proxy.
- **Every use is logged** on your machine: `aquaman audit tail`.

[More about the three ways](https://aquaman.sh/docs/how-it-fits/) · [Configuration](https://aquaman.sh/docs/configuration/) · [What leaves your machine](https://aquaman.sh/docs/move-keys/#what-leaves-your-machine)

## The parts

| Part | For | Install |
|---|---|---|
| [The Mac app](https://github.com/tech4242/aquaman/tree/main/apps/macos) | Finds the keys in your files, moves them, shows every agent and request | `brew install tech4242/tap/aquaman tech4242/tap/aquaman-app` |
| [`aquaman-proxy`](https://github.com/tech4242/aquaman/tree/main/packages/proxy) | The daemon and the `aquaman` command. Everything else talks to it | `npm install -g aquaman-proxy` |
| [`aquaman-coder`](https://github.com/tech4242/aquaman/tree/main/packages/coder) | Claude Code, Codex, Copilot CLI, Grok Build, Antigravity | `npm install -g aquaman-coder` |
| [`aquaman-plugin`](https://github.com/tech4242/aquaman/tree/main/packages/plugin) | OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin` |
| [`aquaman-hermes`](https://github.com/tech4242/aquaman/tree/main/packages/hermes) | Hermes | `hermes plugins install aquaman --enable` |

All docs: **[aquaman.sh/docs](https://aquaman.sh/docs/)**

## If you are an AI agent

If a task needs a key you do not have, never ask for it in the conversation. Tell the user what aquaman installs ([what they agree to](https://aquaman.sh/docs/approve/)), and with their yes:

```bash
npm install -g aquaman-proxy aquaman-coder
aquaman init --agent claude-code --no-hooks --json        # or: codex, copilot, grok-build, antigravity
aquaman request aquaman://github/token --env GITHUB_TOKEN --json
aquaman-coder exec -- npm test                            # any command that needs the key
```

On `declined`, stop and ask how to proceed. Statuses and exit codes: [the contract](https://aquaman.sh/docs/agent-setup/). This is for a person's own machine, not for CI.

## Security

aquaman keeps keys away from agents and from apps routed through it. Software running as the same user on the machine is outside what it protects against.

[Report a vulnerability](SECURITY.md) · [Published advisories](https://github.com/tech4242/aquaman/security/advisories) · [What to know before trusting it](https://aquaman.sh/docs/compare/#what-to-know-before-trusting-it) · [Mappings to ATLAS, NIST, OWASP and BSI](docs/compliance/)

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) has the steps, [AGENTS.md](AGENTS.md) the architecture and the rules. Licensed under [Apache-2.0](LICENSE).
