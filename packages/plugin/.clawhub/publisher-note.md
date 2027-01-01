The aquaman plugin keeps OpenClaw's model provider keys and the Telegram bot token in a separate proxy process. The gateway holds a local token and the proxy's address, never the key. Each release is run against the OpenClaw version recorded in `package.json` (`openclaw.build` / `openclaw.compat`). The repository has a runnable conformance suite under `test/compliance/`, mapped to MITRE ATLAS v5.4.0 and NIST SP 800-53 Rev 5 controls (`npx vitest run test/compliance/`).

Starting the `aquaman` program as a separate process is the plugin's purpose, and is what the `dangerous-exec` finding is about. The program comes from the `aquaman-proxy` npm package, an exact-pinned dependency by the same author (tech4242). The plugin logs a warning when the running proxy is of another version.

The proxy gets a list of the gateway's environment variables, not all of them: process basics, locale, the display and session bus, HTTP proxy and certificate settings, and the variables under aquaman's and the vault tools' own prefixes (`AQUAMAN_`, `VAULT_`, `BW_`, `BITWARDENCLI_`, `OP_`, `KEEPER_`, `KSM_`). Those can hold the token your vault's tool signs in with. Use a token with a narrow policy.

The plugin replaces the gateway's global `fetch` for the services in its `services` list and removes `Authorization` and `X-API-Key` from those requests before they go to the local proxy. Requests to other hosts are not touched. The plugin writes no files and sets no environment variables.

OpenClaw's own config is changed by `aquaman openclaw setup`, a command the user runs, through `openclaw config patch`.

The audit log under `~/.aquaman/audit/chains/` records request metadata (service, method, path, outcome) in SHA-256 hash chains, no credential values. It stays on the machine. The request policy in `~/.aquaman/config.yaml` can deny endpoints before a credential is added; a denied request is answered 403.

Source: https://github.com/tech4242/aquaman
