# Aquaman for the Mac

A window and a menu over the `aquaman` command. It runs the command with `--json` and shows the answer. It never opens a file with a key in it and never receives a key; every question about a key is asked by the aquaman daemon in a window of its own. It has no code that opens a network connection (`test/compliance/local-only.test.ts`).

- **The window:** Overview (what needs you, your agents, what works), Keys, Activity (every request and where it went), one page per agent on this Mac, Settings.
- **The menu bar:** the state, up to three things that need you, and "Open Aquaman". The icon carries a mark while something urgent waits. No list of keys.

It looks for keys only after you asked it to once. The command it runs is the one inside the app (`Contents/Resources/engine/bin/aquaman`), if there is one, or the installed one; it says so when the two versions differ.

```bash
npm run build && apps/macos/build.sh          # build/Aquaman.app, using this checkout's command
apps/macos/check.sh                           # format, compiler warnings, tests and their coverage
```

The tests press the window's real buttons through what macOS tells VoiceOver (`Tests/AquamanKitTests/Screen.swift`), with written answers in place of the command. That the real command prints those forms and takes what the app asks for is held by `test/fixtures/app-contract` on both sides. Everything that reaches outside the app's window goes through `Outside` (`Pieces.swift`), so a test never touches the clipboard, Finder or the login items. How the pages look is not tested: `Snapshots` draws them, for a person to look at.

macOS 14 or later. `build.sh --release` builds for Apple silicon and Intel and uses the installed command. Without a Developer ID (`SIGN_IDENTITY`) the app is signed ad hoc, and macOS refuses it on any Mac it was downloaded to.
