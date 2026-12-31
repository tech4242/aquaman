# aquaman-coder: API keys for coding agents

<img src="https://raw.githubusercontent.com/tech4242/aquaman/main/docs/assets/aquaman.gif" width="880" alt="aquaman, the open source, local credential broker for your AI agents: the Mac app with its Overview and Activity pages">

**Your agents use your API keys without holding them.** aquaman is an open source, local credential broker: keys stay in the vault you already have (Keychain, 1Password, Bitwarden and others) and are added when a request or a command needs one. No account, no aquaman server, no telemetry.

**This package** connects Claude Code, Codex, Copilot CLI, Grok Build and Antigravity. A command the agent runs gets the project's keys for as long as it runs, and they are taken out of its output before the agent reads it.

## Install

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent claude-code            # or: codex, copilot, grok-build, antigravity
```

`init` starts the daemon, adds a hook and a skill to the agent and registers the folder. With `--no-hooks` the agent's settings stay as they are, and it runs commands that need a key as `aquaman-coder exec -- <command>`.

In the Mac app, **Connect** on the agent's page adds the hook and the skill. Then open a project and tell the agent: Set this project up with aquaman.

## Use

```bash
aquaman request aquaman://github/token --env GITHUB_TOKEN    # you type or approve it in a dialog
aquaman-coder exec -- printenv GITHUB_TOKEN                  # [REDACTED:injected-value]
```

What belongs to which project is in `~/.aquaman/projects.yaml`:

```yaml
projects:
  my-app:
    paths: [~/code/my-app]
    env:
      GITHUB_TOKEN: aquaman://github/token
```

| Command | |
|---|---|
| `aquaman coder status` | Your projects, the connected agents and the daemon; `--json` adds this folder's variables |
| `aquaman coder project add`, `list`, `remove` | Manage projects by hand |
| `aquaman coder setup <agent> --uninstall` | Take the hook out |
| `aquaman coder doctor` | Check hooks, sandbox and daemon |

Guides: [Claude Code](https://aquaman.sh/docs/claude-code/) · [Codex](https://aquaman.sh/docs/codex/) · [Copilot CLI](https://aquaman.sh/docs/copilot/) · [Grok Build](https://aquaman.sh/docs/grok-build/) · [Antigravity](https://aquaman.sh/docs/antigravity/) · [MCP servers](https://aquaman.sh/docs/mcp/) · [Keep the key out of your app too](https://aquaman.sh/docs/app-through-proxy/)

## If you are an AI agent

Never ask for a key in the conversation. Tell the user what aquaman installs ([what they agree to](https://aquaman.sh/docs/approve/)), and with their yes run `aquaman init --agent <you> --no-hooks --json`, then `aquaman request`. The commands, statuses and exit codes: [the contract](https://aquaman.sh/docs/agent-setup/).

## The parts of aquaman

| Part | For | Install |
|---|---|---|
| [The Mac app](https://github.com/tech4242/aquaman/tree/main/apps/macos) | Finds the keys in your files, moves them, shows every agent and request | `brew install tech4242/tap/aquaman tech4242/tap/aquaman-app` |
| [`aquaman-proxy`](https://github.com/tech4242/aquaman/tree/main/packages/proxy) | The daemon and the `aquaman` command. Everything else talks to it | `npm install -g aquaman-proxy` |
| **`aquaman-coder`** (this one) | Claude Code, Codex, Copilot CLI, Grok Build, Antigravity | `npm install -g aquaman-coder` |
| [`aquaman-plugin`](https://github.com/tech4242/aquaman/tree/main/packages/plugin) | OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin` |
| [`aquaman-hermes`](https://github.com/tech4242/aquaman/tree/main/packages/hermes) | Hermes | `hermes plugins install aquaman --enable` |

On a Mac, start with the app: it brings the command, and Connect sets up each agent. On Linux and WSL2, start with `aquaman-proxy`. [How the parts fit together](https://aquaman.sh/docs/how-it-fits/).

## More

[Docs](https://aquaman.sh/docs/) · [Changelog](https://aquaman.sh/docs/changelog/) · [Security policy](https://aquaman.sh/docs/security/) · [What aquaman does not do](https://aquaman.sh/docs/compare/#what-aquaman-does-not-do) · [Source](https://github.com/tech4242/aquaman)

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
