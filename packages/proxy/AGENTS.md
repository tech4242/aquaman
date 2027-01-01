# aquaman-proxy

The engine: daemon, broker, vaults, policy, audit log and the `aquaman` command. OpenClaw code (`src/openclaw`) is described in `packages/plugin/AGENTS.md`, Hermes code (`src/hermes`) in `packages/hermes/AGENTS.md`.

| File (`src/`) | What it does |
|---|---|
| `daemon.ts` | Both listeners, forwarding, the broker endpoints |
| `caller.ts` | Who is calling, and what each caller may use |
| `broker-scope.ts`, `route-auth.ts` | What may be handed out; which keys can be routed |
| `request-target.ts`, `request-policy.ts`, `body-overrides.ts`, `aws-policy.ts` | Reading a request, and the rules on it |
| `service-registry.ts` | The builtin services and `services.yaml` |
| `sigv4.ts` | Signing for AWS |
| `credential-prompt.ts`, `polkit.ts`, `desktop-session.ts`, `dialog-limits.ts` | Asking the person |
| `core/credentials/` | Vaults, cache, links, approvals, project tokens |
| `core/audit/logger.ts`, `audit-anchor.ts`, `audit-record.ts` | The audit log |
| `core/redactor/` | See `packages/coder/AGENTS.md` |
| `move/` | Keys in files: `scan`, `move`, `/_keys` |
| `openshell/` | OpenShell's credential driver |
| `service-unit.ts`, `service-consent.ts` | The login item |
| `cli/` | The commands |

## A request, step by step

