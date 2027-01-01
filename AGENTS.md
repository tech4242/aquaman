# AGENTS.md

aquaman is a local credential broker for AI agents. API keys, channel tokens and the keys in `.env` files live in a vault (Keychain, 1Password, Bitwarden, HashiCorp Vault, Keeper, KeePassXC, encrypted file, systemd-creds). A separate daemon hands them out, so an agent on the proxy path holds a local token and never the key.

Read the file for the part you change as well:

| Part | Rules |
|---|---|
| `packages/proxy` (npm `aquaman-proxy`): daemon, broker, vaults, policy, audit log, CLI, OpenShell | [packages/proxy/AGENTS.md](packages/proxy/AGENTS.md) |
| `packages/coder` (npm `aquaman-coder`): Claude Code, Codex, Grok Build, Antigravity, Copilot CLI | [packages/coder/AGENTS.md](packages/coder/AGENTS.md) |
| `packages/plugin` (npm and ClawHub `aquaman-plugin`), and `packages/proxy/src/openclaw` | [packages/plugin/AGENTS.md](packages/plugin/AGENTS.md) |
| `packages/hermes` (PyPI `aquaman-hermes`, Hermes catalog), and `packages/proxy/src/hermes` | [packages/hermes/AGENTS.md](packages/hermes/AGENTS.md) |
| `apps/macos` (Swift) and `packaging/homebrew` | [apps/macos/AGENTS.md](apps/macos/AGENTS.md) |

The rest: `docs/` are the guides, `website/` builds aquaman.sh from them, `test/` holds the tests of the npm packages, `scripts/` the checks against real hosts, coverage and release helpers.

## How a key leaves the daemon

Every integration is one of three ways (picture: `docs/assets/how-it-fits.svg`):

1. **Forward and inject.** The request passes through the proxy, which adds the key. The only way with method and path policy. An app started with `--via-proxy` and a key moved out of a `.env` file use it too.
2. **Resolve.** `/broker/resolve` gives the value to one process.
3. **Hand to the host.** A sandbox host asks for the value and injects it itself (OpenShell, Docker Sandboxes with `aquaman get`).

| Listener | For | Access |
|---|---|---|
| Unix socket `~/.aquaman/proxy.sock` | the person's commands, coding agents | file mode 0600 |
| `127.0.0.1:<port>`, off until a setup turns it on | OpenClaw, Hermes, routed apps | a local token, compared in constant time |

A local token opens the local proxy and nothing else. It is removed before the real key is added.

**The boundary:** aquaman protects credentials from the agent and from apps routed through it. Software running as the same user is outside it. Public text says so in general words, at most once per page.

## Rules for the whole repository

- **Imports:** `plugin` and `coder` may import `proxy`; never each other, and `proxy` imports neither. Hermes and the Mac app import nothing: Hermes speaks HTTP to the loopback listener, the app reads `aquaman … --json`. Details in `docs/PACKAGES.md`.
- **Isolation lives in the proxy.** An adapter wires a host to it and decides nothing about who gets a key.
- **A file is not proof of a person.** Whatever makes a key reachable (a reference, a route, a link, a custom service, a moved key, a vault, an agent switched back on) needs a yes in the daemon's own window. No flag, environment variable or test hook may answer it.
- **Refuse before you look.** Scope and approval are checked before the vault, so a refusal says nothing about what is stored. Errors carry a `code` and a `fix`.
- **No value in output, logs, arguments or errors.** A value travels on stdin, in a request body on the socket, or in the environment of the one command it is for.
- **Nothing is sent but the person's own requests.** No telemetry, no update check. A file with new network code goes on the list in `test/compliance/local-only.test.ts` or does not go in.
- **Follow the host's own way** and let its own program write its settings. What a person wrote is never replaced silently.
- **Unix only:** macOS, Linux, WSL2.

## Working here

