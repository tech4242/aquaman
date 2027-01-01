# Aquaman for the Mac

<img src="../../docs/assets/aquaman.gif" width="880" alt="aquaman, the open source, local credential broker for your AI agents: the Mac app with its Overview and Activity pages">

**Your agents use your API keys without holding them.** aquaman is an open source, local credential broker: keys stay in the vault you already have (Keychain, 1Password, Bitwarden and others) and are added when a request or a command needs one. No account, no aquaman server, no telemetry.

**This part** is the Mac app: a window and a menu bar item over the `aquaman` command. It is where most people start.

## Install

```bash
brew install tech4242/tap/aquaman tech4242/tap/aquaman-app
```

The first name is the command, the second the app. The app alone is a signed disk image on the [releases page](https://github.com/tech4242/aquaman/releases). When you press **Install** in it, it has Homebrew install the command. macOS 14 or later.

## What it shows

- **Overview:** what needs you, and what is connected.
- **Keys:** the ones in your files and in your vault, with the lines before and after a move.
- **Activity:** every request, who sent it and where it went, and which keys a coding agent's commands were given.
- **Vaults and agents:** a page each. Connect an agent; cut OpenClaw or Hermes off with a switch.
- **The menu bar:** the state and up to three things that need you.

## How it is built

The app runs `aquaman … --json` and shows the answer. It has no field for a key, never receives one, and has no code that opens a network connection. The one other program it runs is Homebrew, to install the command when you press Install. Every question about a key is asked by the daemon in a window of its own. The app looks for keys only after you asked it to once.

It runs the command inside the app (`Contents/Resources/engine/bin/aquaman`) if there is one, else the installed one, and says so when the versions differ.

```bash
npm run build && apps/macos/build.sh    # build/Aquaman.app, with this checkout's command
apps/macos/check.sh                     # format, compiler warnings, tests, coverage
```

- The tests press the real buttons by their VoiceOver names. Both sides are held to the same answers by `test/fixtures/app-contract`.
- What reaches outside the window goes through `Outside` (`Pieces.swift`), so a test never touches the clipboard, Finder or the login items. How pages look is not tested: `Snapshots` draws them for a person.
- `release.sh` makes the disk image, for Apple silicon and Intel. With a Developer ID it is signed and notarized. Without one, macOS refuses the app on a Mac it was downloaded to.

## The parts of aquaman

| Part | For | Install |
|---|---|---|
| **The Mac app** (this one) | Finds the keys in your files, moves them, shows every agent and request | `brew install tech4242/tap/aquaman tech4242/tap/aquaman-app` |
| [`aquaman-proxy`](https://github.com/tech4242/aquaman/tree/main/packages/proxy) | The daemon and the `aquaman` command. Everything else talks to it | `npm install -g aquaman-proxy` |
| [`aquaman-coder`](https://github.com/tech4242/aquaman/tree/main/packages/coder) | Claude Code, Codex, Copilot CLI, Grok Build, Antigravity | `npm install -g aquaman-coder` |
| [`aquaman-plugin`](https://github.com/tech4242/aquaman/tree/main/packages/plugin) | OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin` |
| [`aquaman-hermes`](https://github.com/tech4242/aquaman/tree/main/packages/hermes) | Hermes | `hermes plugins install aquaman --enable` |

On a Mac, start with the app: it brings the command, and Connect sets up each agent. On Linux and WSL2, start with `aquaman-proxy`. [How the parts fit together](https://aquaman.sh/docs/how-it-fits/).

## More

[Docs](https://aquaman.sh/docs/) · [Changelog](https://aquaman.sh/docs/changelog/) · [Security policy](https://aquaman.sh/docs/security/) · [What aquaman does not do](https://aquaman.sh/docs/compare/#what-aquaman-does-not-do) · [Source](https://github.com/tech4242/aquaman)

Apache-2.0. See [LICENSE](../../LICENSE) and [NOTICE](../../NOTICE).
