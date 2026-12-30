# aquaman-plugin: credential broker for AI agents (OpenClaw)

**No account. Bring your own vault. Runs locally.** aquaman keeps API keys and tokens in the vault you already use (Keychain, 1Password, Bitwarden, HashiCorp Vault, KeePassXC, Keeper, systemd-creds or an encrypted file) and injects them when a request or command needs them. The agent works with references such as `aquaman://github/token` and never holds the secret.

This package is the adapter for the [OpenClaw Gateway](https://openclaw.ai). It starts [`aquaman-proxy`](https://www.npmjs.com/package/aquaman-proxy) (exact-pinned, same author) with the gateway and routes model traffic and Telegram through it, so provider keys are not in the gateway process.

| Package | For | Install |
|---|---|---|
| [`aquaman-proxy`](https://github.com/tech4242/aquaman/tree/main/packages/proxy) | Everyone: the daemon, vault access, audit log, request policy and the `aquaman` CLI | `npm install -g aquaman-proxy` |
| [`aquaman-coder`](https://github.com/tech4242/aquaman/tree/main/packages/coder) | Claude Code, Codex, Grok Build, Antigravity and Copilot CLI | `npm install -g aquaman-coder` |
| **`aquaman-plugin`** (this package) | OpenClaw | `openclaw plugins install clawhub:@tech4242/aquaman-plugin` |
| [`aquaman-hermes`](https://github.com/tech4242/aquaman/tree/main/packages/hermes) | Hermes | `hermes plugins install aquaman --enable` |

**Guides:** [Claude Code](https://aquaman.sh/docs/claude-code/) · [Codex](https://aquaman.sh/docs/codex/) · [Grok Build](https://aquaman.sh/docs/grok-build/) · [Antigravity](https://aquaman.sh/docs/antigravity/) · [Copilot CLI](https://aquaman.sh/docs/copilot/) · [OpenClaw](https://aquaman.sh/docs/openclaw/) · [Hermes](https://aquaman.sh/docs/hermes/) · [Docker Sandboxes](https://aquaman.sh/docs/docker-sandboxes/) · [OpenShell](https://aquaman.sh/docs/openshell/) · [how it fits together](https://aquaman.sh/docs/how-it-fits/) · [for agents](https://aquaman.sh/docs/agent-setup/) · [compared with alternatives](https://aquaman.sh/docs/compare/)

**Security:** [policy and how to report](https://aquaman.sh/docs/security/) · [published advisories](https://github.com/tech4242/aquaman/security/advisories) · [what to know before trusting it](https://aquaman.sh/docs/compare/#what-to-know-before-trusting-it) · [adversarial tests of the request path](https://github.com/tech4242/aquaman/blob/main/test/compliance/request-target-integrity.test.ts) · [what aquaman does not do](https://aquaman.sh/docs/compare/#what-aquaman-does-not-do)

**Requires:** Node.js 18 or later for the proxy, on macOS, Linux or WSL2. OpenClaw itself needs the Node version it declares (24.16 or later on current lines).

Inside OpenClaw the gateway is wired by `aquaman openclaw setup`, below. The agent-run setup and credential-request commands in the other packages are for coding agents (Claude Code, Codex) and are not part of this plugin: the proxy it starts never shows a dialog, never accepts a credential request and never hands out a credential value.

```
Agent / OpenClaw Gateway              Aquaman Proxy
┌──────────────────────┐              ┌──────────────────────┐
│                      │              │                      │
│  models.providers.*  │══ loopback ═>│  Keychain / 1Pass /  │
│  .baseUrl = 127.0.0.1│   (models)   │  Vault / Encrypted   │
│                      │<═ Socket ════│                      │
│  channels.telegram   │══ loopback ═>│  + Policy enforced   │
│  .apiRoot = 127.0.0.1│  (Telegram)  │  + Auth injected:    │
│                      │              │    header / url-path │
│                      │              │    basic / oauth     │
│                      │              │                      │
│  No credentials.     │  ~/.aquaman/ │                      │
│  Token-gated loopback│  proxy.sock  │                      │
│  No keys to read.    │  (chmod 600) │                      │
└──────────────────────┘              └──┬──────────┬────────┘
                                         │          │
                                         │          ▼
                                         │  ~/.aquaman/audit/
                                         │  (hash-chained log)
                                         ▼
                               api.anthropic.com / api.mistral.ai /
                               api.telegram.org  …
```

## What it does

1. **Bring your own vault**: aquaman runs no vault service; secrets stay in the store you already run: Keychain, 1Password, HashiCorp Vault, Bitwarden, Keeper, KeePassXC or systemd-creds, or in an encrypted file if you have none.
2. **Agent gets a proxy URL**: model and Telegram requests go to the proxy's token-gated loopback listener; the proxy injects auth headers on the fly.
3. **Dangerous endpoints blocked**: request policies deny admin APIs, prevent deletions, block sends - *before* credentials are even injected.
4. **Hash-chained audit log**: every credential use logged with SHA-256 hash chains.

## Quick Start

```bash
openclaw plugins install clawhub:@tech4242/aquaman-plugin   # 1. install plugin + proxy
openclaw aquaman setup                                      # 2. store your API keys, wire up plugin
openclaw                                                    # 3. done - proxy starts automatically
```

The `aquaman-proxy` binary is bundled as an exact-pinned npm dependency - no separate download or install needed.

> **Using npm directly?** `npm install -g aquaman-proxy && aquaman openclaw setup` does the same thing - installs the proxy CLI, stores your keys, installs the plugin into `~/.openclaw/extensions/aquaman-plugin/`, and wires the credentials (OpenClaw 2026.6.5 or later).

Troubleshooting: `openclaw aquaman doctor` (or `aquaman openclaw doctor` from a regular shell).

## Security model

Aquaman keeps API credentials out of the agent process by running them in a separate proxy process. The agent never sees the secret - only a local proxy URL and a marker; the proxy authenticates and forwards. See the [architecture diagram in the main README](https://github.com/tech4242/aquaman#how-it-works).

**How model traffic reaches the proxy**

- `aquaman openclaw setup` enables aquaman's loopback listener and points `models.providers.<svc>.baseUrl` at it (`http://127.0.0.1:<port>/anthropic`, `…/openai/v1`). That is OpenClaw's documented local-provider pattern, and it trusts that exact origin for model requests.
- The SecretRef resolver hands the gateway the **loopback token** as the provider api key. The listener is token-gated, the token only grants access to 127.0.0.1, and the proxy strips it before injecting your real key from the vault.
- Why not the Unix socket: OpenClaw's model transport builds its own HTTP client. It never calls `globalThis.fetch`, so it cannot be sent to a socket. `aquaman openclaw doctor` fails if a provider is credential-wired but not routed.

**Channel credentials: Telegram routed, the rest at rest only**

Each channel builds its own HTTP client per request, so this plugin's interceptor no longer sees channel traffic. Model-provider isolation is unaffected, since it no longer depends on the interceptor either.

Telegram is the one bundled channel with an endpoint override. `aquaman openclaw setup` sets, through `openclaw config patch`:

```json5
{ channels: { telegram: { apiRoot: "http://127.0.0.1:8585/telegram", botToken: { source: "exec", provider: "aquaman", id: "telegram/bot_token" } } } }
```

The Bot API carries its token in the URL path rather than a header, so the loopback token travels in the `/bot<TOKEN>` segment. The proxy accepts it there, strips it, and injects your real bot token from the vault. Setup leaves a channel untouched and says why when it uses a self-hosted `apiRoot`, a `tokenFile`, multiple accounts, or has no vault credential yet.

Telegram and model traffic go through the proxy and are audited. Other channels are vault storage and `aquaman openclaw migrate` only: their tokens are stored in the vault (at rest). Discord can be pointed elsewhere only through a process-wide `DISCORD_API_URL` that also moves its WebSocket, which the proxy does not carry; Matrix, Mattermost and Nextcloud Talk already point at your own server. `aquaman openclaw doctor` reports which of your channels are in which group.

### Transports and access control

The proxy listens two ways, and which one a host uses depends on what that host can dial:

- **Unix socket** `~/.aquaman/proxy.sock` (`0600`): coding agents and anything else that can dial a socket. File permissions mean only processes running as you can connect.
- **Loopback TCP** `127.0.0.1:<port>`, token-gated: Hermes (v0.13.0+), OpenClaw model traffic and Telegram (v0.15.0+), because each builds its own HTTP client.

The token is a capability to reach the local proxy, not a credential: generated per install, stored in `~/.aquaman/config.yaml` (`0600`), stripped by the proxy before your real key is injected. A loopback port has no file permissions as the socket does, so the token is the gate there and the listener stays off until a host needs it. Full table in the [root README](https://github.com/tech4242/aquaman#transports-and-access-control).

**What the agent process gets**

- **Not your keys.** They are in the proxy's address space. The proxy this plugin spawns (`aquaman openclaw plugin-mode`) serves no endpoint that returns a credential value. Use 0.15.0 or later.
- **Requests through the proxy** to the services in your `services` list. Request policy (deny rules, enforced before injection) bounds what those requests can do, and every one is in the hash-chained audit log.
- **If you also run `aquaman daemon`** (for coding agents, moved keys or the Hermes secret source): one proxy serves the machine, and it is the daemon. The plugin's own proxy waits while a daemon runs, and serves again when it ends. It never serves the broker.

aquaman is not a sandbox: software running as the same user on the machine is outside what it protects against.

**Proxy process**

- The plugin spawns the `aquaman` binary from the `aquaman-proxy` npm package, declared as an exact-pinned dependency (no semver range) and published by the same author (`tech4242`). After spawn, the plugin checks the running proxy's reported version against its own and logs a warning if they disagree.
- The proxy gets a list of the gateway's environment variables, not all of them: the process basics, what your vault's tool needs to reach the vault, and the settings under aquaman's and the vault tools' own prefixes. A key exported for something else is not passed on.
- The spawn (`aquaman openclaw plugin-mode`) is what triggers the `dangerous-exec` finding in OpenClaw's static scanner. It's intentional and is the whole point of the plugin.

**HTTP interceptor scope**

- The plugin replaces the gateway's global `fetch`. A request to the host of a service in the plugin's `services` list goes to the local proxy, without the key header it carried; model and Telegram traffic does not pass through here, it is routed by `openclaw.json`. Channels you didn't opt into keep talking to the upstream directly.
- The interceptor uses a Unix Domain Socket (no TCP, no network exposure). UDS file permissions are `chmod 0o600`, enforced explicitly at proxy startup (v0.12.0+).

**Credential wiring: SecretRef**

- `aquaman openclaw setup` wires the plugin through OpenClaw's canonical **SecretRef** credential surface: the manifest declares an exec resolver (`secretProviderIntegrations.aquaman` → `dist/secrets-resolver.mjs`) and `openclaw.json` gets `models.providers.<svc>.apiKey` refs pointing at it (and `channels.telegram.botToken`, when Telegram is routed). The resolver returns the loopback token only for a reference whose endpoint in `openclaw.json` (`baseUrl`, `apiRoot`) is the proxy, and the `aquaman-proxy-managed` placeholder otherwise, when no listener is configured, or when it cannot read the config whole (comments, trailing commas, `$include`). Either way it's a marker: real keys stay in your vault, and the proxy strips the marker and injects the real credential per request.
- No `openclaw doctor --fix` import step, and the wiring survives OpenClaw's plaintext-scrub flows (`openclaw secrets configure --apply`). `aquaman openclaw doctor` reports the wiring state.

**A leftover `auth-profiles.json`**

- aquaman-plugin 0.14 and earlier wrote `~/.openclaw/agents/<id>/agent/auth-profiles.json`. On OpenClaw 2026.8.1 and later that file locks `anthropic` and `openai` out ("requires legacy credential migration"). Run `openclaw doctor --fix` once to archive it; `aquaman openclaw doctor` tells you when it is there.

**Audit log**

- Every credential use is recorded under `~/.aquaman/audit/chains/` with a SHA-256 hash chain so an altered or inserted entry is detectable. The log stays local - no telemetry.
- `aquaman openclaw doctor` surfaces audit log issues; `aquaman audit tail` shows recent entries.
- Operators can constrain which upstream endpoints get proxied (and therefore credentialed) via the `policy` config in `~/.aquaman/config.yaml`. Denied requests return 403 before any credential is injected.

**Host surface the plugin touches**

- `process:spawn`: `aquaman` (the proxy binary; see "Proxy process" above).
- `global:override`: `globalThis.fetch` (the interceptor; scoped to your `services` list).
- Agent tool `aquaman_status`, declared in the manifest's `contracts.tools` (OpenClaw drops undeclared tools).

### Scanner findings

`openclaw security audit --deep` reports two expected findings:

- **`dangerous-exec`** on the proxy-manager module: the plugin spawns the proxy as a separate process. This is how credential isolation works.
- **`tools_reachable_permissive_policy`**: advisory about your tool policy, not an aquaman vulnerability. Set `"tools": { "profile": "coding" }` in `openclaw.json` if your agents handle untrusted input.

ClawHub's ClawScan additionally produces a higher-level review of plugin behavior. See the publisher note on the package page for context on each item.

`aquaman openclaw setup` appends the plugin to your `plugins.allow` list if you have one, and never creates one. That list governs OpenClaw's own plugins too, including the `anthropic`/`openai` model providers, so a list holding only `aquaman-plugin` blocks them, and setup did exactly that through v0.14.x. If you have that leftover list, add `"anthropic"` and `"openai"` to it. `aquaman openclaw doctor` flags it.

## Available commands

All commands work via OpenClaw CLI or your terminal:

| OpenClaw CLI | Terminal | Description |
|---|---|---|
| `openclaw aquaman setup` | `aquaman openclaw setup` | OpenClaw bundle - vault wizard + plugin install + credential wiring |
| `openclaw aquaman doctor` | `aquaman openclaw doctor` | Deep diagnostic for the OpenClaw integration |
| `openclaw aquaman credentials list` | `aquaman credentials list` | List stored credentials |
| `openclaw aquaman credentials add` | `aquaman credentials add` | Add a credential (interactive) |
| `openclaw aquaman policy-list` | `aquaman policy list` | Show request policy rules |
| `openclaw aquaman audit-tail` | `aquaman audit tail` | Recent audit entries |
| `openclaw aquaman services-list` | `aquaman services list` | List configured services |
| `openclaw aquaman status` | `aquaman openclaw status` | Whether the proxy runs, and which model providers are not routed through it |

Slash command in chat: `/aquaman-status`. The other commands run in a terminal as `openclaw aquaman <command>`.

## Config options

`aquaman openclaw setup` sets these in `~/.openclaw/openclaw.json` through `openclaw config patch` (aquaman does not write the file itself):

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `backend` | `"keychain"` \| `"1password"` \| `"vault"` \| `"encrypted-file"` \| `"keepassxc"` \| `"systemd-creds"` \| `"bitwarden"` \| `"keeper"` | `"keychain"` | The vault that setup recorded. The proxy reads it from `~/.aquaman/config.yaml`; change it there or with `aquaman openclaw setup` |
| `services` | `string[]` | `["anthropic", "openai"]` | Services to proxy (also gates which hostnames the interceptor redirects, v0.11.4+) |
| `autoGenerateAuthProfiles` | `boolean` | | No longer used; accepted so that an existing config stays valid |

Advanced settings (audit, vault, request policies) go in `~/.aquaman/config.yaml`. See the [request policy docs](https://github.com/tech4242/aquaman#request-policies).

## Documentation

- **[Root README](https://github.com/tech4242/aquaman#readme)**: value prop, Quick Start for each host, security model
- **[`aquaman-proxy`](../proxy)**: core CLI and daemon
- **[`aquaman-coder`](../coder)**: coding-agent adapter (Claude Code, Codex)

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
