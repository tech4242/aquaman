# aquaman compared with other ways to keep credentials from AI agents

Where aquaman fits, and where something else is the better choice. Facts about the first table were read in the projects' own documentation on 2027-01-01, those of the second in November 2026. If something is wrong or out of date, please open an issue.

## In short

| You want | Use |
|---|---|
| The keys on your Mac found, moved into your own vault and shown in an app | **aquaman** |
| One place and one log for several agents on your machine | **aquaman** |
| Secrets described in the repository, the same on a laptop and in CI | fnox or varlock |
| The agent itself boxed in | nono |
| A shared gateway for a team, or sign-in to many apps | OneCLI or Agent Vault |
| Variables for local commands, and you have 1Password | `op run` |

## Open source tools like it

| | aquaman | fnox | nono | varlock | OneCLI | Agent Vault |
|---|---|---|---|---|---|---|
| **Use it in** | Mac app, CLI | CLI | CLI | CLI | Web, CLI | Web, CLI |
| **Finds plain-text keys** | Whole machine | One folder | – | Those in your schema | – | – |
| **Clears `.env`** | Into your vault | Into its config | – | Encrypted in place | – | – |
| **Proxy adds the key** | ✓ | ✓ | ✓ | ✓ preview | ✓ | ✓ |
| **For any API** | Needs a base URL | ✓ | ✓ | ✓ | ✓ | ✓ |
| **Your own vault** | ✓ | ✓ | ✓ | ✓ | ✓ | – |
| **Asks you first** | ✓ | – | ✓ | ✓ | ✓ | ✓ |
| **Log of each use** | ✓ | ✓ opt-in | ✓ | ✓ | ✓ | ✓ |
| **Sandbox** | – | ✓ opt-in | ✓ | – | – | – |
| **Runs on** | Your machine | Machine, CI | Your machine | Machine, CI | Cloud or server | Your server |

"–" means we did not find it in the documentation.

## Built in, or from a vendor

| | How the key reaches the program | Where it is kept |
|---|---|---|
| 1Password `op run` | Environment, output masked | 1Password |
| dotenvx | Environment, output redacted | Encrypted `.env` files in the repository |
| Doppler | Environment, at launch | Doppler |
| Claude Code sandbox credentials | Added by a proxy, in `mask` mode with the sandbox | Environment variables and files |
| Codex credential masking | Added by a proxy; under development, off by default | Environment variables and files |
| Docker Sandboxes | Added by a proxy, inside a sandbox | OS keychain, or a command such as `aquaman get` |
| OpenShell | Added by a proxy, inside a sandbox | Its own store, or a driver such as aquaman |

## How aquaman hands out a key

- **Added by the proxy.** The program holds a local token and never the key. For keys moved out of `.env`, OpenClaw, Hermes, and apps routed with `--via-proxy`. Rules per endpoint apply here.
- **Set for one command.** A coding agent's command gets the real key while it runs, and the output is redacted.
- **Handed to a sandbox**, which adds it itself.

More: [how it fits together](how-it-fits.md).

## What to know before trusting it

- **You can check it.** Open source, no account, no telemetry, no aquaman server. Settings and logs are plain files under `~/.aquaman`.
- **Releases are verifiable.** npm packages carry provenance from GitHub Actions (`npm audit signatures`) and have no install scripts of their own. The Mac app is signed and notarized.
- **Tested by attacking it.** More than 5,000 tests, line coverage of 95% or more for each npm package, and a security test per attack ([mappings to standards](compliance/nist-800-53.md)).
- **Public scores.** [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/tech4242/aquaman) and [Best Practices badge](https://www.bestpractices.dev/projects/17039).
- **Findings are published**, as [advisories](https://github.com/tech4242/aquaman/security/advisories) with the fix and in the [changelog](changelog.md). The first release was on 6 February 2026.

## What aquaman does not do

- **It is not a sandbox.** Software running as your user is outside what it protects against.
- **A coding agent's command holds the real key while it runs**, unless its app is routed through the proxy.
- **The proxy needs an app that takes a base URL**, and a service it knows: 28 built in, others in `services.yaml`.
- **The log is anchored in your vault** at most once a minute (every 15 minutes with 1Password, Bitwarden or Keeper), not per entry.
- **No Windows outside WSL2, no team sharing**, and it is not for CI or production.
