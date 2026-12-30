# Move the keys out of your .env files

aquaman finds the API keys that lie around in plain text on your machine and moves them into your vault. What changes is two lines of a `.env` file:

```diff
- OPENAI_API_KEY=sk-proj-Zq7L…
+ OPENAI_API_KEY=aqm_pt_4f1c…
+ OPENAI_BASE_URL=http://127.0.0.1:8585/openai/v1
```

**Before**, whatever opens the file has your key. **After**, it has a token that works only on this machine, only for this one service, and only while aquaman runs.

What happens when your app then makes a request:

1. Its client library sends the request, with the token, to aquaman on your own machine.
2. aquaman checks the token and your request rules, takes the real key from your vault and puts it in the token's place.
3. The request goes on to OpenAI, and a line about it goes into the log. The answer comes back to your app.

The app never holds the key. `aquaman move .env --preview` shows the lines for your own file and changes nothing, and `aquaman keys restore` puts the key back.

```bash
npm install -g aquaman-proxy aquaman-coder
aquaman scan          # find them; reads only
aquaman start         # start aquaman in the background
aquaman move .env     # in a project: move the keys that can be moved
```

## Find them

`aquaman scan` looks through the `.env` files of your projects, your shell's start-up files and the settings of Claude Code, Codex, Grok Build, Antigravity, Copilot CLI, Claude Desktop, Hermes and OpenClaw. It needs no daemon, changes nothing, sends nothing anywhere and never prints a key, only its last four characters.

- `aquaman scan ~/code/shop` looks only there; a `.env` file can be named too.
- `aquaman scan --chats` also looks at the messages you typed to Claude Code, Codex, OpenClaw, Antigravity's `agy` and Copilot CLI. It is off unless you ask for it.
- `--json` prints one JSON object.
- Folders named `build`, `dist`, `env`, `out`, `target`, `vendor` or `node_modules` are not looked into, nor are files of settings under other names than `.env…` and `.envrc`.

Each key is listed with what can be done about it:

| Group | What it means |
|---|---|
| Ready to move | `aquaman move` can take it now, and the project needs no change |
| After a small change to the code | The code names the vendor's address itself, or the client library takes its address only in code. The scan prints a request to paste to your coding agent |
| In an agent's own settings | A key of Hermes or OpenClaw, with the command that moves it |
| Written in an AI chat | It is in that chat's history, so moving it is not enough. Make a new key at the vendor and delete the old one |
| Stays where it is | With the reason: a database password, a key a container uses, a key that is built into a web page, a key your shell's start-up file sets as well |

## Move them

`aquaman move .env` opens a window that names each key and its project. Say yes, and for each one:

1. The key goes into your vault and is read back.
2. The line in the file gets a local token, and aquaman's address is added below it.
3. Everything else in the file stays as it was, comments and order included.

Restart the app if it is running, so that it reads the file again. `aquaman move .env:OPENAI_API_KEY` moves one key, and `aquaman move .` everything in the folder. Keys for one service in the same folder, in `.env` and `.env.local` say, share one address, so they are moved and put back together.

The token works only on this machine, only while aquaman runs, and only for the one service it was made for. It is not a secret of the vendor's: in a chat, a screenshot or a commit it opens nothing elsewhere. Do not deploy the file; on a server the variable holds that platform's own secret, as before.

These clients were run this way, against stand-ins for the vendors: the OpenAI, Anthropic and Google Gen AI libraries, the Vercel AI SDK and LangChain for Node, the OpenAI, Anthropic, Google Gen AI and LangChain libraries for Python, a Next.js 16 route that uses two of them, and a Vite 8 dev server with an API route of its own. Stripe and GitHub clients work after the one-line change.

## Hermes and OpenClaw

```bash
aquaman move hermes           # its Anthropic and OpenAI keys
aquaman move openclaw         # its Anthropic and OpenAI keys and the Telegram bot token
```

Both take `--profile <name>`. aquaman reads the agent's settings once, after you started the move, and asks you in a window. The settings are then changed by the agent's own program (`hermes config set`, `openclaw config patch`), not by aquaman. At the end the command names the plugin to install from the agent's own catalog. The plugin and `aquaman hermes setup` never read Hermes's `.env`.

- An address you set yourself is left alone, and so is its key.
- OpenClaw needs its plugin before the move, and keeps a backup of its settings that still holds the old key. The command names the file; delete it once everything works.
- Hermes 0.21.4 or later is needed.
- Moved OpenClaw settings were run on OpenClaw 2026.7.33, 2026.10.35, 2026.11.35, 2026.12.10 and 2026.12.23, with a model request and the Telegram calls going through aquaman. The Hermes move was run on Hermes 1.1.2: Hermes stored the settings, and a request sent with the address and token that Hermes then gives for the provider arrived with the key from the vault. The vendors were stand-ins in all of these runs.

