# aquaman-coder

Gives the commands of a coding agent the keys of the project they run in, and takes those keys out of what comes back.

```
agent's settings ──hook──> aquaman-coder hook     rewrites the command (never sees a key)
                                  ▼
                 aquaman-coder exec -- <command>  asks the daemon, sets the variables
                                  ▼
                 the command's output, redacted
```

A project (`~/.aquaman/projects.yaml`) maps folders to variables, each naming `aquaman://service/key`. The longest matching path wins, compared as real paths.

## Files

| File | What it does |
|---|---|
| `src/decision.ts` | What happens to a command and to an output, for every agent: a `Verdict` |
| `src/hook.ts`, `src/hosts.ts` | The hook's stdin and stdout; the list of agents, `agentState()`, `agentChecks()` |
| `src/adapters/<agent>/` | `hook.ts`: the form of its events and answers. `setup.ts`: its settings file. `index.ts`: one `Host` object |
| `src/broker-client.ts` | The socket client; `BrokerError` carries the daemon's `code` |
| `src/agent-setup.ts` | The skill, and the block in `CLAUDE.md` or `AGENTS.md` |
| `packages/proxy/src/core/redactor/` | The redactor |

- Nothing outside an adapter asks which agent it has. **A new agent** is one folder, a line in each of the two lists in `hosts.ts`, one in `CODING` in the proxy's `agent-files.ts` (a test compares them) and one in `PROGRAMS` of `scripts/e2e-agents.mjs`.
- The coder alone says whether an agent is connected (`status --json`, `agents`). `aquaman agents` and the app pass that on.
- The CLI is started from source in tests: do not add runtime imports of other packages to `src/`.
- No version checks: agents update themselves, and the current version is what is supported.
- After a change in an adapter run `node scripts/e2e-agents.mjs [claude|codex|grok|agy|copilot]`.

## The hook

- **It wraps only when `/broker/available` says a key of the project can be handed out.** Locked vault, nothing approved: no wrap, and the agent is told what a person has to do. If the proxy cannot answer, it wraps, and `exec` refuses.
- **It gives no permission decision for what it wraps.** Whether a command runs is the host's question; do not bring an `allow` back. Codex reads a rewrite only beside `allow`, so its handler sends one, and for a command that merely mentions the wrapper only where the command behind it would be wrapped too (`own` in the `Verdict`).
- **Permission rules see the rewritten command**, and no host looks inside `bash -c`. The rewrite therefore ends with `exit` and then the original command on its own lines (`withPermissionTail()`). Use a bare `exit`: a variable there makes Claude Code refuse to check the command. A command the agent wrapped in `exec` itself gets the tail too.
- **The original is quoted without a backslash** (`shellQuote()`): Codex applies rules only to commands without one.
- **A lone `aquaman …` and a lone `cd` run unwrapped** (`ALONE`): the first needs no key and an agent uses it to start the daemon, the second has to change the folder of the host's shell. `aquaman get` prints a value and is wrapped.
- The command runs in `bash` where there is one, as the agent expects, otherwise in `sh`.
- A key never passes through a hook's output.

## `exec`

- A variable the daemon answers 404 for is left unset, with a warning. Any other failure stops before the command runs.
- In a sandbox that blocks the socket the command runs without its keys, and `exec` says so on stderr.
- SIGTERM, SIGINT and SIGHUP are passed on. A reader that goes away is not an error, and the command's status is kept.
- `--raw` needs a terminal on stdout: captured output would be the value in a transcript.

## The redactor

It replaces every injected value, whatever its shape, then known token patterns. The command still holds the real value: this catches what ordinary tools print by accident.

