# Use your own vault as the OpenShell credential driver

OpenShell keeps provider credentials out of its sandboxes: the sandbox sees a placeholder and the supervisor injects the value on the way out. With aquaman as the gateway's credential driver, OpenShell takes each key from your vault by reference and keeps no copy of its own.

```bash
npm install -g aquaman-proxy @grpc/grpc-js @grpc/proto-loader
aquaman setup                                 # pick your vault
aquaman openshell setup                       # enable the driver, prints the gateway config
aquaman stop; aquaman daemon &                # start or restart the daemon
aquaman request aquaman://anthropic/api_key   # allow handing it to OpenShell, in a dialog
```

The two `@grpc` packages are found only by an aquaman that was installed with npm, not by the one from Homebrew.

Add the printed lines to your gateway config: `credential_drivers = ["aquaman"]` under `[openshell.gateway]`, and the `[openshell.credential_drivers.aquaman]` table. Then restart the gateway. Then create providers with a reference:

```bash
openshell provider create --name claude --type anthropic \
  --credential ANTHROPIC_API_KEY=aquaman://anthropic/api_key
```

`aquaman openshell doctor --gateway-config <file>` checks the packages, the socket and the gateway config, and counts your references.

## Good to know

- **One read per sandbox start**, not per request, so expect one log entry each time.
- **`aquaman broker revoke <ref>`** stops a reference resolving. Deleting a provider made with a reference leaves the key in your vault.
- **A key already in your vault:** `aquaman credentials link anthropic/api_key '<locator>'`, then `aquaman request` ([forms](agent-setup.md#an-item-that-is-already-in-the-vault)).
- **A plain value** (`--credential KEY=sk-...`) is stored in your vault, handed back without an approval, and deleted with the provider. Use a reference for a key you want to approve.
- **Since OpenShell 0.1.8** a credential goes only into `Authorization` unless the provider profile says otherwise. For `x-api-key`, set the placement there.
- **On macOS with Docker Desktop**, OpenShell needs a version whose VM kernel has Landlock, and host networking on.
- After a reboot new sandboxes cannot resolve credentials until the daemon runs again: [start it at login](autostart.md).

## If you are an agent

Hand the setup to the person: it asks questions, and the gateway config is theirs. Never ask for a key in the conversation. You may run `aquaman openshell doctor`; it changes nothing.
