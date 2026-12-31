# Package boundaries

For people working on the code. How the parts work together for a user is in [How aquaman fits together](how-it-fits.md).

| Folder | Published as | Role in one word |
|---|---|---|
| `packages/proxy` | `aquaman-proxy`, npm | the daemon |
| `packages/coder` | `aquaman-coder`, npm | coding agents |
| `packages/plugin` | `aquaman-plugin`, npm and ClawHub | OpenClaw |
| `packages/hermes` | `aquaman-hermes`, Hermes catalog and PyPI | Hermes |
| `apps/macos` | the Mac app, Homebrew cask | the window |

## Who may import whom

| Direction | |
|---|---|
| `plugin` → `proxy`, `coder` → `proxy` | ✓ |
| `plugin` ↔ `coder` | ✗ |
| `proxy` → `plugin` or `coder` | ✗ |
| `hermes` ↔ anything | ✗ Only the wire contract of the loopback listener |
| the Mac app ↔ anything | ✗ Only `aquaman … --json`, held to its form by `test/fixtures/app-contract` |

If you need a forbidden import, the code belongs in another package, or a shared type belongs in `proxy/src/core/`.

## What each owns

**`proxy`** is the only part that opens the vault, shows a dialog, checks what may be handed out and writes the log. It has the CLI, the vaults (`src/core/credentials/`), the audit log (`src/core/audit/`), the request policies, the services and the OpenShell driver (`src/openshell/`). Code for one agent host belongs in that host's adapter, with these exceptions:

- `src/openclaw/`: setup, wiring and migration for OpenClaw.
- `src/hermes/`: setup for Hermes, which its Python package cannot do.
- `src/move/`, `src/migration/` and `src/cli/`: moving an agent's keys, connecting it, and showing what aquaman wrote.
- `aquaman coder ...` starts the `aquaman-coder` program; it is not an import.

**`coder`** has one folder per agent in `src/adapters/` with its hook and its settings. What happens to a command is decided once, in `src/decision.ts`. The redactor is the proxy's.

**`plugin`** has the manifest, the fetch interceptor, the SecretRef resolver and the start of the proxy. **Its scope is frozen:** OpenClaw compatibility, scanner findings, manifest changes and bug fixes only.

**`hermes`** has the status command and the source for project secrets. No isolation logic: that is the proxy's.

**The Mac app** shows what the CLI prints and nothing else.

## A new integration

Take the first hand-off the host allows: forward, then resolve, then hand to the host. Method and path rules exist only for the first, because only there does the request pass through the daemon.

## A new package

The default is no: put it in a folder of an existing one. Add a package only if a registry needs a published unit of its own, a scanner finding can only be solved that way, or a folder is over about 5,000 lines **and** needs its own release rhythm. If its role cannot be said in one word, it is not a package.
