# Aquaman for the Mac

A menu bar app over the `aquaman` command: find keys in plain text, move them into the vault, look after them. It runs the command with `--json` and shows the answer. It never opens a file with a key in it and never receives a key; every question about a key is asked by the aquaman daemon in a window of its own.

```bash
npm run build && apps/macos/build.sh          # build/Aquaman.app, using this checkout's command
(cd apps/macos && swift test)
```

macOS 14 or later. `build.sh --release` builds for Apple silicon and Intel and uses the installed command. Without a Developer ID (`SIGN_IDENTITY`) the app is signed ad hoc, and macOS refuses it on any Mac it was downloaded to.
