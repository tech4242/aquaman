# Changelog

What changed in each release of aquaman, newest first. The same notes are on [GitHub Releases](https://github.com/tech4242/aquaman/releases). All four packages (`aquaman-proxy`, `aquaman-coder`, `aquaman-plugin` on npm and `aquaman-hermes` on PyPI) share one version number.

To update:

```bash
npm install -g aquaman-proxy aquaman-coder
openclaw plugins install clawhub:@tech4242/aquaman-plugin   # OpenClaw users
pip install -U aquaman-hermes                               # Hermes users
```

## 2.0.0

aquaman now deals with the keys you already have. It finds the ones that lie in plain text and moves them into your vault, and your projects keep working.

- **`aquaman scan` finds keys in plain text:** in the `.env` files of your projects, shell start-up files and the settings of coding agents, Hermes and OpenClaw, and with `--chats` in what you typed to Claude Code and Codex. It reads only, needs no daemon and prints no key.
- **`aquaman move .env` moves them into your vault.** The file gets a local token and aquaman's address in their place, so the app needs no change. You approve it in a window that names every key and project. `--preview` shows the lines before and after, and changes nothing.
- **`aquaman move hermes` and `aquaman move openclaw`** do the same for an agent's keys, through the agent's own program.
- **`aquaman keys`** lists what was moved and when it was used, and replaces, restores or ends one.
- **A Mac app.** One window over all of this: what needs you, your keys with the lines before and after, every request, and a page per agent. The menu bar shows the state and what needs you.
- **Each agent has a local token of its own, and can be cut off.** `aquaman agents off openclaw` (or `hermes`) takes effect at once, also for requests under way; turning it on again asks you. The log now says which of the two sent a request. Run `aquaman openclaw setup` and `aquaman hermes setup` once to give each its own.
- **[What leaves your machine](move-keys.md#what-leaves-your-machine)** is written down, with a way to check it, and a test keeps it that way.
- **Grok Build (formerly Cursor), Antigravity and GitHub Copilot CLI** are supported like Claude Code and Codex: `aquaman init --agent grok-build`, `antigravity` or `copilot`. Guides: [Grok Build](grok-build.md), [Antigravity](antigravity.md), [Copilot CLI](copilot.md).
- **Coding agents need less from you.** After `aquaman agents connect`, open a project in the agent and say "Set this project up with aquaman". The app shows for each key whether it is ready, waits for you or is missing, and `aquaman coder doctor --agent <name>` checks one agent.
- **More of what agents run is covered.** Claude Code's Monitor commands get their keys; Codex reads the output of a shell command with secrets taken out; your deny rules also hold for a command an agent wrapped in `aquaman-coder exec` itself, and in Codex for commands with a quote in them.
- **In a sandbox that keeps a command from aquaman** the command now runs without its keys and says so, instead of not running.
- **`aquaman scan` also reads the settings agents keep inside a project** (`.mcp.json` and the like) and settings kept elsewhere with `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME`.
- **`aquaman coder status --json` has `agents` in place of `hooks`**, and `AQUAMAN_DISABLE_OUTPUT_REWRITE` is gone.
- **What aquaman wrote into an agent's settings is shown**, file by file, by `aquaman agents` and in the app, and `aquaman agents disconnect <name>` takes a coding agent's hook out again.
- **A settings file that is a link stays one.** Until now `aquaman coder setup` replaced a linked `settings.json` (dotfiles kept elsewhere) with a file of its own.
- **`aquaman agents connect <name>`** connects OpenClaw, Hermes or a coding agent: `--preview` says what will change, and each agent's own program makes the change. The app has a Connect button for it.
- **`aquaman vault`** shows which vaults are used and what they hold, by name, with when each key was used.
- **Several vaults at once.** `aquaman vault add bitwarden` uses another vault as well, `aquaman vault use bitwarden` stores new keys there. You approve both in a window, and stored keys stay where they are. [Guide](move-keys.md#more-than-one-vault).
- **The OpenClaw plugin is installed by its full name**, `clawhub:@tech4242/aquaman-plugin`. ClawHub does not find it by the short one, which made `aquaman openclaw setup` end without the plugin.
- **Colours at the terminal that mean something:** aqua for what works and for commands to copy, pink for what is broken, orange for what needs a look. There are none in a pipe, with `--json` or with `NO_COLOR`.
- **`aquaman start`** starts aquaman in the background with everything the above needs.
- **The Claude Code hook no longer approves commands.** Until now it answered the permission prompt for every command it wrapped. Claude Code now asks about them as your own rules say; [how to allow one](claude-code.md#what-happens-under-the-hood). Codex is unchanged.
- **One proxy per machine.** An OpenClaw gateway joins the daemon when one is running, and a daemon that starts takes over from a gateway's proxy. The two no longer take the socket from each other.
- **OpenClaw with 1Password (service account or Connect), Keeper, or a Linux keyring:** the proxy that the plugin starts did not get the variables those vaults need, so it could not read a key. It gets them now, and an HTTP proxy's and a company certificate's settings too. Other variables of the gateway are still not passed on.
- **OpenClaw 2026.6.5 is the oldest version aquaman works with,** as the plugin's manifest already says. `aquaman openclaw setup` and `doctor` now say so instead of writing the settings of older versions. The plugin writes no file and sets no environment variable any more.
- **`aquaman openclaw configure` is gone, and `aquaman openclaw start` sets no variables for OpenClaw.** They pointed clients at `http://aquaman.local/`, which current OpenClaw does not use for models, and which would have broken Discord there. `aquaman openclaw setup` does the routing. `doctor` tells you when such a line is still in your shell.
- **A `Trailer` header no longer stops the daemon.** A request from a program that holds a local token, or an answer from a service, could end the process with it. Such headers are not passed on now, and neither is a status that is none.
- **An app that leaves ends its request at the service too.** Until now a model went on answering after the app had gone.
- `aquaman openclaw doctor` fails when no provider is routed through the proxy. Until now it suggested setup and passed.
- **Hermes that does not know its own version** (`vunknown`, which Hermes 1.1 prints when git is missing) is asked what it can do. Until now `aquaman hermes setup` refused it as too old.
- **An answer that breaks off at the upstream breaks off for the client too.** Until now the client waited for the rest until it gave up. Headers about the connection itself (`Connection`, `Upgrade`) are no longer passed on in either direction.
- `config.yaml` is replaced in one step, so a running proxy never reads half of it.
- Google's Gemini API is a builtin service (`gemini`), 28 in all.
- `aquaman start` and `init --agent --loopback` with 1Password's desktop app write the local address into the config before they ask you to start the daemon in a terminal, so that the daemon you start has it.

Guide: [Move the keys out of your .env files](move-keys.md).

## 1.1.3

For 1Password through its desktop app: Touch ID asked again on almost every read. Update, then start the daemon in a terminal of your own.

- **The daemon asked 1Password for approval on every read since 1.1.0.** 1Password keeps a Touch ID approval for the terminal the `op` CLI runs in. Since 1.1.0 the daemon started each `op` apart from its own terminal, so none of them kept the approval, and linking one key could mean a dozen prompts. `op` now runs in the daemon's terminal: you approve once, and the reads after it go through for as long as 1Password keeps the approval (10 minutes after the last one). A stuck `op` is still stopped after two minutes, with what it started.
- **Fewer reads per change.** The daemon asks 1Password about its vault once, not before every write, and changes an item it has already seen without reading it first. Linking a key now takes seven runs of `op` where it took eleven (ten for the first key, while aquaman's own records do not exist yet).
- **A dismissed prompt is said as such.** When 1Password's prompt is dismissed or not answered, a request fails with the code `vault_prompt_dismissed` and a fix that says to approve the prompt and ask once more, instead of "Could not store … Run: aquaman doctor". The instructions aquaman installs for coding agents tell them to stop there and not to run `op` themselves.
- **A daemon with no terminal is not started on 1Password.** `aquaman init --agent` used to start the daemon in the background, where 1Password asks on every read. Without a service account (`OP_SERVICE_ACCOUNT_TOKEN`) it now stops and tells you to run `aquaman daemon` in a terminal of your own. `aquaman service install` refuses this backend for the same reason, and `init` no longer suggests it.

## 1.1.2

Two fixes for gateways that run for a long time (OpenClaw, Hermes). Nothing to do when you update; OpenClaw users update the plugin too.

- **A model request that takes long to answer is no longer cut off after 30 seconds.** The proxy answers `504` when an upstream sends nothing for 30 seconds. A streamed model call sends bytes all the time, but one that is not streamed sends nothing until the whole answer is ready, and a long one was cut. The model providers (Anthropic, OpenAI, xAI, Cloudflare AI Gateway, Mistral, Hugging Face) and AWS now get 11 minutes, which is above the ten minutes Anthropic's and OpenAI's own clients wait by default. Other services keep 30 seconds.
- **The 30 seconds can be set:** `credentials.upstreamIdleTimeoutSeconds` in `~/.aquaman/config.yaml`, a whole number of seconds. A service with a longer time of its own (the ones above, and Telegram) keeps it.
- **OpenClaw: the plugin starts its proxy again when the proxy goes away.** Until now the plugin logged the exit and left it there, so every model request failed until the gateway was restarted. It now starts the proxy again after one second, waits longer after each failed start (up to a minute), and after ten failed starts in a row stops and says to run `openclaw aquaman doctor`.

## 1.1.1

One fix, for OpenClaw users whose Node was installed by a distribution package or the official installer, and a dependency update.

- **OpenClaw 2026.8.1 and later did not start aquaman's secrets resolver when the `node` binary is not owned by the user that runs the gateway.** OpenClaw starts a plugin's resolver with its own Node and accepts a provider command only from the gateway's own user, so with a Node that belongs to root the gateway answered model requests with "secret provider failed" and sent nothing. No key left the machine, and nothing was routed. `aquaman openclaw setup` now writes the provider with the resolver script itself as the command in that case (the file is in your OpenClaw extensions directory and is yours). Installs where Node is yours (Homebrew, nvm) are written as before.
- `aquaman openclaw doctor` has a "Secrets resolver" check. It fails, with the fix, when OpenClaw would not start the provider that is in `openclaw.json`; until now doctor reported the wiring as active in that state.
- `aquaman-plugin` pins undici 7.30.5 (was 7.30.3).

If you are affected, update and run `aquaman openclaw setup` once. Run with OpenClaw 2026.12.10 and a root-owned Node; the refusal itself was also seen on 2026.10.35.

## 1.1.0

The daemon keeps answering while a vault's command-line tool runs, a token holder has a bounded number of requests under way, and the audit log writes down what goes with the old entries it deletes. Nothing to do when you update.

### Vault tools no longer hold the daemon up (1Password, Bitwarden, Keeper)

- **Other requests are answered while `op`, `bw` or Keeper Commander runs.** Until now the daemon stood still for as long as the tool took, which with a fingerprint prompt or a slow sign-in could be many seconds: a request for a key that was already cached, a health check and `aquaman status` all waited behind it.
- **Requests for the same key share one run of the tool.** Ten commands that start together and need the same key cause one prompt, not ten.
- **One tool process per vault at a time, and a bounded line behind it.** At most 64 reads wait; the next is answered `503` with code `vault_busy` and what to do.
- **A tool that does not finish is stopped.** After two minutes (`AQUAMAN_VAULT_TOOL_TIMEOUT_MS`) the tool and whatever it started are ended and the request is answered `503` with code `vault_tool_timeout`. A tool that hung used to hang the daemon with it.
- **Bitwarden: reads of cached keys that arrive together ask `bw` about its session once,** not once each.
- **1Password: a run of `op` that did not answer is no longer taken to mean the vault is missing,** so no second vault of the same name is created on it.
- A failure of this kind is never remembered as "no such key". `aquaman-coder exec` stops with the reason, as it does for a locked vault, instead of running the command without its key.

### Callers and the audit log

- **A token holder has at most 64 requests under way at once.** The next one is answered `429` with code `caller_busy`, and the refusal is in the audit log. Each token has its own count, so an app at its limit does not hold up your agent host, and commands on the Unix socket are not counted. Change it with `loopback.maxRequestsInFlight` in `~/.aquaman/config.yaml`.
- **What goes with deleted audit entries is written down first.** The log is kept within a total size by deleting its oldest files. Before one goes, the daemon now adds an entry that says, per caller and service, how many requests there were, how many ended well, and when the first and the last were. These counts are carried on each time, so they cover everything that was ever deleted. `aquaman audit tail` prints them:

  ```
  aquaman_internal rotate OK (1 chain(s) deleted to keep the log within its size)
      pruned: loopback anthropic, 412 requests, 409 ok, 2026-12-01 08:14:02Z to 2026-12-09 17:40:11Z
  ```

  If that entry cannot be written, nothing is deleted.

### Fixes

- **Redaction: two injected values that overlap in a command's output are replaced together,** with nothing of the second left behind, and a value that contains `[` or `]` is no longer matched across a `[REDACTED]` marker that another value's replacement put there.
- **`aquaman-coder exec -- <command> | head -1` ends quietly.** When the reader goes away the wrapper stops reading and the command ends on its closed pipe, as it would without the wrapper. It used to print a stack trace.

### Hosts this release was run with

Claude Code 2.1.346 (the real CLI with a real model), Codex 0.177.3 (the real CLI with a stand-in for the model's API), Hermes 1.0.2, and OpenClaw 2026.10.35 and 2026.12.10 in CI.

## 1.0.0

The daemon now decides once per request who is calling and what that caller may reach, records who asked in the audit entries it writes, hands a credential's value out only for a reference a person approved, and sends credentials for a service you defined yourself only after you approved where they go. These are the last planned changes to what people build on (the CLI and its exit codes, the JSON of `aquaman init --agent`, `config.yaml`, `projects.yaml`, `aquaman://` references, the audit log's format), which is why this release is 1.0.

### Read this before you update

- **On Linux, an approval is your account password, and that needs one root step first.** Until 1.0 the daemon asked in a `zenity` window on whatever display it was started with, or the command took the word `yes` at a terminal. Now the daemon asks polkit, and polkit asks for your password: in your desktop's own prompt, or in the terminal you ran the command in. polkit only lets aquaman show you what you are approving if a file owned by root says so, so run this once per user on each machine:

  ```bash
  sudo aquaman polkit install
  ```

  If `sudo` does not find `aquaman`, run `aquaman polkit install` as yourself: it changes nothing and prints the full command. Without the step nothing new can be approved on Linux: `aquaman request`, `aquaman credentials link`, `aquaman services approve`, `aquaman service install` without a terminal and `aquaman audit accept` approve nothing and name that command as the fix, and `aquaman doctor` and `aquaman init --agent` say so (`approvals: not_ready` in the JSON of `init --agent`). What you approved before stays approved. A machine without polkit cannot approve at all. `zenity` is still used for one thing, the box a new value is typed into, and the password prompt follows it. `aquaman polkit status` says whether the machine is ready and `aquaman polkit uninstall` removes your user again. Details: [Approvals on Linux](agent-setup.md#approvals-on-linux). macOS is unchanged.
- **Every reference you already declared needs your approval once.** A reference in `projects.yaml` or `broker.allowedRefs` used to be enough for `aquaman get`, `aquaman-coder exec`, the Hermes secret source and the OpenShell driver to be given the value. A line in a file is not proof that a person agreed, so the daemon now also needs an approval, which it keeps in your vault. After the update each declared reference is refused with the code `broker_ref_unapproved` until you run, once:

  ```bash
  aquaman request aquaman://github/token
  ```

  The daemon shows its dialog (on Linux: asks for your password, see above). On a Mac where you have no desktop session, the command asks for a typed `yes` in your terminal instead. `aquaman doctor` lists the references that are waiting (on 1Password, Bitwarden and Keeper it points you at `aquaman broker list --approvals` instead, because reading the vault can prompt). Requests the proxy forwards with the key added are not affected.
- **Every service in your `services.yaml` needs your approval once.** A definition in that file decides where a stored credential is sent, so it now needs your approval. After the update the proxy answers `service_unapproved` for such a service, and reads nothing from the vault for it, until you run, once per service:

  ```bash
  aquaman services approve <name>
  ```

  The daemon shows the service's name and the address its credentials would be sent to. `aquaman doctor` and `aquaman services list --custom --approvals` name the ones that are waiting. The 27 built-in services are not affected.
- **Every route you already made (`--via-proxy`) needs your approval once.** A route is a line in `projects.yaml`, and it gives a program the use of a stored key through the proxy, so it now needs your approval. After the update `aquaman-coder exec` leaves the routed variable unset and names the step, and a request with the route token for that service is refused with `route_unapproved`, until you run, once per routed reference:

  ```bash
  aquaman request aquaman://stripe/secret_key
  ```

  The dialog says the app gets a local token and the proxy adds the key. This approval does not make the value available to `aquaman get` or to a command.
- **`aquaman broker allow` no longer makes a value available by itself.** It declares the reference and prints the `aquaman request` step. `aquaman request <ref>` declares and approves in one step, and is the command the docs now give. `aquaman broker revoke` removes the approval together with the declaration.
- **If you installed the login item, run `aquaman service install` again.** See "Login item" below.
- **A `config.yaml` the daemon cannot use now stops it from starting.** See "Configuration" below. Run `aquaman doctor` before you restart the daemon.

### Approval for values that are handed out

- There are two approvals. One lets a reference's value be handed out, and covers routing a program to it. The narrower one, for a reference a project routes with `--via-proxy`, lets the proxy add the key to that program's requests and hands nothing out. `aquaman request <ref>` asks for the one that fits: a reference that is only routed is asked about as a route. `aquaman broker list --approvals` shows both.
- The route token is one for all routed services, so the proxy checks the approval for the service of each request: a route line added for another service opens nothing.
- An approval is for the name you saw in the dialog and lasts until `aquaman broker revoke`. A second name for the same 1Password or systemd-creds item is asked about on its own.
- A helper command (`aquaman get` behind `apiKeyHelper`, `key_cmd`, `sbx secret set --command` and the like) is never made to wait for a dialog and cannot raise one: an unapproved reference is refused at once, with the command a person runs.
- In Claude Code, while none of a project's references can be used and some wait for approval, the hook wraps nothing, answers no permission decision, and tells the agent which command to ask you to run.
- The typed `yes` at a terminal, here and for `aquaman credentials link`, `aquaman services approve` and `aquaman audit accept`, is offered only on a Mac where you have no desktop session. Where you are logged in at the screen, the command tells you to start the daemon inside your session, and `aquaman audit accept` shows the dialog itself. A session of yours that is switched away from the screen counts. On Linux there is no typed `yes` at all. The typed `yes` is tested only on machines without a desktop session.
- `aquaman broker revoke` tells you, and exits 4, when the running daemon did not forget the value it holds in memory or the approval record could not be updated. Restarting the daemon always makes it forget.
- What approvals are for: aquaman protects credentials from the agent and from apps routed through it. Software running as the same user on the machine is outside what it protects against.

### Approval for services you define

- `aquaman services approve <name>` asks the running daemon, which shows a dialog with the name and the address from `services.yaml` (for an `oauth` service also the address its client secret goes to). Exit 0 approved, 2 denied, 3 nobody answered, 4 no daemon.
- The approval is kept in your vault and is for the definition as you saw it. If the address, the keys or the way they are sent change, the service is refused until you approve it again. A changed description does not need one.
- `aquaman services revoke <name>` takes it back. `aquaman-coder exec` leaves the variable of an unapproved routed service unset, says which command a person runs, and still runs the command.

### Who is calling

- A request is from one of four callers: `operator` (the daemon's Unix socket, which only your user can open), `loopback` (an agent host that presented the local token), `route` (an app that was given a route token), or nobody. One table says which caller may reach which endpoint, and an endpoint added without an entry in it is closed to everyone.
- A request whose URL carries one of the proxy's own tokens is refused for every kind of service, not only AWS, and is not sent. The URL goes to the upstream as the client wrote it, so the token would have gone with it. The token is recognised as it is, percent-encoded several times over, and inside base64. A request body that carries one is refused as well (`local_token_in_body`): a body the proxy reads whole before anything is sent, a body it passes on in pieces before the first byte of the token leaves. Headers are searched the same way and one that carries a token is not forwarded.
- **Output redaction also finds an injected value the way ordinary tools print it:** inside base64 (the `Authorization: Basic` line of `curl -v`), as hexadecimal, percent-encoded, and with colour and reset codes between its characters (`grep --color=always`, `tput sgr0`). The whole base64 run that holds the value is replaced. Hexadecimal with spaces or line breaks between the bytes (`xxd -p`, `od -An -tx1`) and percent-encoding by any encoder are found as well.
- **A deny rule holds for spellings an upstream reads as the same path:** a segment that ends in dots or spaces (`/v1/admin./users`, `/v1/admin%20/users`) and Unicode compatibility forms (a full-width `ａdmin`) now match a rule written for `/v1/admin`, as other letter case already did. Allow rules still match exactly.
- **A method named in a request body can be checked by policy.** Some web frameworks (Rails and other Rack apps, Symfony, Laravel, Phoenix) carry out the method a `_method` field in the body names. The proxy cannot know which upstreams do, so you say it per service: `methodInBody: true` in that service's policy. The proxy then reads form and JSON bodies and checks the named method like one named in a header. A body it cannot read with certainty is refused: a compressed body, and every multipart body, so a service with this setting takes no multipart uploads through the proxy. A body of up to 8 MiB is read before anything is sent. A longer one is read while it is sent and its last byte is kept back until all of it was read, so a refused request is cut off and the upstream never receives it whole. Without the setting no body is read. For every service with rules, the query names PHP reads as `_method` (`.method`, a leading space) count as that parameter, and an override header spelled with underscores (`X_HTTP_Method_Override`, `X_Original_URL`), which some app servers cannot tell from the real one, is checked like the real one. The audit entries name the method that was found.
- **Output redaction gives the same result however the output arrives.** What `aquaman-coder exec` writes is now exactly what redacting the whole output in one piece gives, for every way the output can be cut into chunks. Four things that made the two differ are gone: a run of token characters longer than 1 MiB is replaced whole by `[REDACTED:long-token]`; a private key block longer than 64 KiB gets its marker when it passes that size and the rest is dropped; BEGIN lines followed by key lines with no END line no longer slow the stream down; and white space between the parts of an `Authorization: Bearer` header or an AWS secret assignment counts up to 64 characters in both.
- **What counts as a private key block changed in one way.** A BEGIN line, key material and an END line are redacted as before, also indented, with CRLF, with line breaks written as `\n`, with PEM or PGP header lines. A block with a line of other text inside it (a comment a tool added between the lines) is no longer taken as one block: the first line that is not key material ends it, so a reply that only mentions a BEGIN line is never held back waiting for an END line. On one line, a BEGIN and an END marker within 4096 characters are one block whatever is between them.
- An injected value of any length is redacted. A value of several thousand characters (a kubeconfig, a certificate bundle) used to stop `exec` with an error when the pattern for it was built.

### Audit log

- **Each entry names who asked** (`caller`), and for a forwarded request the method, the path without its query, and the status the upstream answered with.
- **A forwarded request is recorded twice:** once before it is sent, and once with the outcome. If the first entry cannot be written the request is not sent. A request that was sent and has no outcome after 15 minutes is marked by `aquaman audit tail`.
- **Entries that something is done on the strength of are flushed to the disk before the key is used or handed out:** the entry before a forwarded request, a read through `aquaman get` or `exec`, and an OpenShell resolve.
- Refused requests on the loopback port (no valid token, a `Host` that is not a loopback name) are recorded once per reason and then counted for the rest of a minute. A program that holds a local token gets an entry for each of its first 30 refused requests in a minute and one counted entry for the rest, so it cannot fill the log with refusals until older entries are pruned.
- A route token is given out only after its entry is written.
- A path longer than 512 characters is cut in the entry, and the entry then carries the full length and a SHA-256 of the whole path.
- **An entry names what else a request may be.** A method-override header (`X-HTTP-Method-Override`, `X-Method-Override`, `X-HTTP-Method`), a `_method` query parameter and a path in `X-Original-URL` or `X-Rewrite-URL` go to the upstream as sent, and an upstream that honours one carries out that method or path. Policy already checked each of them; the entry now lists them (`also`), and `aquaman audit tail` prints them as `[override: ...]`. At most eight of each are listed; an override that is not listed, because it could not be read, carried one of the proxy's own tokens or was one too many, is marked `unread`. A method named by a `_method` field in a request body is listed too; for a body longer than 8 MiB the entry written before the request is sent says the body was not read to its end yet, and the outcome entry names what was found.
- **Every process that writes the log has a file of its own.** The log is now `~/.aquaman/audit/chains/`, one file (a chain) per writing process, and a new one when a file reaches 10 MB. A daemon and an OpenClaw-hosted proxy on one config directory used to append to one file under a lock; now neither waits for the other and neither can break the other's chain. The first entry of a chain records where every earlier chain ended, so `aquaman audit verify` notices an earlier chain that was cut short, changed or removed. `audit tail` and `audit verify` read all of them.
- **Your existing log is kept and read as it is** (`current.jsonl` and `archive/`). Nothing is added to it, the first new chain records where it ended, and it is the first thing deleted when the log passes its size limit.
- **`aquaman audit rotate` is gone.** A file that is full ends by itself, and one process cannot end another's file.
- **The size limit is for the whole log:** 10 MB times `audit.maxArchives` plus one, 110 MB by default, as before; `0` keeps everything. Past it the oldest files are deleted whole.
- **`aquaman audit verify --json` changed:** `chain` now has `chains` (one object per file: `id`, `entries`, `first_seq`, `last_seq`, `last_hash`, `cut`) and `missing` in place of `last_seq`, `last_hash` and `verified_from`, and `anchor` has `chains` and a `from` that is a chain's name in place of `seq`.
- Every file in the audit directory is opened only if it is a plain file.
- `aquaman audit accept` asks in a system dialog where you have a desktop session.
- **Old files are deleted only after the anchor says so.** The anchor used to be written after pruning, so a daemon that was stopped in between left a log that began later than its anchor said, and `aquaman audit verify` reported entries as missing until a person ran `aquaman audit accept`. Now the anchor is stored first.
- Entries written by earlier versions are left as they are. The sample in [Bitwarden](bitwarden.md#the-log) shows the new form.

### Configuration

- `aquaman daemon`, `aquaman openclaw start` and the proxy the OpenClaw plugin starts do not start on a `config.yaml` they cannot read or parse, one where a section or a request policy has the wrong shape, or one where an `enabled` switch is text instead of `true` or `false` (the text `"false"` used to count as on). They used to fall back to the defaults, which means serving without the request policy in that file. `aquaman doctor` reports the same problem.
- `aquaman stop` signals the process in the pid file only when the proxy on the socket says it is that process. Otherwise it asks, and without a terminal it stops nothing.
- The config file is read once when a serving process starts: the text that is checked is the text the settings come from. It used to be read a second time after the check.
- The dialog limits (one at a time, six in ten minutes, no repeat for ten minutes after a no) hold across a restart of the daemon. The times are kept in `~/.aquaman/dialog-limits.json`, which holds times and reference names and no value.
- **`aquaman credentials refresh`** makes the running daemon forget the values it cached, so a key you rotated in your vault is read again without a restart. With the `keepassxc` backend it says what it could not reach and exits 4. A value that was being read while the cache was dropped is no longer put back.
- With the `systemd-creds` backend a credential or approval changed by another process reaches the running daemon; it used to keep the old one until it was restarted.

### Login item

- A daemon started at login that met a config file it refuses exited, and the service manager started it again every few seconds without end. The login item now starts `aquaman daemon --wait-for-config`: the daemon waits, serves nothing, says why once in `~/.aquaman/daemon.log`, and starts when the file is corrected. A login item installed by an earlier version keeps the old behaviour until `aquaman service install` is run again.
- `aquaman service status` names a config file the daemon refuses.
- **The approval dialog names what the login item will run:** the Node program, the aquaman program and the config directory of the daemon that shows the dialog. The unit is then written from exactly that, and not from the program `aquaman service install` happened to be started with. If the two differ (you updated Node or aquaman since the daemon started), the command says which one the login item runs and how to install the other.

### Vault tools

- `op`, `bw` and `keeper` are started by the absolute path found when the daemon starts, not looked up on `PATH` at every call, and setup starts `op` and `bw` the same way, without a shell. The path is found once, with `which`, on the `PATH` the daemon was started with.
- They are started with a listed environment: paths, locale, proxy and certificate settings, and the variables under the tool's own prefix (`BW_`, `OP_`, `KEEPER_`). Nothing else is passed on, so neither a secret under some other name nor a variable that makes a program load code (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`) reaches the tool. If your vault tool needs a variable that is not under its prefix, it will no longer see it.
- The other programs aquaman starts get a reduced environment too: `aquaman-coder`, `openclaw` and `hermes` (asked for a version, handed a setting or a config patch, installing the plugin), `pkg-config` and `systemd-creds` are started with a listed environment as well, without any variable whose name says it holds a secret; `openclaw` and `hermes` get the variables under their own prefix. `aquaman coder ...`, which runs a command of yours, passes your variables on and leaves out only aquaman's own secrets. `openclaw` and `hermes` are looked for on `PATH` by aquaman itself, with no `which` and no shell. The gateway that `aquaman openclaw start` launches still gets your whole environment: it is your gateway.
- Keeper: a record UID that begins with a dash (about one in 64 does) is passed to Keeper Commander after the command's options and a `--`, so it is not read as an option. A UID that Keeper answers with and that is not a UID stops the command with an error and is not put on a command line.
- A reference that is not in the vault is answered from memory for five seconds, so a caller cannot make the daemon start the vault's tool, and on some vaults prompt you, on every request. A key you add with `aquaman credentials add` while the daemon runs is seen within those five seconds.
- `aquaman request` asks the vault whether a value is stored only when a dialog could be shown for that request, so repeating it does not start the vault's tool, or its prompt, more often than dialogs are allowed.
- **`aquaman-coder exec` no longer loses output when its reader is slower than the command.** It waits for the reader, and exits only after everything was written.
- Output redaction: a value that contains another injected value is replaced whole; an AWS secret access key ending in `/` or `+` is found; a long run of `eyJ-` no longer takes quadratic time; at most 256 characters of colour codes are read between two characters of a value.
- **Bitwarden: a cached value is not handed out after the session ended.** After `bw lock`, `bw logout` or another `bw unlock`, a value the daemon had already read is no longer served from its cache. Before it answers from memory the daemon now looks at whether the Bitwarden CLI's data file changed, and asks `bw` about the session when it did, and at least once a minute. Where it finds no data file it asks `bw` every time, which costs what the cache saved.
- For an `oauth` service the token exchange follows no redirect, and an error from it is cut to one short line, without the address it went to, before it is logged.

### Hermes

- The plugin's messages and its README give `aquaman request` as the step for a bound reference. An install from the Hermes plugin catalog shows the earlier text until the catalog entry is moved to this release; the daemon's refusal, which the plugin prints, names the right command either way.
- `aquaman hermes doctor` lists bindings that are declared and not approved yet (on 1Password, Bitwarden and Keeper it points at `aquaman broker list --approvals`).
- The plugin does not send a token that contains white space or control characters, and no longer repeats in a warning a value that was put where a reference or a name belongs.
- A base URL that names `localhost` is sent to `127.0.0.1`; the name is not given to a resolver.

### What was run

- The whole test suite, which includes real daemon processes for `aquaman get`, the approval refusal, `doctor`, `stop`, a refused config and the waiting login-item start, and two real processes writing one audit log.
- An independent review of this release by four reviewers, each reading the code without the others' findings. What it found and was fixed is in the lists above.
- The dialogs were not shown by the tests: approval is tested in the daemon's process with a scripted answer. `launchctl` and `systemctl` are not run by the tests. Vault tools were stand-ins, not live 1Password, Bitwarden or Keeper accounts; the form in which a Keeper UID with a leading dash is passed was taken from Keeper Commander's source and was run against the stand-in only.

## 0.22.2

One change, for Hermes users. Update with `npm install -g aquaman-proxy`.

- **aquaman no longer reads the Hermes `.env`.** Since 0.21.1 it has not written the file, but setup, `aquaman hermes status` and `aquaman hermes doctor` still read all of it, your other provider keys included, to see whether the settings were there. They now ask Hermes instead, one name at a time and only for the six settings aquaman manages: `hermes config get <NAME> --raw`. The file's permissions are still checked. Asked for in the review of aquaman's entry in the Hermes plugin catalog.
- Hermes answers that question with a variable exported in your shell when the profile has none stored. aquaman takes its six names out of the environment it runs Hermes in, so a key that is only in your shell is not taken for one in the file.
- Without the Hermes CLI, and on a Hermes before 0.21.4 (whose `config get` has no `--raw`), `status` and `doctor` say the Hermes settings were not checked. They used to read the file there.
- What was run: setup, status and doctor against Hermes 0.23.1 and 0.23.4, and against 0.19.0 (nothing stored, settings reported as not checked).

## 0.22.1

One change, in the OpenClaw plugin. Update it with `openclaw plugins install clawhub:aquaman-plugin`.

- **The plugin no longer hands out the local proxy token when it cannot read OpenClaw's config.** OpenClaw sends a key to whatever endpoint its config names, so the plugin answers a key reference with the token only where it sees the proxy as the endpoint. When it could not read the config whole (comments or trailing commas, `$include`, or no file) it used to answer with the token anyway, so that such an install kept working. An endpoint set where the plugin could not see it would then have been sent the token. The token lets a local process use the proxy on your machine; it is not a provider key and opens nothing from outside. Now every reference gets an inert placeholder in those cases.
- **If your `openclaw.json` has comments, trailing commas or `$include`,** calls routed through the proxy fail with 401 after this update until the config is one file of standard JSON, which is the form OpenClaw writes itself. `aquaman openclaw doctor` reports both cases with the fix.
- `aquaman openclaw doctor` gives a usable fix for a config that is not standard JSON (it used to say to run setup, which stops on such a file).

## 0.22.0

aquaman now describes itself as a credential broker: one daemon that reads the vault you already have and hands a key off in one of three ways, depending on what your agent host allows. This release is that description, a page on helper commands that corrects what the docs said about them, a pass over every document, and fixes. Nothing changes for an existing install.

### How it fits together

- A new page, [How aquaman fits together](https://aquaman.sh/docs/how-it-fits/), with one diagram: your vault, the daemon, and the three hand-offs. **Forward and inject** keeps the key in aquaman and is the only one where method and path rules apply. **Resolve** gives the key to one process. **Hand to the host** gives it to a sandbox host that injects it itself.
- The README, the site and the package descriptions say "credential broker". aquaman runs no vault service and needs no account; that has not changed, and the first paragraph now says it.

### Helper commands

- A new page, [Helper commands](https://aquaman.sh/docs/helper-commands/), gives the working form of `aquaman get` behind Claude Code's `apiKeyHelper`, the auth command of a Codex provider, Hermes's `key_cmd` and an OpenClaw exec secrets provider, and how each host behaves when the command fails. Each was run against a stand-in API.
- **The Codex example was wrong.** The docs and `aquaman get --help` showed the auth command on Codex's built-in `openai` provider, which Codex refuses. It works on a provider you define.
- **The README named the wrong Hermes setting.** The one that takes `aquaman get` as it is, is `key_cmd`. Hermes's command secret source expects `KEY=VALUE` lines.

### Fixes

- A config directory so deep that the proxy's socket path is over the system limit (104 bytes on macOS, 108 on Linux) stopped the daemon with a `listen EINVAL` stack trace. It now says what is wrong and how to fix it.
- **Claude Code's sandbox and a symlinked config directory.** `aquaman-coder setup claude-code` wrote the proxy socket into the sandbox's allow-list by the path it was given. Claude Code 2.1.332 opens the socket only for its real path, so with `~/.aquaman` (or `AQUAMAN_CONFIG_DIR`) reached through a symlink, sandboxed commands could not reach the daemon. Setup now writes the real path, and `aquaman-coder doctor` no longer counts an entry spelled through a symlink. Run setup again if this applies to you.
- **`aquaman-coder doctor` and Codex hook trust.** With `CODEX_HOME` reached through a symlink, doctor kept saying the hooks were not trusted after you had trusted them, because Codex records trust under the real path.
- The hook contract was run again on Claude Code 2.1.332 and Codex 0.172.0, with a stand-in API returning the tool call: the rewrite, the permission rules still applying to the original command, and redaction of the result all behave as documented.
- When a sandbox blocks the proxy socket, the message no longer names Claude Code first under Codex: it says the agent host's sandbox and gives the fix for each host.
- `aquaman init` told you to run `aquaman start`, which does not exist. It says `aquaman daemon`.
- `audit.maxArchives` in `config.yaml` sets how many 10 MB audit log files are kept before the oldest is deleted: 10 by default, `0` keeps all.
- The OpenShell check follows the project to its new repository.

### Documentation

- Every page was read against the code and against the others. Among the corrections: a policy example for a service that is not built in, the Telegram token described as stored in `openclaw.json`, commands that do not exist, and the old diagram in the proxy package's README.
- The home page's host picker is grouped: coding assistants, personal agents, sandboxes, your own app.

## 0.21.2

The two things the Hermes review found in 0.21.1 had counterparts on the OpenClaw side. This release fixes them there.

### The local token goes to the proxy only

- `aquaman openclaw setup` wrote its key reference for a provider even when that provider had a `baseUrl` of your own, such as a gateway. The reference is answered with the local loopback token, and OpenClaw sends a provider's key to whatever `baseUrl` it has, so that token went to your host as the API key and the call failed there. The token lets a local process use the proxy; it is not a provider key.
- Setup now wires a provider whole or not at all: the reference is written only together with the proxy as `baseUrl`. A provider with another `baseUrl` is left as it is, and a reference an earlier version wrote there is removed on the next run.
- The plugin's resolver checks as well. It answers with the token only for a reference whose endpoint in `openclaw.json` is the proxy's listener, on its port, and with an inert placeholder for anything else. Where it cannot read the whole config (JSON5 comments, `$include`) it answers as before.
- `aquaman openclaw doctor` no longer counts the retired `aquaman.local` address as routed.
- A local gateway on `127.0.0.1` with the same path as the proxy's is no longer taken for aquaman's and replaced.

### OpenClaw writes its own config

- Setup no longer writes `~/.openclaw/openclaw.json`. It hands OpenClaw one patch (`openclaw config patch --stdin`), then reads the file to check the change is there. OpenClaw validates the result, keeps its backups, and applies it itself when a Gateway is running. The same for the cleanup step of `aquaman openclaw migrate`.
- Without an `openclaw` program, with `OPENCLAW_CONFIG_READONLY=1` or `OPENCLAW_NIX_MODE=1`, or with a config that uses `$include`, nothing is changed: the patch is saved as `~/.aquaman/openclaw-setup.patch.json` and the command that applies it is printed. The patch holds references and no secret.
- **Profiles.** `--profile <name>` on `aquaman openclaw setup` and `doctor`, and `OPENCLAW_CONFIG_PATH` is honoured.
- **The Telegram token is no longer in `openclaw.json`.** `channels.telegram.botToken` becomes a reference, as the provider keys already were. Run setup again to move an existing install over.
- What was run: setup against the `openclaw` program in 2026.6.10, 2026.10.33 and 2026.11.10, and gateways 2026.6.10 and 2026.11.10 with the Telegram reference against a stand-in Bot API. CI runs the setup check on both OpenClaw lanes.
- Update the plugin too (`openclaw plugins install clawhub:aquaman-plugin`): the resolver change is in the plugin.

## 0.21.1

Two changes to the Hermes integration, both asked for in the review of aquaman's entry for the Hermes plugin catalog.

### `aquaman hermes setup` stores its settings through Hermes

- Setup no longer edits `~/.hermes/.env`. It runs `hermes config set` once per setting, so Hermes writes its own file, and then reads the file to check that each setting is there.
- **Profiles.** `aquaman hermes setup --profile <name>` sets up a named profile. Without the flag the settings go to the profile Hermes selects. `status`, `doctor` and `configure` take the same flag, and `doctor` now checks the values in the file, not a marker comment.
- **A real provider key in the file is not replaced unless you say so.** `hermes config set` replaces the line, so setup stops when `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` holds something other than aquaman's placeholder, and names what to do: store the key in the vault, then `--replace-keys`.
- **Hermes 0.21.4 or later is needed for this.** An earlier Hermes puts the base URLs in `config.yaml` when asked through `hermes config set`, so setup runs nothing there and tells you which lines to add to the `.env` yourself. The same when Hermes is not installed. An install that an earlier aquaman set up keeps working as it is.
- Hermes keeps the permissions of a `.env` that already exists. Setup says when other users of the machine can read the file, and `aquaman hermes doctor` fails on it.
- What was run: setup against Hermes 0.23.1 (default and named profile, settings read back, a real key left alone) and against 0.19.0 (nothing run). CI runs both on every change.

### The Hermes plugin talks to the local proxy only

- The plugin took the proxy's address from `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` without checking it. With a base URL that pointed at a remote gateway, the session-start health probe went to that host. With the secret source turned on and no `AQUAMAN_LOOPBACK_URL` set, the loopback token went there too. The token lets a local process use the proxy; it is not a provider key.
- Now an address is used only when its host is `127.0.0.1`, `localhost` or `::1`, wherever it comes from: `secrets.aquaman.base_url`, `AQUAMAN_LOOPBACK_URL` or a provider base URL. Anything else gets no probe and no token, and a wrong `base_url` or `AQUAMAN_LOOPBACK_URL` is reported at startup.
- The plugin follows no redirect and uses no proxy variable from the environment, so neither can carry a request to another host.
- The status command and the session-start probe read the profile's environment under `gateway.multiplex_profiles`, as the secret source already did.
- Update the plugin with `pip install -U aquaman-hermes` and `aquaman-hermes install`.

## 0.21.0

Three things that kept aquaman from being the answer in cases people asked about: a stdio MCP server can now run under `aquaman-coder exec`, the Bitwarden backend works with the login item, and the proxy signs AWS requests.

### A stdio MCP server under `aquaman-coder exec`

- `aquaman-coder exec -- node ./mcp/server.js` works as the `command` of a stdio server in `.mcp.json`. Each reply reaches the host when the server writes it; before, the end of a reply was held back until the next one.
- A reply that contains an injected value reaches the host with `[REDACTED:injected-value]` in its place.
- **Fixed: output redaction of a value that arrives in two pieces.** When the output of a command was split inside an injected value and the first piece already looked like a key of a known format (the first half of an Anthropic, OpenAI, Slack or GitLab key does), that piece was replaced and the rest of the value was written as it was. The part held back between pieces is now kept as it arrived and redacted together with what follows. The tests cut values of five formats at every position and at every pair of positions. The redactor also holds back a token that is still arriving, a private key block whose END line has not come, and a header or variable name whose value follows on the next line (`Authorization: Bearer`, `aws_secret_access_key`). A seeded random test compares the result with redacting the whole output in one piece on twelve kinds of text, and it is the same wherever the text stays inside these limits: a single token of at most 1 MiB; a key block of at most 64 KiB with nothing but key lines between BEGIN and END; at most 256 characters between a header or variable name and where the output currently ends. A BEGIN line followed by other text, as in a log message or a JSON string that mentions one, is written at once and not waited for.
- A token bound with `--via-proxy` gives the server a local token and the proxy's address in place of the key, so the key is never in the server's process.
- `exec` passes SIGTERM, SIGINT and SIGHUP on to the command, so a server stops when its host stops the wrapper.
- What was run, in Claude Code 2.1.330 with a stand-in server and a stand-in API: the server connected, the tool that calls the API was answered with the real key added by the proxy, the tool that returns its own token came back redacted, and no server was left running after the session. Guide: [Credentials for MCP servers](https://aquaman.sh/docs/mcp/).

### AWS through the proxy

- A new built-in service, `aws`, and a new auth mode in which the proxy signs each request with AWS Signature Version 4. `aquaman-coder bind AWS_ACCESS_KEY_ID=aquaman://aws/access_key_id --via-proxy AWS_ENDPOINT_URL` gives a command a local token as its access key id, a fixed placeholder as its secret access key and the proxy as its AWS endpoint. The access key id, secret access key and optional session token stay in the vault. Guide: [Call AWS without giving the app your AWS keys](https://aquaman.sh/docs/aws/).
- The proxy builds the AWS host itself, always under `amazonaws.com`, from the region and service the client signed for. `/aws/_host/<prefix>` reaches an endpoint whose name is not its signing name and `/aws/_global` a service with one endpoint for all regions; `exec` sets `AWS_ENDPOINT_URL_IAM` and `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` to those forms.
- Refused with an error, a code and a fix, and never forwarded half-signed: bodies sent as signed chunks, presigned URLs, SigV4A, and bodies over 16 MiB other than S3 uploads with an unsigned payload.
- Request policy applies to the AWS service a request is signed for (`awsService` on a rule), the action it names in `X-Amz-Target` or an `Action` parameter (`awsActions`), the method and the path AWS receives. An S3 copy is also checked as a read (`GET`) of the object it names in `x-amz-copy-source`, and each object of an S3 multi-object delete as a `DELETE`. **An allow rule for `aws` now has to name its service:** one without `awsService` allows no AWS request, because every AWS service answers on `/`. Add `awsService: s3` (or the service you mean) to existing allow rules.
- At most 8 request bodies are held to be hashed at one time, each for at most 60 seconds (`sigv4_busy`, `sigv4_body_timeout`).
- What was run: the signer against ten cases of AWS's published Signature Version 4 test suite, and an app using the AWS SDK for JavaScript v3 (S3, DynamoDB, IAM, Bedrock Runtime) started by `aquaman-coder exec`, against a local server that checks every signature with the stored secret using the SDK's own signer.
- `POST /broker/route` can name further variables for the program in `env` (for `aws`, the placeholder secret and the two endpoint variables). `exec` sets them, except names that change how programs are loaded and names the project binds itself.
- Built-in services: 27.

### Bitwarden works with the login item: `aquaman unlock`

With the `bitwarden` backend the daemon needed a Bitwarden session in the environment it was started from, so a daemon started at login by `aquaman service install` could not read the vault. Now:

- **The daemon starts and stays up while the vault is locked.** Requests that need a credential are answered with the code `vault_locked` and the fix `Run: aquaman unlock`. Health checks, status, request policy and everything else that needs no credential keep working.
- **`aquaman unlock`**, run by a person in a terminal, opens it. Bitwarden's own CLI asks for the master password (`bw unlock --raw`, attached to your terminal), so aquaman never sees it. aquaman takes the session that comes out and hands it to the running daemon over its Unix socket; the daemon checks it with `bw status` and keeps it in memory. It is not printed, not passed as a command argument, and not written to disk, the keychain or the login item.
- **`aquaman lock`** makes the daemon drop the session and the values it had cached. It does not run `bw`; to end the session everywhere, run `bw lock`.
- **A session that Bitwarden ends** (`bw lock`, `bw logout`, another `bw unlock`) puts the daemon back into `vault_locked` with the same fix. It does not have to be restarted.
- `aquaman status`, `aquaman doctor` and `aquaman init --agent` report a locked vault, and `aquaman service install` and `aquaman service status` list `aquaman unlock` as the step after each login.
- A coding agent's commands are not blocked while the vault is locked: they run without the project's credentials and the agent is told that a person has to unlock. `aquaman request` answers `vault_locked` without showing a dialog.
- The endpoint that takes the session answers on the Unix socket only, never on the loopback listener. Other software running as you can call it; with a session it already holds it makes the daemon read the vault `bw` is logged in to, and anything else is refused. It can also lock the daemon.
- The audit anchor is not read or written while the vault is locked, so entries written in that time are anchored after the next unlock.
- Starting the daemon from a shell with `export BW_SESSION=$(bw unlock --raw)` works as before.

How to use it: [Bitwarden: unlock after you log in](https://aquaman.sh/docs/autostart/#bitwarden-unlock-after-you-log-in).

### Fixed: one vault item under two names

- On the `1password` and `systemd-creds` backends two references can name the same vault item: `openai-org/id` and `openai/org-id` are both the 1Password item `aquaman-openai-org-id`. The provider keys that are never handed out over the loopback listener are now refused there under every name of their items, with the code `broker_ref_isolated`. A line in `credentials.links` does not change which item a name stands for.
- For the same reason a service you define in `services.yaml` could be given a name and a key that together spell an item of a built-in service (`cloudflare` with the key `ai-api_token` is the built-in `cloudflare-ai` key), and the proxy would have sent that credential to the upstream the file names. Such a request is now refused with `service_item_collision` before the vault is read. On `1password`, name a service in `services.yaml` so that it does not begin with a built-in service's name and a hyphen; a name that is the first part of a built-in one keeps working for keys that do not complete it. On `systemd-creds` only a name of the form `<built-in>--x` is affected. Every key a definition names now has to be a plain key name.

## 0.20.0

The guides now show the cases people asked about: an item that is already in your vault on every host page, Bitwarden with Docker Sandboxes, OpenAI and Linux for Hermes, the model provider step for OpenClaw, and a new page for MCP servers.

Four fixes come with it, listed at the end. Everything the guides describe works with 0.19.0.

### A new page: credentials for MCP servers

[Credentials for MCP servers](https://aquaman.sh/docs/mcp/) covers three cases. A remote server with OAuth needs the host's own sign-in and not aquaman. A remote server that takes a fixed token in a header gets it from Claude Code's `headersHelper` running `aquaman get`. A stdio server gets a start command that reads the token with `aquaman get`, so nothing is in `.mcp.json`.

- Both aquaman forms were run inside Claude Code 2.1.327 with stand-in servers: both connected, and neither token appeared in Claude Code's output.
- `aquaman-coder exec` cannot wrap a stdio MCP server: its output redaction holds back the end of each reply until more output arrives. The page says so and gives the form that works.

### An item that is already in your vault, on every host page

Pointing a reference at an existing vault item (`aquaman request --from`, `aquaman credentials link`, since 0.19.0) was only described in the agent contract. It is now in the README, the agent contract's opening, `llms.txt` and each host guide.

- [Claude Code](https://aquaman.sh/docs/claude-code/) and [Codex](https://aquaman.sh/docs/codex/): a worked example with two tokens that are already in 1Password, for `npm test` and `npm publish --dry-run`, and what that gives and does not give compared with `op run`.
- [Docker Sandboxes](https://aquaman.sh/docs/docker-sandboxes/): the flow for an existing 1Password or Bitwarden item, where the Bitwarden session lives and why a daemon started at login does not have it, `sbx secret set-custom` for a service `sbx` has no definition for (run with `sbx` 0.54.0), and that cloud sandboxes take no `--command` source.

### Host guides

- [Hermes](https://aquaman.sh/docs/hermes/): the OpenAI variables next to the Anthropic ones, exactly as `aquaman hermes setup` writes them; which vault `aquaman setup` picks on Linux and what each needs; a full `secrets.aquaman.env` example.
- [OpenClaw](https://aquaman.sh/docs/openclaw/): which model providers are routed (Anthropic and OpenAI), what setup writes into `openclaw.json` for each, how to replace a key after rotating it, and something setup does that was not written down: a key that is already in `openclaw.json` as plain text is left there, and that provider is not routed until you remove it.
- [Keep an API key out of the app](https://aquaman.sh/docs/app-through-proxy/): the `services.yaml` entry for a basic-auth service on your own host with every field explained, what the app sends as its basic-auth pair, and the request policy syntax with a complete example.

### What to know before trusting it

The [section of that name](https://aquaman.sh/docs/compare/#what-to-know-before-trusting-it) on the comparison page states the same facts in a different order: first what you can check yourself (provenance, no install scripts, local and without an account, the test count and coverage floors, the attack tests and their pinned limits, the 0.18.2 assessment), then what counts against the project (one maintainer, no third-party audit, started in February 2026 and still 0.x, the advisory GHSA-9qh6-wffq-9m9v). Nothing was removed.

### Run by hand for this release

With the published 0.19.0 packages on macOS, before these pages were written:

- The dialogs: typing a value, approving a stored credential, approving a link to an existing vault item. Each ended in the status the contract documents, and a link written into `config.yaml` by hand was refused.
- The login item: `aquaman service install` approved in its dialog, launchd running the daemon, a restart one second after the daemon was killed, no restart after `aquaman stop`, a repeat install answering `already_installed`, and `aquaman service uninstall` leaving nothing behind.
- Both MCP recipes inside Claude Code 2.1.327, and an app on the Claude Agent SDK 0.3.327 routed with `--via-proxy`.
- `sbx` 0.54.0 storing a built-in and a custom secret whose source is `aquaman get`.

These used a KeePassXC database made for the run. Reads from 1Password, Bitwarden, HashiCorp Vault and Keeper items are covered by the automated tests against stand-ins for those tools, not by a live account.

### Fixes

- **`aquaman openclaw setup` could replace your `openclaw.json`.** If the file was not strict JSON, for example because it had comments or a trailing comma, setup started from an empty configuration and wrote that back, so everything else in the file was lost. Setup now stops, says why and leaves the file as it is. If you ran `aquaman openclaw setup` on such a file, restore it from your own copy.
- **`aquaman policy test` was wrong for `defaultAction: deny` policies.** A request that an `allow` rule matched was reported as "no matching rule", and a request that no rule matched ended in an error. It now names the rule or the default that decided. The proxy's own decisions were always right; only this command's output was not.
- **Commands on the KeePassXC vault printed their result and never returned.** `aquaman credentials list`, `aquaman audit verify` and other one-shot commands kept running because the vault's file watch held the process open. They exit now. The daemon was not affected.
- **`aquaman audit tail` could fail when the daemon rotated the log at that moment.** It reported "no such file". It now lists what is there. Nothing in the log was affected.

## 0.19.0

Use the secrets already in your vault, keep the daemon running across reboots, route apps that use basic auth, and an audit log that notices when it has been cut short.

### Use an item that is already in your vault

A reference can now point at an item you already keep in 1Password, Bitwarden, HashiCorp Vault, the Keychain, KeePassXC or Keeper, so you do not type the secret again.

```bash
# an agent asks, you approve the named item in a dialog
aquaman request aquaman://github/token --env GITHUB_TOKEN --from op://Private/GitHub/token

# or you start it yourself; the same dialog asks you
aquaman credentials link github/token op://Private/GitHub/token
aquaman credentials unlink github/token
```

| Vault | Locator |
|---|---|
| 1Password | `op://<vault>/<item>/[<section>/]<field>` |
| Bitwarden | `bw://<item id or exact name>/<field>` |
| HashiCorp Vault (KV v2) | `vault://<mount>/<path>#<field>` |
| Keychain, libsecret | `keychain://<service>/<account>` |
| KeePassXC | `keepassxc://<Group/.../Title>[#<field>]` |
| Keeper | `keeper://<UID>[/<field>]` |

- aquaman only reads a linked item. It never changes or deletes it, and `credentials add` and `delete` on a linked reference are refused.
- Linking is your decision, and you take it in a dialog the daemon shows. The dialog names the item, and nothing in your vault is read before you agree. `aquaman request --from` links the reference and declares it for commands (new status `linked`, exit code 0). `aquaman credentials link` links without declaring; it exits 0 when linked, 2 when you deny, 3 when nobody answers and 1 when the daemon refuses or is not running. A terminal is not taken as proof of a person. Only on a machine where no dialog can be shown does `aquaman credentials link` ask for a typed `yes` at the terminal instead.
- Your approval is recorded in the vault, and a link is read only with it. A link written into `config.yaml` by hand is not read. `aquaman credentials unlink` removes the link and the approval. Software that can write to your vault with the vault's own tools can write the approval record; aquaman does not guard against that.
- A running daemon picks up a new link without a restart, and writes a link that is added, changed or removed while it runs to the audit log. `aquaman credentials list` shows links, and `aquaman doctor` reports one that does not fit the configured vault.
- The `encrypted-file` and `systemd-creds` vaults hold only what aquaman wrote, so they take no links.
- Reading linked items was tested against stand-ins for each vault's tooling, not against live accounts.

Details: [the agent contract](https://aquaman.sh/docs/agent-setup/) and [what you approve](https://aquaman.sh/docs/approve/).

### Keep the daemon running across logins and reboots

```bash
aquaman service install     # launchd agent on macOS, systemd user unit on Linux
aquaman service status
aquaman service uninstall
```

- You decide: at a terminal the command asks y/N. Run without a terminal, for example by an agent, it asks you in a dialog. No flag skips the question. `aquaman init --agent ... --service` asks through the same dialog.
- No secret is written into the unit file. The `encrypted-file` vault needs its password in the daemon's environment, so it is refused, with the alternatives named. Settings that exist only in your shell (`VAULT_TOKEN`, `BW_SESSION` and similar) are listed by name, because a daemon started at login will not have them.
- On Linux without a login session the unit starts at boot only with lingering; aquaman reports `loginctl enable-linger` as a step for you and does not run it.
- `aquaman daemon` no longer refuses to start because of a pid file left by a crash whose number now belongs to another process.

Guide: [autostart](https://aquaman.sh/docs/autostart/).

### Route an app that uses basic auth

`--via-proxy` now works for APIs that take HTTP basic auth, such as Zendesk and Twilio. The app sends the local token as the user name or the password; aquaman replaces the pair with the stored one.

```bash
aquaman request aquaman://zendesk/api_token --env ZENDESK_API_TOKEN --via-proxy ZENDESK_API_URL
```

- A service on your own host (a Zendesk tenant) is a few lines in `services.yaml` with `authMode: basic`. Those entries are now checked: an unknown `authMode` or a malformed key list is refused.
- Slack bindings default to the `/api` base path, as OpenAI ones default to `/v1`.
- The [app guide](https://aquaman.sh/docs/app-through-proxy/) has a worked example of an app that calls Anthropic, Stripe read-only, Slack and Zendesk, and every client it shows is run in aquaman's tests: the Anthropic SDK and Slack in JavaScript and Python, OpenAI, Octokit, Stripe, and `fetch`, `requests` and `httpx` with basic auth. The Claude Agent SDK is described and not run in the tests.

### The audit log is anchored in your vault

Until now `aquaman audit verify` could not tell that the end of the log had been cut off, or that the log had been emptied, deleted or rebuilt: each leaves a chain that is valid on its own. The daemon now stores the position and hash of the newest entry in your vault, and `audit verify` compares the log with it.

- The anchor is written at most once a minute while requests arrive (every 15 minutes with 1Password, Bitwarden or Keeper, where a write can ask you to unlock the vault), never while idle, and once more when the daemon is stopped. `audit.anchorIntervalSeconds` sets the interval; `0` turns it off.
- A daemon that wrote nothing while another process rotated and pruned the log no longer breaks the chain with its next entry: it follows the log when everything on disk is one chain that begins after its own last entry.
- An anchor that does not say where the log begins is read as one for a whole log, so missing early entries fail `aquaman audit verify` under it too. aquaman writes no such anchor.
- `aquaman audit verify` now reads the vault, and fails if it cannot. `--chain-only` checks the chain alone; `--json` prints the result as JSON.
- `aquaman audit accept` sets the anchor to the log as it is, for a log you restored or deleted on purpose. It needs a terminal, a typed yes and no proxy running, and records the reset.
- Entries carry a sequence number, and the chain continues across log rotation. Existing logs keep working and are not rewritten; a log from before this release reads "not anchored yet" until the daemon writes its first anchor.
- It also notices entries removed from the beginning of the log: the anchor records where the log is supposed to begin, and that only moves when aquaman itself prunes old archives.
- `audit verify` and `audit tail` only read. They can be run while the daemon is writing, and they change nothing on disk.
- Several processes can write one log, for example the daemon and a proxy that OpenClaw starts: each entry is appended under a short lock and continues the chain from what is on disk. A process that cannot get the lock within two seconds refuses the request with `audit_unavailable`.
- What it does not detect: the removal of entries written since the last anchor, and a change made by software that can also write to your vault.

Fixes on the way: two log rotations within one millisecond no longer overwrite each other's archive; an entry recovered after a crash is no longer written twice; and running `audit verify` or `audit tail` beside a busy daemon could write an entry twice and break the chain, which reading no longer can.

### Behaviour changes to expect

- `aquaman audit verify` exits 1 when the vault cannot be read (locked, password not set). Use `--chain-only` where that is expected.
- Your vault gains up to two items that aquaman keeps for itself: `aquaman_internal/audit_anchor`, and `aquaman_internal/link_approvals` once you approve a link. Both are hidden from `aquaman credentials list` and cannot be read, declared, linked or changed through aquaman.
- With 1Password in desktop mode, an active daemon writes the anchor every 15 minutes, which can show an unlock prompt. Set `audit.anchorIntervalSeconds: 0` to turn anchoring off.
- `aquaman init --agent` adds a step to `human_steps` when the daemon does not start at login.
- `aquaman openclaw setup` and `aquaman openclaw migrate --auto` skip, and name, a plugin whose id is not a valid service name (uppercase letters, spaces, slashes). Its credentials stay in `openclaw.json`.
- Every audit write, and `aquaman audit rotate`, waits for a lock that the aquaman processes on one config directory share.

## 0.18.2

Setup no longer writes secrets to `config.yaml` or shows them as you type.

### Fixes that affect your secrets

#### `aquaman setup` could write your vault password into `config.yaml`

Running `aquaman setup` on a machine that already had a config saved values that are meant to exist only in the environment: `AQUAMAN_ENCRYPTION_PASSWORD`, and in the same way `VAULT_TOKEN`, the loopback token and the other environment overrides. `aquaman hermes setup` did the same for everything except the password.

**Check now if you use the `encrypted-file` or Vault backend:** open `~/.aquaman/config.yaml`. If it has an `encryptionPassword` or `vaultToken` line, delete the line and consider changing that password or token. The file is `0600`, so it was readable by your user only, but the password is what protects the vault file next to it.

Setup commands now write what is in the file plus what they decide themselves, and nothing from the environment.

#### Secret prompts showed what you typed

The API key prompts of `aquaman setup` and `aquaman openclaw setup`, and the KeePassXC master-password prompt, echoed every key to the terminal. If you typed a key or a master password there during a screen share or a terminal recording, treat it as seen and rotate it. The prompts now show nothing, as `aquaman credentials add` already did.

#### `aquaman hermes setup` left an existing `~/.hermes/.env` readable by others

The loopback token was written into an existing `.env` without tightening its permissions. The file is now set to `0600`, as a newly created one always was. Run `aquaman hermes setup` again, or `chmod 600 ~/.hermes/.env`.

#### The credential dialog said the agent never receives the value

The dialog that `aquaman request` opens said "The agent receives a reference, never the value". For an ordinary request that stopped being true once you agreed: the reference is then declared, and aquaman hands the value to the commands the agent runs in the project, and to any other program running as you that asks for it. The dialog now says so. For a request made with `--via-proxy`, where the reference is not declared, it says what happens there instead: the app gets a local token and aquaman adds the key on the way out.

Only the wording changed, not what is stored or handed out. The page a person reads before agreeing to aquaman ([approve](https://aquaman.sh/docs/approve/)) said the agent "cannot read the value from aquaman"; it now says that the project's commands are given the value and the conversation is not.

#### A credential could be handed out without an audit entry

If the audit log could not be written (a full disk, a directory that had become read-only), `aquaman get` and `aquaman-coder exec` still received the value with no record of the read, and the daemon then exited. A value is now handed out only after its audit entry is written. When the write fails, the read is refused with an error and a fix (`audit_unavailable`), the OpenShell driver refuses its resolve the same way, a request forwarded through the proxy is answered with a 500 in place of the upstream's response, and the daemon keeps running and prints `AUDIT FAILURE` to its output. A forwarded request has already been sent upstream by the time its entry is written, so on that path it is the response that is withheld, not the request.

### Other fixes

- **Re-running `aquaman openclaw setup` no longer resets `config.yaml`.** It used to rebuild the file from defaults: a new loopback token (so the one in `openclaw.json` and `~/.hermes/.env` stopped working), the default port, and no declared broker references, request policies or custom proxied services. It now keeps all of that and changes only the backend, policy presets for newly stored services that have none, and the loopback listener. A first run is unchanged.
- **HashiCorp Vault backend:** a 500 or 403 response whose body contained the text "404" was reported as "credential not stored" by get, delete and list. It is now reported as the error it is.
- **`aquaman openclaw migrate --auto --cleanup`** no longer prints "Replaced ... with placeholder" and exits 0 when `openclaw.json` could not be written. It says the plaintext is still there and exits 1. The credential is in the vault either way.
- **`aquaman init --agent --loopback`** checks whether it can restart the proxy before it changes anything. A run that stops with an error leaves `config.yaml` as it was.
- **OpenClaw plugin status** shows the sentinel URL for GitHub and for services with a hyphen in the name, instead of "(not set)". Display only; routing was not affected.
- **OpenClaw plugin:** stopping the proxy returns when the proxy had failed to start, instead of waiting forever.
- **Hermes plugin:** `aquaman_hermes.__version__` reports the package version (it said 0.13.0).
- **Request policy: a deny rule could be passed by respelling the request.** A method-override header that carried a list (`X-HTTP-Method-Override: DELETE, GET`) or was sent twice was read as one unknown method; a deny rule for `/v1/admin/**` did not match `/v1/Admin/users`; and `X-Original-URL`, `X-Rewrite-URL` and a `?_method=` parameter were not looked at. Each matters only against an upstream that honours that spelling. Policy now counts every entry of a list as a method, matches deny rules without regard to case (allow rules stay exact), and evaluates the method or path those headers and that parameter name. Your policy config needs no change.
- **`encrypted-file` vault:** a vault file whose GCM authentication tag had been cut down, to as little as 32 bits, was accepted. Only the full 128-bit tag is accepted now. Files aquaman wrote are unaffected.
- **Loopback listener:** a `Host` header such as `[::1]evil.example` passed the check that the request names this machine. The whole header is checked now.
- **`/broker/resolve`** answers 400, not 500, to a JSON body that is not an object.
- **`daemon.pid`** is created `0600`. It was `0644`, inside a `0700` directory.

### Removed exports

The certificate and signing helpers are no longer exported from `aquaman-proxy`: `generateSelfSignedCert`, `generateSigningKeyPair`, `sign`, `verify`, `generateNonce`, and the types `SigningKeyPair` and `SelfSignedCert`. Nothing in aquaman used them; the proxy has listened on a Unix socket without TLS since 0.7.0. If you imported them, use `node:crypto` directly.

### Tests

Coverage is now measured over everything that ships, including both CLIs, the plugin entry point and the code that only runs in the processes the tests start (the CLI, the daemon, the hook). Measured that way, line coverage went from 67.3% to about 99%, and CI enforces a floor of 95% overall and per package. The setup, backend and plugin fixes above came out of that work. Every fix in this release has a test that fails without it.

Before release, this version was assessed against OWASP ASVS 5.0, the OWASP Top 10 for Agentic Applications and for LLM Applications, the OWASP API Security Top 10, NIST SP 800-53, NIST SSDF and BSI TR-02102-1. The dialog, audit and policy fixes above came out of that. The compliance tests now try to break each control, one table row per attack: tampering with the audit log, getting past a deny rule, the vault's cryptographic parameters, the dialog's wording against what a caller can then obtain, and output redaction.

Where the code does not stop an attack, the test row is marked as a known limit and the mapping states it. One of them changes an earlier claim: `aquaman audit verify` detects an entry that was altered, inserted or deleted inside the log, and does not detect a log cut short at the end, emptied, deleted or rebuilt, because nothing outside the file anchors the chain. The others are two output shapes that redaction misses, four spellings a deny rule does not cover, and PBKDF2 where BSI TR-02102-1 recommends Argon2id.

The [NIST SP 800-53 mapping](https://aquaman.sh/docs/compliance/nist-800-53/) states what an audit entry records and what the chain detects, the [agentic AI page](https://aquaman.sh/docs/compliance/agentic-ai-guidance/) links each OWASP claim to its test, and there is a new [BSI TR-02102-1 mapping](https://aquaman.sh/docs/compliance/bsi-tr-02102/).

### Breaking changes

The removed exports above, if you imported them. Nothing else changes: no config format, endpoint, hook or manifest change, and no action needed beyond the checks under "Fixes that affect your secrets". Two behaviours are stricter: a credential read is refused while the audit log cannot be written, and a request policy's deny rules match more spellings of the same request.

## 0.18.1

Agents set aquaman up and request credentials themselves, the app an agent builds can be kept from holding the key, and the licence is Apache-2.0.

> **0.18.1 is the first complete release of this line.** `aquaman-proxy@0.18.0` reached npm on its own before its release was stopped, without the plugin and coder packages and without the HashiCorp Vault fix below. Install 0.18.1.

### Agents can set aquaman up and ask for credentials themselves

```bash
npm install -g aquaman-proxy aquaman-coder
cd ~/code/my-app
aquaman init --agent claude-code --no-hooks      # or: --agent codex
aquaman request aquaman://github/token --env GITHUB_TOKEN
aquaman-coder exec -- npm test
```

- **`aquaman init --agent`** creates the config if there is none, starts the daemon, registers the directory as a project, installs an `aquaman-credentials` skill and adds a short block to `CLAUDE.md` or `AGENTS.md`. It never prompts and is safe to run again. Anything only a person can do comes back in `human_steps`.
- **`--no-hooks`** installs no hook and changes no setting of Claude Code or Codex. The agent runs the commands that need a key as `aquaman-coder exec -- <command>`. This is the form the docs recommend. Without the flag a user-level hook wraps every shell command in registered projects, as before.
- **`aquaman request`** makes the daemon show a dialog on your machine. You type the value, or approve one that is already stored. It goes from the dialog into your vault; the agent gets a status and the reference, never the value. `--timeout` sets how long the dialog waits (default 90 seconds).
- `--json` on `init`, `request`, `coder bind`, `coder doctor` and `coder status`.

The contract for agents (JSON fields, statuses, exit codes, what `init` changes and how to undo it) is in [docs/agent-setup.md](https://aquaman.sh/docs/agent-setup/). What a person is agreeing to when an agent proposes aquaman is in [docs/approve.md](https://aquaman.sh/docs/approve/).

### Keep the key out of your app too

```bash
aquaman init --agent claude-code --no-hooks --loopback
aquaman request aquaman://openai/api_key --env OPENAI_API_KEY --via-proxy OPENAI_BASE_URL
aquaman-coder exec -- npm start
```

With `--via-proxy` the app is started with a local token and aquaman's address in place of the key. aquaman adds the real key on the way out, and your request policies apply to what the app sends. It works for any app that reads its API base URL from the environment, for HTTP APIs that take a header credential. Stripe is now a built-in service (26 in total), and any other API is a few lines in `services.yaml`. Guide: [docs/app-through-proxy.md](https://aquaman.sh/docs/app-through-proxy/).

The token only forwards requests to routed services on your machine. It cannot be used to read a credential, and a key bound only this way is not handed to anything, `aquaman get` included.

### Licence

aquaman is licensed under **Apache-2.0** from this release. Versions up to 0.17.2 remain MIT. The Bitwarden and systemd-creds backends were contributed under MIT and stay offered under it; see `NOTICE`.

### Behaviour changes to expect

- **`aquaman-coder exec --raw` needs a terminal on stdout.** Piping or capturing its output no longer works; drop `--raw` and the output is redacted.
- The hook wraps a command, and answers `allow` for it, only when at least one of the project's references has a credential in the vault.
- `aquaman-coder exec` does not run a command when none of the project's credentials can be resolved, and leaves a single missing one unset with a warning.
- New hook installs call `aquaman-coder hook` directly. Existing installs keep working.
- The loopback listener refuses requests addressed by a name other than `127.0.0.1` or `localhost`, and refuses to start on a non-loopback address.
- A binding cannot name a variable that controls how programs are loaded (`PATH`, `LD_*`, `NODE_OPTIONS` and similar).
- CLI banners show an octopus and say "credential proxy".

### Fixes

- **Encrypted-file vault:** a credential added while the daemon is running is picked up without a restart.
- **A stopped daemon no longer blocks the command that starts it.**
- Daemon-down messages name the same fix everywhere, and that fix never installs a hook nobody asked for.
- The loopback listener accepts `Authorization: token ...` as well as `Bearer`, which is what GitHub's Node client sends.
- **HashiCorp Vault backend:** listing one service's keys checks the service name like every other path does, and listing everything skips entries under the prefix that aquaman did not write.

### New daemon endpoints (Unix socket, `aquaman daemon` only)

- `POST /broker/request`: never returns or replaces a value; one dialog at a time, six per ten minutes, no repeat for ten minutes after a decline.
- `POST /broker/available`: whether a resolve would return a value, as booleans.
- `POST /broker/route`: the local address and forwarding token for a routed reference. Never a credential.

None is served by a proxy the OpenClaw plugin starts.

### Website and docs

The docs now live at **[aquaman.sh](https://aquaman.sh)**: one guide per host, the [contract for agents](https://aquaman.sh/docs/agent-setup/), and a [comparison with other tools](https://aquaman.sh/docs/compare/) that says when to pick something else. Every page is also served as Markdown (same address with `.md`), with an index at [aquaman.sh/llms.txt](https://aquaman.sh/llms.txt).

- `llms.txt` and the agent guide say which mechanism applies per host and whether the key is in the process, and when an agent should not propose aquaman.
- The OpenClaw, Hermes, Docker Sandboxes and OpenShell guides each have a section for agents.
- The npm and PyPI packages link to the site as their homepage.

### Breaking changes

`aquaman-coder exec --raw` without a terminal now exits with an error. Nothing else.

## Earlier releases

| Version | Date | What it was |
|---|---|---|
| [0.17.2](https://github.com/tech4242/aquaman/releases/tag/v0.17.2) | 2026-11-15 | Security release, [GHSA-9qh6-wffq-9m9v](https://github.com/tech4242/aquaman/security/advisories/GHSA-9qh6-wffq-9m9v): a crafted request path could send a stored credential to another host. Update from anything older. |
| [0.17.1](https://github.com/tech4242/aquaman/releases/tag/v0.17.1) | 2026-11-14 | Claude Code permission rules apply to wrapped commands again; dependency advisories cleared. |
| [0.17.0](https://github.com/tech4242/aquaman/releases/tag/v0.17.0) | 2026-10-14 | NVIDIA OpenShell credential driver. |
| [0.16.0](https://github.com/tech4242/aquaman/releases/tag/v0.16.0) | 2026-09-25 | `aquaman get`, Codex support, Keeper backend, Docker Sandboxes path. |
| [0.15.0](https://github.com/tech4242/aquaman/releases/tag/v0.15.0) | 2026-09-20 | The credential broker serves declared references only; OpenClaw model and Telegram traffic routed through the proxy. |

Older versions are listed on [GitHub Releases](https://github.com/tech4242/aquaman/releases).