1. **Caller.** `callerOf()` decides once: `operator` (the socket), `loopback` (an agent host's token), `route`, `project`, `anonymous`. The endpoint table is default-deny, and a handler asks the caller, never the listener. A new endpoint goes into `ENDPOINTS`, `ALLOWED` and `endpointFor()`; `test/compliance/caller-endpoints.test.ts` then tries it as every kind. A token holder has at most 64 requests under way (`IN_FLIGHT_MAX`).
2. **Target.** `parseRequestTarget()` reads it once, for the service, for policy and for what is sent.
3. **Policy**, before any vault read.
4. **Approval**, then the vault.
5. **Audit entry** (`intent`), then the request with the inbound auth headers removed and the key added per `authMode` (`header`, `url-path`, `basic`, `oauth`, `sigv4`, `none`).
6. **Audit entry** (`outcome`), then the answer.

### Reading and forwarding

- **Never build the upstream address with `new URL(clientPath, upstream)`:** a path such as `//host` replaces the host and the key goes with it. Set `pathname` and `search` on the origin and check that it did not change.
- A target two parsers could read differently is refused (400): backslashes, dot segments in any encoding, double encoding, control characters, fragments.
- **A local token never goes upstream:** not in a path or query (`textCarries()`), a header, or a body (`bodyGuard()`, before the first byte of it is sent, which is why `sendUpstream()` does not `pipe()`). This check comes first, and its record holds only `/<service>`.
- Redirects are not followed. Headers of one connection (`OWN_CONNECTION`) are passed on in neither direction. An answer that breaks off closes the client's connection, and a client that leaves ends its request.
- An upstream silent for 30 seconds is a 504. A service can raise that (`minRequestTimeout`): 11 minutes for model providers and AWS, 3 for Telegram.
- The loopback listener refuses a `Host` that is not a loopback name, and never binds to another address. It is off by default and does not start without a token.
- Attacks: `request-target-integrity`, `hop-by-hop`, `caller-in-flight` (all in `test/compliance/`).

### Policy

- One denied reading denies the request. The readings are the path with `%2F` decoded or `;params` dropped, paths and methods named in override headers and `_method`, and header names with `_` read as `-` (`policyPathInterpretations()`, `policyPathOverrides()`, `policyMethods()`, `policyHeadersOf()`).
- A deny rule matches the folded form (`denyFold()`), an allow rule matches exactly. Keep the folding in `matchPolicy()`.
- **A body is read for a method only where the policy says `methodInBody: true`.** Then a body that cannot be read with certainty is refused, every multipart body included; say so wherever the setting is documented. The readers give the same answer however the body is cut and keep a bounded amount.
- A new way to spell a path or a method is a new row in `test/compliance/policy-evasion.test.ts`.
- Serving commands do not start on a `config.yaml` they cannot use, because the defaults would serve without its policy. The file is read once (`readServingConfig()`): do not check one reading and load another.

### Services

- A builtin cannot be overridden. `override()` is for tests.
- A service from `services.yaml` needs an approval that covers where the key goes (`serviceFingerprint()`). A change to that needs a new one.
- Some vaults join service and key into one item name, so a custom service could spell a builtin's item. Forwarding and `/broker/route` refuse that (`builtinItemRead()`); new code that reads the vault for a custom service has to as well.

## Handing out

`/broker/resolve` is the one endpoint that returns a value.

- **Scope:** `aquaman daemon` serves references declared in `projects.yaml` or `broker.allowedRefs`. A proxy hosted by OpenClaw has no scope, so its broker is off (404 `broker_disabled`): never add one there. A file that cannot be parsed declares nothing.
- **Declared is not enough:** a person approved the name (`RefApprovals`). Without it 404 `broker_ref_unapproved`, and the refusal raises no window. An approval lasts until `aquaman broker revoke` and is for the name that was shown.
- **LLM provider keys are never handed out over loopback**, declared or not. The rule holds for the vault item and not only the name: compare `itemIdentity()`.
- Refusals are 404: the Hermes source takes 401 and 403 for a broken token.
- The reserved service (`aquaman_internal`) is refused everywhere by `isReservedService()`. Every new entry point that takes a service name calls it.
- `/broker/available` answers yes or no, never a value, and `locked` when the vault is.
- `aquaman get` asks the daemon, never the vault. It refuses a terminal without `--show`.
- **One proxy per machine:** a daemon takes the place of the proxy an OpenClaw gateway started, which waits and serves again when the daemon ends.

### Routes (`--via-proxy`)

`/broker/route` gives a program a token and an address instead of a value.

- The route token is made per daemon start, kept in memory, and good only for forwarding to routed services. It opens no endpoint. It is not the loopback token, and the loopback token gains nothing from a route.
- A routed reference is not declared: `/broker/resolve` refuses it. `approveRoute()` never makes a value available.
- `isServiceRouted()`, `routableKeys()` and `routeRequiredKeys()` decide what can be routed.
- A route cannot set a loader variable (`isLoaderEnvName()`).
- Attacks: `test/compliance/app-route.test.ts`.

## Asking the person

- **The daemon asks, not the command.** macOS: `/usr/bin/osascript` with a fixed environment and the message as an argument, never as script text. Linux: polkit. A caller's text is reduced to one bounded line (`displayText()`) and stands below aquaman's own wording.
- **The text says what the yes allows** (`CONSEQUENCE`). It has to be true for the case it is shown in: `test/compliance/owasp-agentic/asi09-human-in-the-loop.test.ts`.
- One window at a time, six in ten minutes, and ten minutes of quiet after a no, across restarts. A `declined` answer carries no `fix`.
- It never replaces a stored value, and checks again after the window closes.
- **A typed yes is offered only where no window can be shown** and the person has no desktop session (`desktopSession()`), never on Linux. A terminal is not proof of a person.
- An approval record is read past the cache before it is changed (`getFresh`).
- `aquaman request`, `services approve`, `credentials link`, `vault add|use|place|move`, `move` and `service install` all go this way. Exit codes are in `docs/agent-setup.md`.

### Linux: polkit

Every approval is the account password. Root installs the policy file once (`aquaman polkit install`); without it nothing can be approved.

- Every action is `auth_self`, never `_keep`. Details are passed as they are or the approval is refused (`polkitDetail()`).
- The check runs first without interaction: if that already succeeds, a rule grants the action and the approval proves nothing, so it is refused.
- The tools run with a fixed environment (`POLKIT_ENV`), and only if root owns them. Never pass `--fallback` to `pkttyagent`.
- zenity is only the box a new value is typed into; the password follows.
- Rows: `scripts/e2e-polkit.sh`.

## Vaults

- Order: `CachingStore(LinkedStore(VaultsStore(main)))`. The cache is for daemons only, on by default where reading costs a prompt or a call (15 minutes), and forgets on write. A missing key is remembered for 5 seconds. An error is never cached.
- **A locked vault or a failed tool is never "not found".** Every `catch` that returns `null` rethrows `VaultLockedError` and `VaultToolError` first. Both are answered 503 with a fix: `exec` skips a 404 and would run without the key.
- **A tool never blocks the daemon.** `runTool()`, one process per vault, at most 64 waiting, 120 seconds. Tools are started by the absolute path found at the start, with a listed environment (`vaultCliEnv()`, `helperEnv()`). A test fails on a start without an `env`.
- `op` runs in the daemon's own session (`ownGroup: false`): 1Password keeps a Touch ID approval per terminal, and every run could prompt otherwise.
- `keeper` drives Keeper Commander over stdin, values as `$BASE64:`. `encrypted-file` and `systemd-creds` re-read when their file changes.
- `keytar` is CommonJS: use its `default` export.

**Several vaults** (`vaults.ts`): `credentials.backend` is the main one and holds aquaman's own records, also which key is in which vault. A key has one place, and no second vault is searched. A change is one step under `<configDir>/vaults.lock`. `vaults.json` is for display and decides nothing. Taking a vault off changes nothing in it. The record also holds the place a person agreed to (`at`: server or file); when the settings name another one, the vault is refused as `vault_changed` until `vault add` asks again. No item is written before the lock is held, and none is undone outside it. An added vault is opened with `open()`, which does not block. Whether reading can prompt is a question about every vault in use (`vaultLines()`), never about `credentials.backend` alone.

**Places inside a vault** (`VaultFolders`): a vault in 1Password, a folder, a collection, a secrets engine. The record names them by ID, never by name, and holds where new keys go (`within`, `projects`) and where each key is. aquaman's own records stay in the place the settings name. `moveTo()` stores, reads back, records, and deletes the old copy last. A store for a place shares the tool, session and queue of its vault and sees no item outside it. Names come from whoever made the place: they are shown on one line in quotes, with the ID outside the quotes when the name alone does not say which one it is (`unclearName()`). Once there is more than one place, `set` and `delete` are changes under the same lock as a move. A yes holds for the server or account the settings named then. In a place others can write to, only keys the record knows are aquaman's. Listing places can make a vault ask, so nothing does it by itself.

**Bitwarden's lock** (`vault-lock.ts`, `vault-session.ts`): the daemon starts and stays up locked. `aquaman unlock` lets `bw` ask for the password at the terminal and hands the session to the daemon over the socket; it is never printed, stored or put in arguments, and is taken only for the account the daemon started with. A new user of the store maps `isVaultLocked()` to the 503 as well. A cached value is served only while the session is confirmed (`confirmSession()`).

**Links** (`links.ts`, `linked-store.ts`): a reference can name an item the person already has. aquaman only reads it, never replaces a stored value with it, and honours it only with an approval in the vault for exactly that name and place. Before the yes no item is looked at. Links lead into the main vault only. A new locator spelling is a row in `test/unit/links-locator.test.ts`.

## Keys in files (`move/`)

- The scan only reads, needs no daemon, and shows the last four characters at most. Its judgement is a proposal: `planMove()` judges again.
- The daemon changes the file after the yes. Order: audit entry, vault, read back, token record, file by rename. A file that changed since the plan is refused.
- **A project token** stands for one variable in one file and opens forwarding to its own service only. A moved key is stored as `<key>_<project>`, never under the name agent hosts get.
- Keys that share an address variable move, and go back, together (`companions()`).
- `judge()` says `move` only when nothing it sees speaks against it. A shape several vendors share needs the name to fit.
- A project's folder is not trusted: read with `readPlain()` or `openOwn()`.
- An agent host's keys (`take`): the daemon stores them, and the host's own program changes its settings.
- `apiRoot` on a service adds a segment some clients leave out, for the listed first segments only.

## Agents (`cli/agents.ts`, `cli/connect.ts`)

- OpenClaw and Hermes each have a token of their own, so a person can cut one off (`agent-access.ts`). Off asks nobody and works at once; on needs a yes. It is asked again right before a key leaves (`endedMeanwhile()`).
- `x-aquaman-agent` on the socket only takes rights away.
- `agents connect` never replaces a key or an address the agent has of its own. `--preview` changes nothing. `PLUGIN_MAY` says what the plugin's manifest declares; a test compares them.
- What aquaman wrote into a settings file is shown; any other value there is described, never printed.
- Coding agents have no switch: they reach the socket as the user.

## AWS (`sigv4.ts`, guide: `docs/aws.md`)

A program signs with the route token as its key id. The proxy drops that signature and signs again.

- **The host is built from checked labels, never taken from the client.** `_host/<prefix>` is one label: more would take a bucket out of the path that policy reads. Regions of other AWS partitions are refused.
- Nothing of the client's signature is kept. The date is the proxy's, the hash is of the bytes that are sent.
- What cannot be signed whole is refused before a vault read: chunk-signed bodies, signed URLs, SigV4A, `+` in the query, `//`.
- Do not close the connection while a body is still arriving: the client would never see the answer.
- Policy sees the path AWS gets, the service (`awsService`), the action (`awsActions`), what an S3 copy reads and each key of a multi-object delete.
- `sigv4` is refused in `services.yaml`. Attacks: `test/compliance/app-route-sigv4*.test.ts`. The vectors in `test/fixtures/aws-sig-v4-test-suite` are AWS's: never edit one. A child daemon cannot be pointed away from AWS, so a test never sends it a request it would forward.

## Audit log

- **No entry, no key.** A hand-out is written first and refused if that fails (`audit_unavailable`). A forwarded request has an `intent` before and an `outcome` after; an intent alone means the outcome is unknown. These entries are flushed to disk.
- `audit-record.ts` builds the entry for every serving command. It holds the path policy saw, never the query or a value. Refusals of one token holder are counted after the first 30 in a minute, so they cannot push out what was done.
- `recordRequest()` is the only place that writes for a request, and the logger's promise is returned. A failure is printed as `AUDIT FAILURE:` and does not end the daemon.
- **One writer per file** (`<auditDir>/chains/<id>.jsonl`): no lock and no shared file. The first entry of a chain seals the older ones. A failed write ends the chain. Readers never write.
- Retention is a total size, oldest first. What a deleted chain held is counted in an entry before it goes.
- **The anchor** in the vault says how far each chain had come. It is written before chains are deleted, and pauses on a finding so that the finding is not overwritten. A locked vault is not a finding. Where the log begins (`from`) moves only when chains are pruned or a person accepts the log, never because a chain is gone.
- `aquaman audit accept` is a person's decision about the log as it was shown.
- Tests: `test/unit/audit/`, `audit-anchor-*`, `test/compliance/audit-*`, `test/compliance/nist/au-9-au-10-tampering.test.ts`. Read a log in a test with `test/helpers/audit-log.ts`.

## Login item (`aquaman service`)

- No secret goes into a unit, so `encrypted-file` and `1password` are refused.
- The unit is written from what the daemon's window named (`consent.unit`), not from the command that asked.
- Nothing is stopped or written before the yes.
- It starts `daemon --wait-for-config`, which waits on a bad config instead of being restarted for ever.
- Tests never run `launchctl` or `systemctl`.

## OpenShell (`openshell/`)

`aquaman daemon` serves OpenShell's credential driver on `openshell.sock` (0600). The protos in `proto/openshell` are copies.

- A submitted `aquaman://` reference becomes the handle and is checked again on every Resolve. Anything else is stored as a copy.
- What a handle means comes from its namespace, never from what the gateway sends back.
- The gRPC packages are optional and loaded when needed.

## The CLI

- `aquaman --help` is the list of commands; do not repeat it in text. `doctor` exits 1 when a check fails.
- `config.yaml` is written by `writeConfigText()` only, starting from `loadStoredConfig()`: `loadConfig()` holds values from the environment, which must not reach the disk.
- Running a setup again changes only what setup decides.
- `init --agent` starts no daemon for `1password` without a service account: such a daemon has no terminal, and every read would ask. A person runs `aquaman daemon`.
- `aquaman stop` signals a process only when the proxy on the socket reports that pid.
- A secret typed at a terminal is read by `readHiddenTtyLine()`. Do not attach readline meanwhile: it echoes.
- Colours come from `cli/look.ts` only, never in a pipe or JSON. The coder has a copy, and a test compares them.
- `printJson()` prints every `--json` answer (see `apps/macos/AGENTS.md`).
- A socket path over the system's limit stops with a reason and a fix (`SocketPathError`).