### Connect one

An agent that has no key of its own yet can use the ones in your vault:

```bash
aquaman agents connect openclaw --preview   # what will change, and nothing is changed
aquaman agents connect openclaw             # also: hermes, claude-code, codex
```

OpenClaw and Hermes store the settings themselves and get a local token, not the key. Claude Code and Codex get a hook, and with it a project's keys for one command at a time. A key or an address you gave it yourself stays as it is. OpenClaw also installs aquaman's plugin and asks you what the plugin may do. In the Mac app this is the Connect button.

### Cut one off

```bash
aquaman agents                # the agents aquaman works with, and whether they can use your keys
aquaman agents off openclaw   # at once, also for requests under way
aquaman agents on openclaw    # asks you in a window
```

Each of the two has a local token of its own, so one can be cut off while the other goes on. The keys stay in your vault. An agent set up by an earlier version shares its token until you run its setup again (`aquaman openclaw setup`, `aquaman hermes setup`); while one agent is cut off, a shared token opens nothing. After you turn OpenClaw on again it can take a minute until it tries.

Claude Code and Codex get a key per command and by reference: `aquaman broker revoke aquaman://github/token` ends that.

## Look after them

`aquaman vault` shows what your vault holds, by name, with who each key is for and when it was used.

```bash
aquaman keys                  # what is in the vault for which project, and when it was last used
aquaman keys replace <id>     # type a new key from the vendor into a window; projects need no change
aquaman keys restore <id>     # write the key back into the file, as plain text
aquaman keys revoke <id>      # end a project's token at once; restore still puts the key back
```

`replace`, `restore` and `move` ask you in a window. All of them take `--json`; exit codes are 0 done, 1 not possible, 2 you said no, 3 nobody answered, 4 aquaman is not running. `aquaman keys --json` ends with 0 and says it in `daemon`.

A [request policy](app-through-proxy.md) for the service applies to moved keys as well, and every request is in `aquaman audit tail` under the project's name.

## More than one vault

`aquaman setup` chose your main vault. You can use others as well:

```bash
aquaman vault add bitwarden     # use it as well; keys aquaman stored there before are used again
aquaman vault use bitwarden     # store new keys there from now on
aquaman vault remove bitwarden  # stop using it; nothing in it is changed
```

`add` and `use` ask you in a window. Keys that are stored already stay where they are, and each key is read only from the vault it is in. In an added vault aquaman uses the keys it stored there itself. The main vault keeps aquaman's own records, so it stays. The Mac app has the same under Vaults.

## What leaves your machine

aquaman runs on your machine: no account, no server of ours, no usage statistics, no update check. It listens on a socket file that only your user can open and, if turned on, on `127.0.0.1`. Connections to the outside are:

- **Your apps' own requests**, sent on to the service each one is for, with that service's key. For a service that signs in first (Microsoft Teams, Feishu, Google Chat), that includes its sign-in address. `aquaman audit tail` lists them, and the Mac app shows the host of each under Activity.
- **Your vault, if it is a remote one.** HashiCorp Vault is asked over the network. 1Password, Bitwarden and Keeper are asked through their own command line tools, which sync with your account there. The Keychain, KeePassXC and the encrypted file need no connection.
- **Installing and updating**, which `npm`, Homebrew or your agent host's plugin command does when you run it.

You can check it: turn off your Wi-Fi and run `aquaman scan`. It finds the same keys.

A test in the repository ([`local-only.test.ts`](https://github.com/tech4242/aquaman/blob/main/test/compliance/local-only.test.ts)) keeps a list of the files with network code and who each one talks to, and fails when a file is added.

## Good to know

- **After an update** run `aquaman start` once: it replaces a daemon of the earlier version that is still running.
- **aquaman has to run.** While it does not, the app's requests fail to connect. `aquaman start` starts it, `aquaman service install` starts it at every login ([details](autostart.md)).
- **1Password through its desktop app** asks for Touch ID per terminal, so `aquaman start` does not start a background daemon on it. It prepares everything and tells you to run `aquaman daemon` in a terminal of your own.
- **macOS may ask** whether Node may open your Desktop, Documents or Downloads folder when a project there is moved. aquaman needs that to change the file.
- **Node from Homebrew and the Keychain:** Homebrew's Node is not signed by a fixed publisher, so after Homebrew upgrades it macOS asks again before it hands each stored key to it. "Always Allow" settles it until the next upgrade. Node from nodejs.org or nvm keeps its signature.
- **Keys in several files** are moved file by file. The scan lists every place it found one in.
