# How aquaman fits together

One program on your machine, the aquaman daemon, reads the vault you already have and hands a key off in one of three ways.

![Your vaults at the top, the aquaman daemon below them with the Mac app and the command line beside it, and three ways out: forward, resolve, hand over](assets/how-it-fits.svg)

## The parts

| Part | What it is |
|---|---|
| The daemon, `aquaman-proxy` | Reads your vault for your agents and apps. It asks you when an agent wants a key, hands out only what you allowed, and logs every use |
| The Mac app, and the `aquaman` command | Two ways to see and do the same things. The app runs the command and never receives a key |
| The adapters | Connect one kind of agent each: `aquaman-coder` (coding agents), `aquaman-plugin` (OpenClaw), `aquaman-hermes` (Hermes) |

## The three hand-offs

| | Forward | Resolve | Hand to the host |
|---|---|---|---|
| What happens | aquaman adds the key to the request on its way out | One command, or a host at startup, gets the key in its environment | A sandbox host asks for the key and adds it itself |
| Used by | [Moved `.env` keys](move-keys.md), [OpenClaw](openclaw.md) model keys and Telegram, [Hermes](hermes.md) model keys, [your own app](app-through-proxy.md) | [Claude Code](claude-code.md), [Codex](codex.md), [Copilot CLI](copilot.md), [Grok Build](grok-build.md), [Antigravity](antigravity.md), Hermes project secrets | [Docker Sandboxes](docker-sandboxes.md), [OpenShell](openshell.md) |
| Who holds the key | aquaman only | That one process | The host, outside its sandbox |
| [Rules](configuration.md#request-policies) for methods and paths | Yes | No | No |
| Logged | Every request | Every hand-out | Every hand-out |

**Forward** is the strongest: the key never reaches the agent or the app, and you can limit what it is used for.

**Resolve** is for commands that expect a key in their environment, such as `git`, `terraform` or a test runner. The command holds the key while it runs. What aquaman keeps it out of is the conversation, the transcript and your files.

**Hand to the host** leaves the isolation to the sandbox. aquaman decides whether the host may have the key and records it.

You do not choose one: each guide sets up the strongest way its host allows, and says which it is.
