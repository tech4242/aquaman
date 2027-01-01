# aquaman compared with other ways to keep credentials from AI agents

Where aquaman fits, and where something else is the better choice. Facts about other projects are from their own documentation and source, read on 2026-11-16 (fnox and nono on 2026-11-18). If something is wrong or out of date, please open an issue.

## Two mechanisms

The difference that matters most is who holds the key:

- **Injected at egress.** The program holds a placeholder. A proxy outside it swaps in the real key on the way to the API.
- **Injected into the environment.** The program is started with the real key. The conversation does not see it and output can be masked, but the program holds it.

aquaman does either, depending on the path ([the three hand-offs](how-it-fits.md)):

| aquaman path | Mechanism |
|---|---|
| Moved `.env` keys, OpenClaw, Hermes, apps routed with `--via-proxy` | At egress, with request policies |
| Docker Sandboxes, OpenShell | The host injects at egress; aquaman supplies the value |
| Commands of a coding agent, by default | Into the environment of each command, output redacted |

## At a glance

| | For a coding agent's commands | Where the secret is kept | Account | Record of each use |
|---|---|---|---|---|
| **aquaman** | Environment, per command, output redacted. At egress for an app that takes a base URL | The vault you already use, or an encrypted file | No | Hash-chained log on your machine, its last position anchored in your vault |
| 1Password `op run` | Environment, output masked | 1Password | 1Password | On the account side; not examined in detail |
| fnox `proxy run` | At egress, through a local HTTPS proxy with its own certificate authority; optional OS sandbox | About thirty providers | No | Log of method, host, path and secret name; no integrity protection described |
| nono | At egress, through a local proxy or TLS interception; runs the agent in an OS sandbox. Signs AWS requests | OS keychain, 1Password, Bitwarden, Apple Passwords, a file or a command | No | Per-session log with a hash chain, checked by `nono audit verify` |
| dotenvx | Environment of the agent itself, output redacted | Encrypted `.env` files in the repository | No | None in the open source CLI |
| Doppler | Environment, at launch | Doppler | Doppler | "Every secret access is logged" |
| Claude Code sandbox credentials | At egress in `mask` mode, with the sandbox and an experimental setting | Environment variables and files | No | None documented |
| Codex credential masking | At egress. Under development, off by default | Environment variables and files | No | Not examined |
| Docker Sandboxes | At egress, inside a sandbox | OS keychain, or a command you configure | Docker | Not examined |
| OpenShell | At egress, inside a sandbox | Its own store or a driver | No | Event log; no record of each use documented |
| Infisical Agent Vault | At egress, through its proxy | Infisical | Infisical | Session logs in an S3 bucket you provide |
| OneCLI | At egress, through its gateway | Its own store, Bitwarden or 1Password | OneCLI Cloud, or self-hosted | Not examined |

"Not examined" means we did not verify it, not that it is missing.

## Choose aquaman when

- Your keys are in a password manager, or in `.env` files you want them out of, and you do not want a new account.
- You want an app, not only a command line: the Mac app finds keys, moves them, and shows every agent and request.
- You want the agent to ask for keys itself, with you approving each in a dialog.
- You use several agents and want one place for keys and one log.
- You want to limit, per endpoint, what a key can do.

## Choose something else when

- **You have 1Password and only need variables for local commands.** `op run` does that. aquaman can use the same items later.
- **The program must never hold the key, for any API.** fnox does that by terminating TLS locally. aquaman needs an app that accepts a base URL, and no certificate.
- **You want the agent itself boxed in.** nono runs it in a kernel sandbox. aquaman has none.
- **You only use Claude Code with its sandbox, or Docker Sandboxes with the keychain.** Both have protection built in.
- **You share secrets across a team, CI and production.** That is Doppler, Infisical or your platform's own store.
- **You need per-user OAuth consent across an organisation.** That is an identity provider's job.

## What to know before trusting it

- **Local and inspectable.** Open source, no account, no telemetry, no hosted service. Config and logs are plain files under `~/.aquaman`.
- **Releases are verifiable.** npm packages are published from GitHub Actions with provenance (`npm audit signatures` checks it) and have no install scripts of their own. The first release was on 6 February 2026; the [changelog](changelog.md) has them all.
- **Tested by attacking it.** More than 5,000 tests, with line coverage held at 95% or more for each npm package. The security tests have one row per attack: respelling a request to pass a deny rule, raw bytes at the parser, a changed audit log ([mappings to standards](compliance/nist-800-53.md)).
- **Reviewed, with the findings published.** Before 0.18.2 the project assessed the code against OWASP, NIST and BSI guidance; the findings and fixes are in [0.18.2](changelog.md#0182).
- **Public scores.** [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/tech4242/aquaman), recomputed on every change to `main` (7.4 of 10 on 2026-11-23), and the OpenSSF [Best Practices badge](https://www.bestpractices.dev/projects/17039).
- **Security issues are published** as [advisories](https://github.com/tech4242/aquaman/security/advisories) with the fix. Stay on the latest release.

## What aquaman does not do

- It is not a sandbox. It keeps keys away from the agent and from apps routed through it; software running as your user is outside what it protects against.
- A coding agent's command receives the real key while it runs, unless its app is routed through the proxy.
- The proxy sees only clients that can be pointed at it, for services it has a definition for: 28 built in, others in `services.yaml`.
- The log is anchored in your vault at most once a minute (every 15 minutes with 1Password, Bitwarden or Keeper), not per entry.
- No Windows outside WSL2, no team sharing, and it is not for CI or production.
