# The Mac app

A window and a menu bar item over what `aquaman … --json` prints. It decides nothing itself.

- **App and engine are joined only by JSON.** `printJson()` puts the version of the form (`v`) on every answer, and the app says what to update when it meets another. A fact the app needs is a field of the CLI, never worked out from a path or a command.
- The forms are in `test/fixtures/app-contract`, written from real output (`test/helpers/app-contract.ts`) and read by both test suites. A command or option the app starts goes into `commands.json` there.
- **No field that could hold a key, and no code that opens a connection.** Feedback opens GitHub in the browser with the versions and nothing else.
- Nothing starts before the person moves a key or connects an agent. A vault that can prompt (`vault_asks`) is read only when they press for it, files only after they asked for a scan once, and `doctor --json` only on "Check connection".
- A change is `done` only with the expected status word and exit code 0.
- It uses the engine in `Contents/Resources/engine/bin/aquaman`, else the installed one, and shows a version that differs.
- **Without the command** the pages give way to `SetupPage`: Homebrew, then Apple's developer tools, then Install. Nothing is installed before the person presses it, and the app never asks for a password. The app does not ship Node or the engine's packages.
- **A terminal** is opened for one thing: `startInTerminal` runs the app's own command as `daemon`, for a vault that asks per window (1Password). Nothing from an answer goes into that file.
- The menu bar shows the state and at most three things that need the person, no list of keys.
- A Copy button is offered for one plain command only (`isCommandLine()`).
- Every control has a VoiceOver name; the tests press buttons by it. Motion asks `Motion.on` and the reduced motion setting. What leaves the window goes through `Outside`.
- `check.sh` is what CI runs: `swift format` with Apple's defaults, no warnings, and tests over 90% of the lines.

## Homebrew (`packaging/homebrew`)

The cask (app) depends on the formula (engine). The formula names the checksum of `aquaman-coder` and installs the rest with `npm ci` from the `npm-shrinkwrap.json` in that package. `scripts/lock-coder.mjs` writes that file at release from the versions in `package-lock.json`, after the proxy is published. `write-tap.sh` puts the version and the checksums into both. `test-local.sh` tries them without publishing anything.

- The install command names both: Homebrew trusts only what is named, and refuses a formula that a cask merely depends on.
- **One disk image** (`apps/macos/release.sh`) is what the website and the cask download. One that is published is never replaced, because the cask names its checksum.
- The certificate is used by two CI jobs only, in the `release` environment, and no npm package runs there. `signing.sh` refuses to run outside CI.