- **`redact()` on a whole text and `createStreamRedactor()` give the same result however the text is cut.** Both do three steps in this order, with the same bounds: long token runs (`LONG_RUN_MAX`), patterns, private key blocks (`key-blocks.ts`). Change them together. The fuzz test compares every text.
- What a stream holds back is kept as it arrived, never already redacted.
- A finished line is written at once unless it could be the start of a value, a pattern or a key. That is what lets a stdio MCP server run under `exec`: never hold a fixed number of characters.
- A BEGIN marker followed by anything but key material is a mention and is not waited for.
- Values are also found in the forms tools print them: with escape sequences between the characters, in base64, hexadecimal and percent-encoding (`writtenAnotherWay()`). The ranges of all values are joined before anything is replaced.
- A stream takes the built-in patterns and those of `buildValuePatterns()` only. A value pattern is a search (`find`), because an expression for a long value does not compile.

## What each host does

Check against the host's current documentation before changing a handler.

**Claude Code** (`~/.claude/settings.json`)
- PreToolUse: `updatedInput`, `additionalContext`; the input is validated like a native one, so spread `tool_input` and replace `command`. Bash and Monitor both take a rewrite. PostToolUse: `updatedToolOutput`, ignored when its shape does not match.
- `--fail-closed` sets `onFailure: "block"` on PreToolUse only. It is opt-in: with it a removed aquaman blocks every call.
- **Sandbox:** it blocks Unix sockets. On macOS setup adds exactly the socket to `sandbox.network.allowUnixSockets`, spelled as its real path; an entry through a symlink does not open it. On Linux only `allowAllUnixSockets` works, and setup does not set it. Never touch `sandbox.enabled`, never recommend `excludedCommands`.
- Claude Code has credential substitution of its own in sandboxed sessions. Do not claim that it has none.

**Codex** (`$CODEX_HOME/hooks.json`)
- The shell tool is always reported as `Bash`. Unknown fields in the file are rejected.
- An answer it does not accept makes it run the original command, so send the minimum.
- New or changed hooks are skipped without a message until the person trusts them at the next start. Setup does not write the trust entry; doctor reports it.
- It cannot replace a tool's output. `decision: "block"` with the cleaned output as `reason` takes its place.
- **Sandbox:** the socket opens with a `default_permissions` profile that has `network.enabled = true`, or the older `workspace-write` with `network_access = true`. `codexSandboxStatus()` reads the file, and what it cannot read fails.

**Grok Build** (formerly Cursor): a terminal program and an app, one command for both; the spelling of `hook_event_name` tells them apart.
- `grok` reads `$GROK_HOME/hooks/*.json` in Claude Code's form. `updatedInput` replaces the whole input and needs `description`.
- The app reads `~/.cursor/hooks.json`. An answer with a field of the wrong type blocks the call, and output cannot be replaced. Setup writes that file only where `~/.cursor` exists, because `grok` reports its entries as errors.

**Antigravity** (`~/.gemini/config/hooks.json`)
- `overwrite` is merged into the arguments of `run_command`; `overwriteResult` replaces any tool's output. Only `decision: "deny"` with status 0 refuses.
- Never send `auto_approve`: it answers for the person. Do not set `BypassSandbox`: leaving the sandbox is the host's question.

**Copilot CLI** (`$COPILOT_HOME/hooks/aquaman.json`, a file of our own)
- A PreToolUse hook that ends with an error refuses the call, and in its sandbox the hook cannot start. The command therefore ends in `|| true`.
- `modifiedArgs` stands in for all arguments. AWS has a `copilot` too: `--version` has to name GitHub.

Antigravity and Copilot have no field to tell the agent something before a call.

## Setup by an agent

`aquaman init --agent <name>` calls `aquaman-coder init`. The contract is `docs/agent-setup.md`.

- It never prompts, never takes a secret, and can be repeated. What only a person can do comes back in `human_steps`.
- `--no-hooks` changes no host setting: the agent runs commands as `aquaman-coder exec -- …`. This is the form the docs tell an agent to use unasked. Hooks that are already there stay.
- `init` refuses the home directory and everything above it as a project. Nothing is written through a symlink.
- `bind` never creates a project, and `request --env` checks it before a window is shown.
- `--via-proxy` records a route beside the variable: the command gets a local token and an address, never the value.