```bash
npm ci --legacy-peer-deps && npm run build
npm run lint && npm run typecheck && npm test
npm run test:unit | test:e2e | test:coverage
npx vitest run test/compliance/
apps/macos/check.sh                           # the Mac app
cd packages/hermes && uv run --with pytest python -m pytest tests/ -q
```

`scripts/e2e-agents.mjs` (five coding agents), `e2e-openclaw-setup.sh`, `e2e-hermes-setup.sh`, `e2e-openshell.sh` and `e2e-polkit.sh` run real programs in throwaway homes. Run the one for the adapter you changed.

### Before a large change is pushed

Have it read by reviewers who did not write it, each with the diff and one question, without your own opinion of it: **security** (what can a program or a token holder now reach, and what is the person not told), **reuse** (what exists already in this repository), **simplicity** (what can go, what is hard to follow), and **correctness** (which input or failure half way breaks it). Check what they find, fix it, and add a test for each real fault. A small change needs none of this.

### Tests

- **They stay off the machine.** Use the `encrypted-file` backend with a `HOME` and `AQUAMAN_CONFIG_DIR` of the test's own. `AQUAMAN_CONFIG_DIR` alone does not isolate the macOS Keychain.
- **They never show a window.** A child daemon shows real dialogs: do not send it `/broker/request`, `credentials link`, a changing `/_keys` action or `/_service/consent`. Test those in-process with a scripted prompter, and approve with `test/helpers/approve-ref.ts`.
- **`test/compliance/` attacks a control**, one table row per attack, named for the standard it exercises (`docs/compliance/`). An attack that is not stopped is an `it.fails` row whose title begins with `open:` and says what should happen. Never weaken an assertion to make a row pass.
- **A made-up token in a real shape** is written in two joined parts (`'AIza' + 'SyA-…'`), because GitHub's scanner reads the shape. Do not exclude `test/` from scanning.
- Coverage floors are in `scripts/coverage-floors.json`.
- The global setup (`test/helpers/ensure-build.ts`) builds missing `dist` folders, because e2e tests start the CLIs as programs.

### Dependencies

- `kdbxweb`, `argon2`, the gRPC packages (proxy) and `openclaw` (plugin) are optional **peers**, imported lazily. npm would install `optionalDependencies`.
- `undici` and `smol-toml` are pinned exactly.
- Majors are held to the oldest Node each package supports: `commander` 13, `undici` 7, `@types/node` 20. `vite` is listed because `--legacy-peer-deps` does not install Vitest's peer. In the website `@fontsource/instrument-sans` and `press-start-2p` stay on 5, the last with `.woff`, which `lib/lettering.ts` reads.
- The lockfile is made with `--legacy-peer-deps` (root `.npmrc`). `test/unit/packaging-posture.test.ts` guards all of this.
- OpenClaw is not in the lockfile. CI installs it per lane and the tests call `$OPENCLAW_BIN`; never `npx openclaw`, which downloads the latest.

### Text

- **Pages are short:** what to run, what changes, what to know. A fact is explained on one page and linked from the others. The root README is a quick guide, and the READMEs of the packages and the app have one form.
- Text, comments and commits say what the software does, not how or on what it was tested, and not what an earlier version did. A comment gives the rule and its reason.
- Open findings and limits do not go into public files. Report a vulnerability as `SECURITY.md` says.
- aquaman is a "credential broker"; "proxy" is the proxy itself. Public text says "no aquaman server". About the audit log it says what `aquaman audit verify` detects, never "tamper-evident". Other products are named on the comparison page only.
- Hosts with a plugin are described plugin first.
- `docs/assets/aquaman.gif` and `how-it-fits.svg` are drawn by `website/scripts/draw-readme.mjs`, never by hand. A new page needs an entry in `NAV` and `META` in `website/src/lib/site.ts`.
- The guide for agents is `docs/agent-setup.md`, not `agents.md`: on a case-insensitive disk that name is read as a nested `AGENTS.md`.
