# aquaman-plugin (OpenClaw)

Runs inside the OpenClaw Gateway: it starts the proxy, answers references to keys and shows the status. The commands `aquaman openclaw …` are in `packages/proxy/src/openclaw/`. Scope is frozen: LLM providers and Telegram are routed, other channels are stored only.

## Files

| File | What it does |
|---|---|
| `index.ts` | Entry. No `child_process`, no `fetch`: OpenClaw's scanner reads the text, comments too |
| `src/proxy-manager.ts`, `src/proxy-restart.ts` | Starts the proxy and starts it again (the only file with `child_process` is `proxy-manager.ts`) |
| `src/proxy-health.ts`, `src/http-interceptor.ts` | Calls to the proxy; the interceptor for `globalThis.fetch` |
| `secrets-resolver.mjs` | Answers references. No dependencies, no vault, no network; works with the daemon down |
| `openclaw.plugin.json` | Manifest. Its `id` is the package name |
| proxy: `openclaw/config-file.ts` | The one way a change gets into `openclaw.json` |
| proxy: `openclaw/secretref.ts`, `channel-routing.ts`, `resolver-command.ts`, `integration.ts` | What is wired; Telegram; how the resolver is started; versions and detection |

The plugin writes no file and sets no environment variable. SDK types are declared locally. On a full load it names the providers that are not routed (`modelRouting()`). A proxy that exits is started again, but not one that never came up.

The proxy gets a list of the gateway's variables (`pickProxyEnv()`). It has to hold what `vault-cli.ts` passes on to a vault's tool, and no loader variable.

## Models

OpenClaw's model calls never use `globalThis.fetch`, so they are routed by address: setup sets `models.providers.<svc>.baseUrl` to the loopback listener (`/openai/v1` for OpenAI) and the key to a reference.

- **The local token goes to the proxy only.** OpenClaw sends a key wherever `baseUrl` points, so both ends check. `wireSecretRefProviders()` wires a provider whole or not at all and never replaces a person's `baseUrl`. The resolver gives the token only when `openclaw.json` shows the proxy as that reference's endpoint, else a placeholder; with a config it cannot see whole (`$include`, comments) always the placeholder. A new reference needs its endpoint in `destinationOf()`. Attacks: `test/compliance/openclaw-token-destination.test.ts`.
- Doctor fails on a provider with a reference and no loopback address.
- A forward proxy is not an alternative: it sees a tunnel and could add a key only with a certificate of its own.
- Never read a credential back from OpenClaw's storage or compare one: it shows sentinels (`oc-sent-…`).

## Telegram and the other channels

- Setup points `channels.telegram.apiRoot` at the proxy and makes `botToken` a reference. The local token arrives in the `/bot<TOKEN>` part of the path; `findUrlPathCredentialSlot()` takes it out before policy and puts the real one back **at the same place** (`/file/bot<TOKEN>/…`).
- All or nothing: with a self-hosted `apiRoot`, a `tokenFile`, several accounts or an empty vault the channel is left alone and reported.
- **A channel's token leaves `openclaw.json` only when the channel is routed in the same step** (`staysInConfig()`, `channelCanBeRouted()`): OpenClaw sends it itself.
- Use the literal `127.0.0.1`: one of OpenClaw's attempts is IPv4 only. `getUpdates` holds a poll for 30 seconds, hence the service's `minRequestTimeout`.
- Discord has only a process-wide `DISCORD_API_URL`, which also moves its WebSocket; the proxy does not carry that. Matrix, Mattermost and Nextcloud Talk point at the person's own server.

## `openclaw.json` belongs to OpenClaw

aquaman never writes it. `applyOpenClawPatch()` hands a merge patch to `openclaw config patch --stdin`.

- The patch holds references and no secret. Keep it so: it is saved and printed.
- Without an `openclaw` program, in read-only or Nix mode, or with `$include`, it is saved as `<configDir>/openclaw-setup.patch.json` with the command that applies it, and setup says that nothing was changed.
- Success is read back from the file (`patchIsApplied()`).
- The plugin is installed first: OpenClaw refuses its secrets provider otherwise.
- Decisions read the file as strict JSON, because `config get` hides references. Comments stop setup.
- A named profile is `~/.openclaw-<name>`, else `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` (`openclawPaths()`).

## Manifest

- The top-level keys are an allowlist: `id`, `name`, `version`, `description`, `activation`, `contracts`, `configSchema`, `nonSecretAuthMarkers`, `secretProviderIntegrations`. `test/e2e/openclaw-plugin.test.ts` asserts it; `clawhub package validate` does not find an unknown key.
- Three config keys and no more: `backend`, `services`, `autoGenerateAuthProfiles` (unused, kept so that old configs stay valid). Everything else belongs in `~/.aquaman/config.yaml`.
- `activation.onStartup: true` and `contracts.tools: ["aquaman_status"]` are required, or the proxy does not start and the tool is dropped.
- `package.json` carries `openclaw.compat` and `openclaw.build`, which ClawHub needs. The package ships `dist/` only.

## OpenClaw's behaviour

- `register()` also runs for `plugins inspect`, `doctor` and `install`. Register everything in every mode; have effects only when `api.registrationMode` is `full` or absent.
- Setup refuses versions before 2026.6.5 (`openclawTooOld()`); one it cannot read counts as current.
- A leftover `auth-profiles.json` blocks providers. Nothing here writes one; doctor points at `openclaw doctor --fix`.
- Consent to a plugin's capabilities is the person's: `--accept-capabilities` only with `--non-interactive`, or from the app after its preview showed `plugin_may`. The install name is `clawhub:@tech4242/aquaman-plugin`.
- `plugins.allow` governs OpenClaw's own plugins too. Setup appends to a list and never creates one.
- OpenClaw starts a plugin's resolver with its own Node and refuses one not owned by the gateway's user. `decideResolverCommand()` then has setup name the script itself. Secret integrations load from `~/.openclaw/extensions/`, not from a workspace.
- CI lanes: 2026.11.35 (`extended-stable`) and 2026.12.24 (`latest`). Both need Node 24.16.
