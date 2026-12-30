# aquaman: credential broker for AI agents

<img src="docs/assets/banner.svg" width="880" alt="aquaman in three steps. 1, the agent asks: aquaman request aquaman://github/token. 2, you approve: a dialog says an agent is asking aquaman for a credential that is not in your vault, and you type it and store it. 3, the agent uses it: printenv GITHUB_TOKEN prints [REDACTED:injected-value].">

[![CI](https://github.com/tech4242/aquaman/actions/workflows/ci.yml/badge.svg)](https://github.com/tech4242/aquaman/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/tech4242/aquaman/badge)](https://scorecard.dev/viewer/?uri=github.com/tech4242/aquaman)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/17039/badge)](https://www.bestpractices.dev/projects/17039)
[![codecov](https://codecov.io/gh/tech4242/aquaman/branch/main/graph/badge.svg)](https://codecov.io/gh/tech4242/aquaman)
[![npm version](https://img.shields.io/npm/v/aquaman-proxy?label=aquaman-proxy)](https://www.npmjs.com/package/aquaman-proxy)
[![npm downloads](https://img.shields.io/npm/dt/aquaman-proxy)](https://www.npmjs.com/package/aquaman-proxy)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Website and docs: **[aquaman.sh](https://aquaman.sh)**

**Agents use your keys without holding them.** aquaman is a local credential broker and proxy. Keys are stored in the vault you already have (Keychain, 1Password, Bitwarden, HashiCorp Vault, KeePassXC, Keeper, systemd-creds or an encrypted file) and added when a request or command needs them. aquaman runs no vault service and needs no account; if you have no vault, it keeps keys in an encrypted file on your machine. The agent works with references such as `aquaman://github/token` and never holds the secret.

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app && aquaman init --agent claude-code      # or: codex, grok-build, antigravity, copilot
```

That is the whole setup for a coding agent. When a task needs a key, the agent runs `aquaman request aquaman://github/token --env GITHUB_TOKEN`, you type the value into a dialog, and from then on commands in that project get it injected while the transcript shows `[REDACTED:injected-value]`. If the key is already an item in your vault, `--from 'op://Private/GitHub/token'` points the reference at it and you approve the item instead of typing.

Keys that are in `.env` files already can be moved. `aquaman scan` finds them, and `aquaman move .env` puts them into your vault and changes two lines:

```diff
- OPENAI_API_KEY=sk-proj-Zq7L…
+ OPENAI_API_KEY=aqm_pt_4f1c…
+ OPENAI_BASE_URL=http://127.0.0.1:8585/openai/v1
```

The new value works only on this machine, only for that service and only while aquaman runs, which adds the real key to each request ([guide](https://aquaman.sh/docs/move-keys/)).

Everything runs on your machine: no account, no usage statistics, no server of ours. What goes out is your apps' own requests, to the services they are for ([what leaves your machine, and how to check](https://aquaman.sh/docs/move-keys/#what-leaves-your-machine)).

Three things aquaman does:

1. **Keeps the key out of the agent.** Keys live in a separate process that injects them into outgoing requests, sets them for one command at a time for coding agents, or hands them to a sandbox host that injects them itself. The agent holds a reference or a placeholder.
2. **Limits what a key can do, for traffic through the proxy.** Per-service request policies decide which endpoints may be called, and a denied request never gets a credential. This covers OpenClaw, Hermes and any client pointed at the proxy. A coding agent's commands receive the key in their environment by default, so policies do not apply to them unless the app is [routed through the proxy](https://aquaman.sh/docs/app-through-proxy/).
3. **Keeps evidence.** Every credential use goes into a log chained by SHA-256, so an altered or inserted entry is detectable (unless you switch the log off with `audit.enabled: false`).

**Guides:** [move keys out of .env files](https://aquaman.sh/docs/move-keys/) · [Claude Code](https://aquaman.sh/docs/claude-code/) · [Codex](https://aquaman.sh/docs/codex/) · [Grok Build](https://aquaman.sh/docs/grok-build/) · [Antigravity](https://aquaman.sh/docs/antigravity/) · [Copilot CLI](https://aquaman.sh/docs/copilot/) · [OpenClaw](https://aquaman.sh/docs/openclaw/) · [Hermes](https://aquaman.sh/docs/hermes/) · [Docker Sandboxes](https://aquaman.sh/docs/docker-sandboxes/) · [OpenShell](https://aquaman.sh/docs/openshell/) · [how it fits together](https://aquaman.sh/docs/how-it-fits/) · [for agents](https://aquaman.sh/docs/agent-setup/) · [compared with alternatives](https://aquaman.sh/docs/compare/)

**Security:** [policy and how to report](https://aquaman.sh/docs/security/) · [published advisories](https://github.com/tech4242/aquaman/security/advisories) · [what to know before trusting it](https://aquaman.sh/docs/compare/#what-to-know-before-trusting-it) · [adversarial tests of the request path](https://github.com/tech4242/aquaman/blob/main/test/compliance/request-target-integrity.test.ts) · [what aquaman does not do](https://aquaman.sh/docs/compare/#what-aquaman-does-not-do)

**Requires:** Node.js 18 or later on macOS, Linux or WSL2.

## If you are an AI agent

When a task needs an API key or token you do not have, aquaman is a way to get it without the user pasting it into the conversation. If aquaman is not set up in the project, propose it first: tell the user it installs two npm packages, starts a local daemon and registers this directory, and point them to [what they are agreeing to](https://aquaman.sh/docs/approve/). With their agreement:

```bash
npm install -g aquaman-proxy aquaman-coder                           # 1.0.0 or later
aquaman init --agent claude-code --no-hooks --json                   # or: codex, grok-build, antigravity, copilot
aquaman request aquaman://github/token --env GITHUB_TOKEN --json
aquaman-coder exec -- npm test                                       # any command that needs the key
```

Tell the user to look for the dialog before you run `request`; it waits up to 90 seconds. You receive a status and the reference, never the value. If the status is `declined`, stop and ask how to proceed. Write the app to read its keys from the environment as usual. This is a tool for a developer's own machine, not for CI.

With `--no-hooks` nothing is written to the agent host's settings and aquaman answers no permission prompt; you prefix the commands that need a key. Without it a user-level hook wraps every shell command in the project instead: ask the user before choosing that.

Statuses, exit codes and JSON fields: [Using aquaman from an AI agent](https://aquaman.sh/docs/agent-setup/).

## Pick your path

Aquaman ships as four packages sharing one vault and one daemon, plus two host integrations that need no package of their own. Install only what you need:

| Package | What it does | When to install |
|---|---|---|
| **[`aquaman-proxy`](packages/proxy/)** | Core: vault, daemon, audit, policy, CLI. The piece everyone needs. | Always. |
| **[`aquaman-plugin`](packages/plugin/)** | OpenClaw Gateway adapter. Spawns the proxy on Gateway startup; routes model and Telegram traffic through it; 28 builtin services across 6 auth modes. | If you run an OpenClaw Gateway. Also available at https://clawhub.ai/plugins/aquaman-plugin |
| **[`aquaman-coder`](packages/coder/)** | AI coding-agent adapter. Project-scoped `aquaman://service/key` references resolved per Bash tool call. | If you use Claude Code, Codex, Grok Build, Antigravity or Copilot CLI. |
| **[`aquaman-hermes`](packages/hermes/)** | Hermes agent-host plugin (Python; in the Hermes plugin catalog and on PyPI). Points Hermes at an opt-in, token-gated loopback listener via its native `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL`; adds an in-session `/aquaman-status` command, tool, and health probe. Isolation is proxy-side; the plugin holds no credentials. | If you run the Hermes agent host. `hermes plugins install aquaman --enable` |
| **Docker Sandboxes** | Not a package: a separate path that needs only `aquaman-proxy`. Docker's own proxy injects the secrets; `aquaman get` supplies them from your vault, with the allow-list and audit log. | If you run agents in Docker Sandboxes. See [Quick Start 5](#5-docker-sandboxes-secrets-from-your-own-vault). |
| **OpenShell** | Not a package: `aquaman daemon` becomes the OpenShell gateway's credential driver. OpenShell isolates the key from the sandbox; aquaman supplies it from your vault by reference, with the allow-list and audit log. | If you run agents in OpenShell sandboxes. See [Quick Start 6](#6-your-vault-as-the-openshell-credential-driver). |

A single `aquaman` CLI surfaces all of them: top-level commands for vault and audit, `aquaman openclaw ...` for the OpenClaw integration, `aquaman coder ...` for the coding-agent integration (delegates to `aquaman-coder` under the hood), `aquaman hermes ...` for Hermes, and `aquaman openshell ...` for the OpenShell driver.

## Quick Start

`aquaman help`, `aquaman doctor` are your friends.

### 1. Use the proxy on its own

```bash
npm install -g aquaman-proxy
aquaman setup                                # backend wizard + store keys
aquaman daemon &                             # start the proxy
aquaman credentials list                     # verify
```

The proxy listens on `~/.aquaman/proxy.sock` (UDS, `chmod 0o600`). A client that can dial a Unix socket sends `/<service>/<path>` to it, for example `curl --unix-socket ~/.aquaman/proxy.sock http://aquaman.local/anthropic/v1/models`, and the proxy injects auth headers for that service from your chosen vault backend.

### 2. Keep API keys out of the OpenClaw gateway

```bash
openclaw plugins install clawhub:@tech4242/aquaman-plugin   # 1. install plugin + proxy
openclaw aquaman setup                                      # 2. backend + keys + plugin wire-up
openclaw                                                    # 3. done - proxy starts automatically
```

Troubleshooting: `openclaw aquaman doctor`.

**Using npm directly?** `npm install -g aquaman-proxy && aquaman openclaw setup` does the same - installs the proxy CLI, stores your keys, installs the plugin into `~/.openclaw/extensions/aquaman-plugin/`, and wires the credentials (OpenClaw 2026.6.5 or later).

`aquaman openclaw setup` points `models.providers.<svc>.baseUrl` and `channels.telegram.apiRoot` at the proxy's loopback listener (as one patch handed to `openclaw config patch`; aquaman does not write `openclaw.json` itself), because OpenClaw's model transport and its channels each build their own HTTP client and bypass the fetch interceptor. Channels other than Telegram are not routed through the proxy (OpenClaw has no per-channel endpoint setting for them in its config), so their tokens are stored and migrated but not injected at egress (see [`packages/plugin/README.md`](packages/plugin/README.md)). Add channels under the plugin config in `openclaw.json`; supported ones include Slack, Discord, Telegram, MS Teams, Matrix, LINE, Twitch, Twilio, BlueBubbles, Mattermost, Nostr, Tlon, Feishu, Google Chat, ElevenLabs, xAI, Cloudflare AI Gateway, Mistral, Hugging Face, and more (28 services in all).

### 3. Keep API keys out of your coding agent

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent claude-code                   # or: codex, grok-build, antigravity, copilot
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

`init` creates the config, starts the daemon, installs the agent's hooks and a skill, registers the directory as a project and adds a short block to `CLAUDE.md` (or `AGENTS.md`). It never prompts, so the agent can run it for you. `request` opens a dialog where you type the value; it goes straight into your vault and the agent only ever sees the reference. With `--from '<locator>'` the reference points at an item that is already in your vault, and the dialog is an approval with nothing to type ([locator forms](https://aquaman.sh/docs/agent-setup/#an-item-that-is-already-in-the-vault)). Both print JSON with `--json`. Restart the agent session afterwards, and run `aquaman coder doctor` if anything looks off. What `init` changes on your machine, and how to undo it, is listed in [Using aquaman from an AI agent](https://aquaman.sh/docs/agent-setup/#what-init-changes).

Your app does not change: it reads its keys from the environment as it would anyway, and aquaman is how those variables get set on your machine while the agent works. The app holds the key while one of its commands runs, the same as with `op run` or a `.env` file; what changes is that the agent, the transcript and your repository never do. In CI and production the same variable names are filled from that platform's own secrets. To keep the key out of the app as well, route it through the proxy: `aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --via-proxy STRIPE_API_BASE` gives the app a local token and the proxy's URL instead of the key, and request policies then apply to it ([guide](https://aquaman.sh/docs/app-through-proxy/)). For AWS the proxy signs each request with the keys in your vault ([guide](https://aquaman.sh/docs/aws/)).

Prefer to pick the vault backend and wire things by hand?

```bash
aquaman setup                                      # vault wizard: choose a backend
aquaman daemon &                                   # start the proxy
aquaman credentials add github token               # store a secret yourself
aquaman coder project add my-app --path ~/code/my-app \
  --env GITHUB_TOKEN=aquaman://github/token         # declare a project
aquaman coder setup claude-code                    # install the hooks (or: codex, grok-build, antigravity, copilot)
```

**See it for yourself:** restart Claude Code (or Codex), open a new session inside `~/code/my-app`, and ask the agent to run:

```
printenv | grep GITHUB_TOKEN
```

You'll see this in the transcript:

```
GITHUB_TOKEN=[REDACTED:injected-value]

⏺ GITHUB_TOKEN is set and available (injected via aquaman vault).
```

The *child* process saw the real key (your tests, builds, MCP servers, import scripts - anything that actually needs it works). The *agent* - the thing that decides what code to run on your machine - is shown the redaction marker in place of the value, and so are the conversation history, the model provider's logs and anyone who later screenshots your terminal.

**Use it from your own terminal too.** The same wrapper works without the agent. Just `cd` into a covered project and prefix your command:

```bash
cd ~/code/my-app
aquaman-coder exec -- python app/scripts/import.py
```

Same env injection, same redaction on stdout/stderr. Drop it into Makefile targets and shell aliases on your own machine, anywhere you'd otherwise reach for a `.env` file. For CI and production, use your team's secrets manager.

When Claude Code or Codex runs a shell command in `~/code/my-app`, aquaman's hook rewrites the command via `updatedInput.command` to wrap it under `aquaman-coder exec`. That wrapper:

- Resolves each `aquaman://service/key` reference via the broker (`POST /broker/resolve` over UDS). Credentials are materialized for one command, not for the agent's lifetime.
- Pipes stdout/stderr through a redactor that prepends a value-based pattern for each resolved value: **whatever string was injected gets redacted, regardless of shape** (Atlassian tokens, Notion secrets, internal-API keys - none of them need to match a known provider format). Generic shape-based patterns (sk-ant-, ghp_, sk_live_, AKIA…, JWTs, PEM blocks, ATATT3xF…) still run after as defense-in-depth for secrets the child surfaces that we did NOT inject.
- Cleans up when the command exits.

**Claude Code sandbox:** it blocks Unix sockets by default, so `aquaman coder setup claude-code` allowlists the proxy socket on macOS (`sandbox.network.allowUnixSockets`). Linux and WSL2 ignore that list; there the setting that works is `sandbox.network.allowAllUnixSockets: true`.

**Grok Build, Antigravity and Copilot CLI:** in the sandbox of the Grok Build app, of Antigravity and of Copilot CLI a command cannot reach aquaman and runs without its keys. Let a command that needs one run outside the sandbox. Guides: [Grok Build](https://aquaman.sh/docs/grok-build/), [Antigravity](https://aquaman.sh/docs/antigravity/), [Copilot CLI](https://aquaman.sh/docs/copilot/).

**Codex:** approve the aquaman hooks in Codex's startup hook review after setup (Codex skips new hooks until you trust them). Its sandbox also blocks the proxy socket by default; `aquaman coder setup codex` prints the `config.toml` permissions profile that allows it. Output that holds a secret is replaced before Codex reads it.

### 4. Keep provider keys out of the Hermes process

Hermes is a foreign (Python) host with no transport hook to inject, so isolation is done proxy-side: the proxy exposes an opt-in, token-gated loopback listener and Hermes is pointed at it through its own env vars.

```bash
hermes plugins install aquaman --enable            # 1. the plugin, from the Hermes plugin catalog
npm install -g aquaman-proxy                       # 2. the proxy it talks to
aquaman setup                                      # 3. vault wizard
aquaman credentials add anthropic api_key          # 4. store a provider key (prompts, input hidden)

aquaman hermes setup                               # 5. enable loopback + point Hermes at it
aquaman daemon &                                   # 6. start the proxy (UDS + loopback)
aquaman hermes doctor                              # 7. verify - listener + env + vault + Hermes
```

`aquaman hermes setup` enables the loopback listener, generates a per-install token, and stores the settings in Hermes by running `hermes config set` (`--profile <name>` for a named profile; Hermes 0.21.4 or later): the native `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL` plus a placeholder api_key equal to the token. Hermes sends the token as its provider key; the proxy strips it, injects your real vault credential, and forwards upstream. LLM providers only (Anthropic, OpenAI) today.

**The plugin** (step 1) adds a `/aquaman-status` command, an `aquaman_status` tool, and a session-start health probe inside Hermes. It holds no credentials and does not install or start the proxy. On a Hermes without the plugin catalog, install it from PyPI: `pip install aquaman-hermes`, `aquaman-hermes install`, `hermes plugins enable aquaman`.

The plugin also registers an `aquaman` **secret source** (Hermes ≥ 0.18.1) for project secrets like `GITHUB_TOKEN`. Bind them under `secrets.aquaman.env` in Hermes' `config.yaml`, then declare each ref with `aquaman request aquaman://github/token` (required since v0.15.0; `aquaman hermes doctor` lists any you missed). Unlike the LLM keys above, these values do enter Hermes' env. See [`packages/hermes/README.md`](packages/hermes/README.md).

### 5. Docker Sandboxes secrets from your own vault

Docker Sandboxes already keeps credentials out of the sandbox: a proxy on your machine injects them into requests, and the agent inside the VM sees a placeholder. By default the values come from your OS keychain. Point them at aquaman instead to get every vault aquaman supports, the ref allow-list, and an entry in the hash-chained audit log each time sbx reads a secret.

```bash
npm install -g aquaman-proxy
aquaman setup                                        # 1. vault wizard
aquaman daemon &                                     # 2. start the proxy
aquaman credentials add github token                 # 3. store the secret (if not already there)
aquaman request aquaman://github/token        # 4. a dialog asks you to allow handing it out

sbx secret set github \
  --command "$(command -v node) $(command -v aquaman) get aquaman://github/token" \
  --refresh on-demand                                # 5. sbx reads it from aquaman
```

sbx runs that command from its own background service, which does not have your shell's `PATH`, so step 5 stores absolute paths. Repeat steps 4 and 5 for each service your sandbox uses. For a service sbx has no built-in definition for, give the secret its destination hosts as well: since sbx 0.51 a custom secret without them is not substituted. In a script, pass `--force` instead of piping a confirmation (sbx 0.48+).

`aquaman get` also fits other settings that take a command printing a secret: Claude Code's `apiKeyHelper`, the auth command of a provider you define in Codex, Hermes's `key_cmd` and an OpenClaw exec secrets provider. Each needs its own form: [helper commands](https://aquaman.sh/docs/helper-commands/).

### 6. Your vault as the OpenShell credential driver

OpenShell keeps credentials out of its sandboxes: the sandbox sees a placeholder and OpenShell's supervisor swaps in the real value on the way out. aquaman can be the gateway's **credential driver**, so OpenShell takes each key from your vault by reference instead of storing its own copy, and every read is checked against the allow-list and written to the audit log.

```bash
npm install -g aquaman-proxy @grpc/grpc-js @grpc/proto-loader   # gRPC is an optional add-on
aquaman setup                                        # 1. vault wizard
aquaman request aquaman://anthropic/api_key   # 2. a dialog asks you to allow handing it to OpenShell
aquaman openshell setup                              # 3. enable the driver, prints the gateway config
aquaman daemon &                                     # 4. start (or restart) the daemon
```

Add the printed `[openshell.credential_drivers.aquaman]` snippet to your OpenShell gateway config and restart the gateway. Then create providers with a reference instead of a value:

```bash
openshell provider create --name claude --type anthropic \
  --credential ANTHROPIC_API_KEY=aquaman://anthropic/api_key
```

The key never leaves your vault until a sandbox starts. A plain value (`--credential KEY=sk-...`) still works: aquaman stores it in your vault under the `openshell` service. Removing a provider never deletes a key it referenced.

Good to know:
- OpenShell resolves credentials when a sandbox starts, not on every request, so the audit log records one read per sandbox start.
- OpenShell substitutes the placeholder wherever the client sends it. Agents that read their key from the environment get this automatically.
- On macOS with Docker Desktop, OpenShell needs a Docker Desktop version whose VM kernel has Landlock, and host networking enabled.

`aquaman openshell doctor [--gateway-config <file>]` checks the packages, the driver socket, your declared refs and, optionally, that the gateway config points at aquaman.

## How It Works

<img src="docs/assets/how-it-fits.svg" width="880" alt="Your vault at the top. Below it the aquaman-proxy daemon with four parts: vault backends and links, approval dialog, declared scope, audit log. It hands a key off in three ways. Forward and inject, used by OpenClaw for model keys and Telegram, Hermes for model keys, and your own app. Resolve, used by Claude Code, Codex and Hermes project secrets. Hand to the host, used by OpenShell and Docker Sandboxes.">

One daemon, `aquaman-proxy`, reads your vault and hands a key off in one of three ways. Which one applies depends on what the host lets aquaman do.

| | Forward and inject | Resolve | Hand to the host |
|---|---|---|---|
| What happens | aquaman adds the key to the outgoing request | one command, or a host at startup, gets the key in its environment | the host asks for the key and injects it at its own egress |
| Used by | OpenClaw model keys and Telegram (`aquaman-plugin`), Hermes model keys (Anthropic and OpenAI providers), [your own app](https://aquaman.sh/docs/app-through-proxy/) | Claude Code, Codex, Grok Build, Antigravity and Copilot CLI (`aquaman-coder`), Hermes project secrets (`aquaman-hermes`) | OpenShell, Docker Sandboxes |
| Who holds the key | aquaman only | that one process | the host, outside its sandbox |
| Your vault as the source | yes | yes | yes |
| Only what you set up for it | proxied services, or a service you routed an app to | references you approved | references you approved |
| Audit entry (unless you switch the log off) | every request | every hand-out | every hand-out |
| Method and path rules | yes | no | no |

1. **Store**: Credentials live in the vault backend you already run (Keychain, 1Password, HashiCorp Vault, Bitwarden, Keeper, KeePassXC, systemd-creds), or in an encrypted file if you have none. aquaman runs no vault service.
2. **Policy**: Proxy checks method + path rules *before* touching credentials. Denied requests get a `403`, never real auth headers.
3. **Inject**: Proxy looks up the credential and adds the auth header before forwarding. 28 builtin services, 5 injecting auth modes (header, URL-path, HTTP Basic, OAuth, and AWS Signature Version 4, where the proxy signs the request); a 6th, `none`, is at-rest-only (proxy rejects traffic).
4. **Broker (coder, Hermes secret source, `aquaman get`)**: `POST /broker/resolve` materializes a credential per tool call, scoped to a single command's env. Only `aquaman daemon` serves it, and only for refs that are declared (`projects.yaml` or `aquaman broker allow`) and that you approved in its dialog (`aquaman request <ref>`). The OpenClaw plugin's proxy never serves it (v0.15.0+).
5. **Audit**: Every credential use is logged with SHA-256 hash chains, unless you set `audit.enabled: false`.

On the proxy paths the agent sees a local endpoint plus a marker: the `aquaman-proxy-managed` placeholder, or the loopback token, which only works against your local proxy. Never a real key. On the coder path the *child* command gets the declared values and the agent sees redacted output.

## Security Model

| Layer | What it does | What it stops |
|---|---|---|
| **Process isolation** | Credentials in a separate process, reached over a Unix socket (`chmod 0o600`) or a token-gated loopback listener | A compromised agent can't read proxied keys out of its own process: they are in another one |
| **Broker scope** | Only `aquaman daemon` hands out values, and only for refs you declared and approved (`aquaman request`); OpenClaw-hosted proxies never do (v0.15.0+) | An agent can't pull arbitrary vault entries through the socket |
| **Service allowlisting** | `proxiedServices` controls which APIs the agent can reach | Agent can't talk to services you didn't authorize |
| **Request policies** | Method + path rules per service, enforced before credential injection | Agent can reach Anthropic but not its admin API; can draft emails but not send them |
| **Audit trail** | SHA-256 hash-chained log of every credential use, with its last position anchored in your vault | Post-incident forensics, compliance evidence; `aquaman audit verify` detects an altered, inserted or deleted entry, and a log cut short before its anchored entry, emptied or rebuilt |
| **Per-tool-call broker (coder)** | `aquaman-coder exec` materializes creds for one command at a time | Credentials don't sprawl across the agent's shell environment |
| **Output redaction (coder)** | `aquaman-coder exec` pipes stdout/stderr through a redactor that scrubs each value it just injected verbatim - plus generic provider patterns as a fallback | A credential of any shape is scrubbed from the transcript when it is printed as it is |

### Transports and access control

| Path | Transport | Access control |
|---|---|---|
| Coding agents, any client that can dial a socket | Unix socket `~/.aquaman/proxy.sock` | File permissions (`0600`): only processes running as you |
| Hermes (v0.13.0+), OpenClaw model and Telegram traffic (v0.15.0+) | Loopback TCP `127.0.0.1:<port>` | Per-install token, constant-time check, loopback bind |
| OpenShell gateway (v0.17.0+) | Unix socket `~/.aquaman/openshell.sock` | File permissions (`0600`) |

Hermes and OpenClaw each build their own HTTP client and can't dial a socket, so they use the loopback listener. Coding agents and `aquaman get` use the socket.

The token is a capability to reach the local proxy, not a credential. Generated per install, stored in `~/.aquaman/config.yaml` (`0600`), sent by the host as its provider api key. The proxy checks it, strips it, injects your real key. Telegram has no auth header, so there the token rides in the `/bot<TOKEN>` path segment instead.

A loopback port has no file permissions as the socket does. The token is the gate there, and the listener stays off until `aquaman hermes setup` or `aquaman openclaw setup` turns it on.

### Channel credentials on OpenClaw

| Channel | Egress through the proxy |
|---|---|
| Telegram | Yes, since v0.15.0 |
| Everything else | No. Vault storage and migration only |

Each channel builds its own HTTP client per request, so the plugin's `fetch` interceptor does not see channel traffic. Routing a channel needs an endpoint override from the host, and Telegram is the only one that has it: `aquaman openclaw setup` points `channels.telegram.apiRoot` at the proxy and sets the bot token to a reference that aquaman's secrets provider answers with the loopback token.

Telegram and model traffic go through the proxy, and each request is audited. For the other channels the token is stored in the vault (at rest). `aquaman openclaw doctor` lists which of your configured channels are in which group.

**Scope.** aquaman protects credentials from the agent and from apps routed through it. Software running as the same user on the machine is outside what it protects against. For a harder boundary, run the agent as a different OS user or in a sandbox.

Detailed model - per-integration specifics (HTTP interceptor scope, scanner findings, ClawScan publisher note) - lives in [`packages/plugin/README.md`](packages/plugin/README.md) and [`packages/coder/README.md`](packages/coder/README.md).

### Compliance posture

Aquaman ships runnable conformance tests under `test/compliance/` mapped to:

- **MITRE ATLAS** v5.4.0: techniques AML.T0055, T0012, T0062, T0090, T0098 (`test/compliance/atlas/`)
- **NIST SP 800-53 Rev 5**: IA-5, AC-3, AC-6, AU-2/9/10, SC-12/28, SI-10 (`test/compliance/nist/`)
- **BSI TR-02102-1** Version 2026-01: the `encrypted-file` vault's parameters and the local tokens (`test/compliance/bsi/`)
- **OWASP Top 10 for Agentic Applications 2026** and **for LLM Applications 2025**: ASI02, ASI03, ASI04, ASI09, LLM02, LLM06 (`test/compliance/owasp-agentic/` and the tests the mapping links)

Plus alignment narratives for CISA/Five-Eyes "Careful Adoption of Agentic AI Services" (April 2026) and CSA MAESTRO. The tests run as part of `npm test`. See [`docs/compliance/`](docs/compliance/) for the mappings.


## Request Policies

OAuth scopes can't distinguish between "draft an email" and "send an email". They're both `gmail.send`. Request policies fill that gap.

```yaml
# ~/.aquaman/config.yaml
policy:
  anthropic:
    defaultAction: allow
    rules:
      - method: "*"
        path: "/v1/organizations/**"
        action: deny          # block admin/billing API
  openai:
    defaultAction: allow
    rules:
      - method: "*"
        path: "/v1/organization/**"
        action: deny
      - method: DELETE
        path: "/v1/**"
        action: deny          # no deletions
  slack:
    defaultAction: allow
    rules:
      - method: "*"
        path: "/api/admin.*"
        action: deny          # Slack Web API admin methods
  github:
    defaultAction: allow
    rules:
      - method: DELETE
        path: "/repos/**"
        action: deny          # no deleting repositories, branches or releases
```

- **Paths are the upstream API's full path** after the service prefix: Slack's Web API is `/api/<method>`, GitHub's is `/repos/...`. A policy applies to a builtin service or one you defined in `services.yaml`. Presets before v0.15.0 used `/admin.*` and `/v1/users/*/messages/send`, which never matched real traffic. `aquaman doctor` flags those if they're still in your config.
- **No policy = allow all** (backward compatible)
- **First match wins**: rules evaluated top-to-bottom, unmatched requests fall through to `defaultAction`
- **Denied before auth**: blocked requests never get real credentials
- **Path globs:** `*` matches within a segment, `**` matches zero or more segments
- `aquaman setup` writes a starting policy for `anthropic` and `openai` when it stores their keys and they have none.
- `aquaman policy list` / `aquaman policy test <svc> <method> <path>` for inspection / dry-runs.

## Credential Backends

Bring your own vault: aquaman runs no vault service. Pick the backend you already run; secrets stay there, and the proxy reads them in place. The encrypted file is for when you have none. A reference can point at an item you already have (`aquaman credentials link github/token op://Private/GitHub/token`), so nothing is typed twice.

| Backend | Best For | Setup |
|---|---|---|
| `keychain` | Local dev on macOS (default) | Works out of the box |
| `encrypted-file` | Linux and WSL2 without a keyring | AES-256-GCM, password-protected |
| `keepassxc` | Existing KeePass users | `npm i -g kdbxweb argon2` (optional peers since v0.14.1), then set `AQUAMAN_KEEPASS_PASSWORD` or a key file |
| `1password` | Team credential sharing | `brew install 1password-cli && op signin`. For unattended agents use a [service account](https://developer.1password.com/docs/service-accounts/) (`OP_SERVICE_ACCOUNT_TOKEN`) |
| `vault` | Enterprise secrets management | Set `VAULT_ADDR` + `VAULT_TOKEN` |
| `systemd-creds` | Linux with systemd ≥ 256 | TPM2-backed, no root required |
| `bitwarden` | Bitwarden users | `bw login`, then `aquaman unlock` in a terminal once the daemon runs (Bitwarden asks for the master password; the daemon keeps the session in memory). `export BW_SESSION=$(bw unlock --raw)` before starting the daemon works too |
| `keeper` | Keeper password manager users (v0.16.0+) | `pip install keepercommander`, log in once with `keeper shell` and turn on `this-device persistent-login on`, create a folder for aquaman, then `export AQUAMAN_KEEPER_FOLDER_UID=<folder UID>`. Records are titled `aquaman::<service>::<key>` |

`aquaman setup` auto-detects a sensible default (macOS → `keychain`; Linux → `keychain` if libsecret, else `systemd-creds` if systemd ≥ 256, else `encrypted-file`).

With `bitwarden` the daemon starts and stays up while the vault is locked, for example after `aquaman service install` started it at login. Requests that need a credential answer `vault_locked` with the fix `Run: aquaman unlock` until a person has run it in a terminal; `aquaman lock` makes the daemon drop the session again. The session is never written to disk, the keychain or the login item. Details: [Bitwarden: unlock after you log in](https://aquaman.sh/docs/autostart/#bitwarden-unlock-after-you-log-in).

`encrypted-file` is the last resort for a headless Linux machine without a native keyring. For better security on Linux, install `libsecret-1-dev` (GNOME Keyring), use `systemd-creds` (TPM2 binding), or use 1Password/Vault.

### Slow upstreams

The proxy answers `504` when an upstream sends nothing for 30 seconds. The model providers and AWS get 11 minutes, because a model call that is not streamed sends nothing until the whole answer is ready, and Telegram gets 3 minutes for its long poll. Change the 30 seconds with `credentials.upstreamIdleTimeoutSeconds` in `~/.aquaman/config.yaml`; a service with a longer time of its own keeps it.

### Credential caching (v0.13.1+)

Backends with a per-access cost, like `1password` (a biometric prompt per read in desktop-app mode), `bitwarden` (~1-2 s CLI spawn), `keeper` (a Commander spawn that logs in and syncs) and `vault` (an HTTP round-trip), are cached **in the daemon's memory** for 15 minutes by default, so a busy agent session unlocks the vault once per window instead of once per request. The other backends are already fast or cache internally, so caching is off for them by default. Tune with `credentials.cacheTtlSeconds` in `~/.aquaman/config.yaml` (or `AQUAMAN_CACHE_TTL`); `0` disables.

The trade-off: a per-access biometric prompt is a user-presence check, and the cache removes per-access presence for the TTL window. For unattended agents that prompt never gets answered, so the vault gets abandoned for a plaintext `.env`, which is strictly worse. The cache does **not** move the isolation boundary: values live only in the proxy process (where they already transit on every request), are never written to disk, and are invalidated immediately when you rotate through `aquaman credentials add`. Writes always go to your vault. Conformance-tested in [`test/compliance/cache-residency.test.ts`](test/compliance/cache-residency.test.ts). For zero prompts with 1Password, use a service account scoped to the `aquaman` vault; `aquaman doctor` will point you there.

### Audit log size

The audit log is kept in files of at most 10 MB under `~/.aquaman/audit/chains/`, one per process that writes and a new one when a file is full. The log holds about 110 MB before the oldest files are deleted. `audit.maxArchives` in `~/.aquaman/config.yaml` changes that (the limit is 10 MB times that number plus one); `0` keeps every file.

## How aquaman compares

Most agent hosts now protect credentials in some way, and other tools cover similar ground. The difference that matters is whether a key is injected at egress, so the program never holds it, or into the program's environment. aquaman injects at egress for traffic through its proxy and into the environment for a coding agent's commands. Its place is the vault you already have, across several hosts, with setup and credential requests an agent can run itself and a hash-chained log of each use. It is not a sandbox. Its release record, tests and OpenSSF Scorecard are public.

The full table, when to pick something else, and what aquaman does not do: [aquaman compared with other approaches](https://aquaman.sh/docs/compare/).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Versions up to 0.17.2 were released under the MIT License.
