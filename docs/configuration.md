# Configuration

Settings are in `~/.aquaman/config.yaml`. `aquaman setup` writes it, and `aquaman doctor` checks it. Restart the daemon after editing it by hand (`aquaman stop`, then start it again). It does not start on a file it cannot read.

## Vaults

| `--backend` | For | What it needs |
|---|---|---|
| `keychain` | A Mac, or a Linux desktop | Nothing on macOS; libsecret on Linux |
| [`1password`](1password.md) | Keys in 1Password | The `op` CLI, signed in |
| [`bitwarden`](bitwarden.md) | Keys in Bitwarden | The `bw` CLI, and `aquaman unlock` |
| [`keeper`](keeper.md) | Keys in Keeper | Keeper Commander, logged in |
| `vault` | HashiCorp Vault | `VAULT_ADDR` and `VAULT_TOKEN` |
| `keepassxc` | A KeePass database | aquaman installed with npm (not Homebrew), `npm install -g kdbxweb argon2`, and `AQUAMAN_KEEPASS_PASSWORD` or a key file; the paths are `credentials.keepassxcDatabasePath` and `credentials.keepassxcKeyFilePath` |
| `systemd-creds` | Linux servers with systemd 256 or later | Nothing, no root. Uses the TPM2 if there is one |
| `encrypted-file` | Linux and WSL2 without a keyring | A password of 12 characters or more in `AQUAMAN_ENCRYPTION_PASSWORD` |

`aquaman setup --backend <name>` chooses one. Without it: the Keychain on macOS; on Linux the keyring if libsecret is there, else `systemd-creds`, else the encrypted file. References such as `aquaman://github/token` stay the same whichever you use, and you can use [more than one](move-keys.md#more-than-one-vault).

**Caching.** 1Password, Bitwarden, Keeper and HashiCorp Vault are slow to ask or prompt you, so the daemon keeps their values in memory for 15 minutes. `credentials.cacheTtlSeconds` (or `AQUAMAN_CACHE_TTL`) changes that, `0` turns it off, and `aquaman credentials refresh` empties it, for example after you changed a key in the vault itself. Nothing is cached on disk.

## Request policies

A policy says which methods and paths a key may be used for. It applies to requests that go through the proxy: OpenClaw, Hermes, moved `.env` keys and apps routed with `--via-proxy`, not to a coding agent's own commands. A denied request gets a 403 and no key.

```yaml
policy:
  stripe:                                # read-only
    defaultAction: deny
    rules:
      - { method: GET, path: "/v1/**", action: allow }
  github:                                # everything but deleting
    defaultAction: allow
    rules:
      - { method: DELETE, path: "/repos/**", action: deny }
```

| Key | Meaning |
|---|---|
| `defaultAction` | `allow` or `deny`, when no rule matches. Left out, it is `allow` |
| `rules` | Read from the top; the first that matches decides |
| `method` | An HTTP method, or `"*"` for any (quoted) |
| `path` | The API's own full path, after the service name and without the query. `*` matches within one segment, `**` any number of segments |
| `action` | `allow` or `deny` |

- A service without a policy has no restriction. When `aquaman setup` stores an Anthropic or OpenAI key, it adds a starting policy: no admin endpoints, and for OpenAI no `DELETE`. `--no-policy` skips that.
- A deny rule ignores upper and lower case; an allow rule matches exactly.
- A request is refused if any way of reading it is denied: the proxy also checks a method named in an override header or a `_method` query parameter, and a path named in `X-Original-URL`.
- **`methodInBody: true`** beside `defaultAction` is for an API built on Rails, Symfony, Laravel or Phoenix, which may carry out a method named in the request body. The proxy then reads form and JSON bodies for it and refuses bodies it cannot read, multipart uploads included.
- AWS has [two more fields](aws.md#limit-what-the-keys-can-do).

```bash
aquaman policy list
aquaman policy test stripe DELETE /v1/customers/cus_1    # DENIED (no matching rule, default: deny)
```

## Services

28 services are built in; `aquaman services list` shows them with their address and key name. Add another HTTP API in `~/.aquaman/services.yaml`:

```yaml
services:
  - name: linear
    upstream: https://api.linear.app
    authHeader: Authorization
    authPrefix: ""            # "Bearer " for bearer tokens; empty for a bare key
    credentialKey: api_key
```

Restart the daemon, then approve where the key goes, in a dialog: `aquaman services approve linear`. All fields, basic auth included: [your own service](app-through-proxy.md#your-own-service).

## The audit log

Every use of a key is an entry in `~/.aquaman/audit/chains/`: when, which service, who asked, the method and path, and the result. No values, query strings or bodies.

```bash
aquaman audit tail
aquaman audit verify
```

| Who asked | Meaning |
|---|---|
| `operator` | A command of yours, or a coding agent's |
| `agent:openclaw`, `agent:hermes` | That agent, by its own token. `loopback` for one set up before 2.0 |
| `project:<name>` | A project whose `.env` keys were moved |
| `route` | An app started with `--via-proxy` |
| `openshell` | The OpenShell driver |

A forwarded request has two entries, one before it is sent and one with the outcome. No key is handed out and no request sent unless its entry was written.

Entries are chained by SHA-256, and the last position is kept in your vault. `aquaman audit verify` detects an entry that was altered, inserted or deleted, and a log that was cut short before its anchored entry, emptied, deleted or rebuilt ([details](compliance/nist-800-53.md#the-audit-logs-anchor)).

The log keeps about 110 MB before the oldest files are deleted. `audit.maxArchives` changes that: 10 MB times the number plus one, `0` keeps everything. `audit.enabled: false` turns the log off.

## Transports and access control

| Used by | How it connects | Who gets in |
|---|---|---|
| Coding agents, `aquaman get`, the Mac app's command | Unix socket `~/.aquaman/proxy.sock` | Only your user (file mode `0600`) |
| OpenClaw, Hermes, moved `.env` keys, `--via-proxy` apps | `127.0.0.1:8585` | Only requests with a token aquaman made |
| OpenShell | Unix socket `~/.aquaman/openshell.sock` | Only your user |

The listener on `127.0.0.1` is off until something needs it. Its tokens open the local proxy and nothing else; the proxy removes them before it adds the key. `loopback.port` changes the port; set it before you move keys or connect agents, because their files hold the address.

A client that can use a Unix socket needs no setup: `curl --unix-socket ~/.aquaman/proxy.sock http://aquaman.local/anthropic/v1/models`. This way, and with an agent's token, the proxy forwards only for `credentials.proxiedServices` (Anthropic, OpenAI, Slack, Discord and GitHub unless you change it).

## Slow services

The proxy answers 504 when a service sends nothing for 30 seconds. Model providers and AWS get 11 minutes, Telegram 3. `credentials.upstreamIdleTimeoutSeconds` changes the 30.
