# Move the keys out of your .env files

aquaman finds the API keys that lie in plain text on your machine and moves them into your vault. In a `.env` file that looks like this:

```diff
- OPENAI_API_KEY=sk-proj-Zq7L…
+ OPENAI_API_KEY=aqm_pt_4f1c…
+ OPENAI_BASE_URL=http://127.0.0.1:8585/openai/v1
```

**Before**, whatever opens the file has your key. **After**, it has a token that works only on this machine, only for this one service and only while aquaman runs. Your app sends its requests to aquaman, which swaps the token for the real key and passes them on. The app does not change and never holds the key.

**In the Mac app:** open **Keys**. It shows what it found, the lines before and after, and a button to move or restore each key.

**In a terminal:**

```bash
npm install -g aquaman-proxy aquaman-coder
aquaman scan                  # find them; reads only
aquaman start                 # start aquaman in the background
aquaman move .env --preview   # show the lines; changes nothing
aquaman move .env             # move the keys that can be moved
```

## Find them

`aquaman scan` looks through the `.env` files of your projects, your shell's start-up files and the settings of Claude Code, Codex, Grok Build, Antigravity, Copilot CLI, Claude Desktop, Hermes and OpenClaw. It changes nothing, sends nothing and prints at most a key's last four characters.

- `aquaman scan ~/code/shop` looks only there.
- `--chats` also reads the messages you typed to Claude Code, Codex, OpenClaw, `agy` and Copilot CLI.
- Folders named `build`, `dist`, `env`, `out`, `target`, `vendor` or `node_modules` are skipped.

| Group | What to do |
|---|---|
| Ready to move | `aquaman move` takes it; the project needs no change |
| After a small change to the code | The code names the vendor's address itself, or its library takes the address only in code (Stripe, for example). The scan prints a request to paste to your coding agent |
| In an agent's own settings | A key of Hermes or OpenClaw, with the command that moves it |
| Written in an AI chat | It is in that chat's history, so make a new key at the vendor and delete the old one |
| Stays where it is | With the reason: a database password, a key a container or a web page uses, one your shell sets as well |

## Move them

`aquaman move .env` opens a window that names each key and its project. After your yes, the key goes into your vault and is read back, then the line in the file is replaced and the address added below it. Comments and order stay. Restart the app if it is running.

- `aquaman move .env:OPENAI_API_KEY` moves one key, `aquaman move .` all that can be moved in this folder's `.env` files (not its subfolders), ten at most at a time.
- Keys for one service in the same folder share an address, so they move, and go back, together.
- Do not deploy the file: on a server the variable holds that platform's own secret, as before.

This works with the OpenAI, Anthropic, Google Gen AI and LangChain libraries for Node and Python, the Vercel AI SDK, Next.js 16 and Vite 8. Stripe and GitHub clients work after a one-line change.

## Look after them

```bash
aquaman keys                  # what is stored for which project, and when it was last used
aquaman keys replace <id>     # type a new key into a window; projects need no change
aquaman keys restore <id>     # write the key back into the file, as plain text
aquaman keys revoke <id>      # end a project's token at once
aquaman vault                 # everything your vault holds for aquaman, by name
```

`move`, `replace` and `restore` ask you in a window. On Linux that is your account password, after `sudo aquaman polkit install` once ([why](agent-setup.md#approvals-on-linux)). Exit codes: 0 done, 1 not possible, 2 you said no, 3 nobody answered, 4 aquaman is not running. All take `--json`.

[Request policies](configuration.md#request-policies) apply to moved keys, and every request is in `aquaman audit tail` under the project's name.

## Hermes and OpenClaw

```bash
aquaman move hermes           # its Anthropic and OpenAI keys
aquaman move openclaw         # the same, and the Telegram bot token
```

aquaman reads the agent's settings once and asks you in a window. The agent's own program then changes them (`hermes config set`, `openclaw config patch`). Both take `--profile <name>`.

- An address you set yourself is left alone, and so is its key.
- **OpenClaw** needs its plugin first, and keeps a backup of its settings that still holds the old key. The command names the file; delete it once everything works.
- **Hermes** has to be 0.21.4 or later.

### Connect one

An agent without a key of its own can use the ones in your vault. This is the Connect button in the Mac app:

```bash
aquaman agents connect openclaw --preview   # what will change
aquaman agents connect openclaw             # also: hermes, or a coding agent
```

### Cut one off

```bash
aquaman agents                # who can use your keys
aquaman agents off openclaw   # at once, also for requests under way
aquaman agents on openclaw    # asks you in a window
```

OpenClaw and Hermes each have a token of their own, so one goes on while the other is off. After you turn OpenClaw on again it can take a minute until it tries. Coding agents get keys by reference: `aquaman broker revoke aquaman://github/token` ends that.

## More than one vault

`aquaman setup` chose your main vault. You can use others as well, here or under Vaults in the Mac app:

```bash
aquaman vault add bitwarden     # use it as well
aquaman vault use bitwarden     # store new keys there from now on
aquaman vault remove bitwarden  # stop using it; nothing in it is changed
```

`add` and `use` ask you in a window. Stored keys stay where they are, and each is read only from the vault it is in. The main vault also keeps aquaman's own records, so it stays.

## Which 1Password vault or folder

New keys go to the place in your vault that the table below names. Choose another one here, or on the vault's page in the Mac app:

```bash
aquaman vault place                             # list them
aquaman vault place Work                        # new keys go there, stored ones move along
aquaman vault place Work --keep-stored          # stored keys stay, and keep working
aquaman vault place Team --create               # make it first (1Password, Bitwarden folders)
aquaman vault place Private --project shop      # only new keys of this project
aquaman vault move stripe/api_key Work          # one stored key
aquaman move .env:STRIPE_API_KEY --to 1password/Work
```

| Vault | The place is | At first |
|---|---|---|
| 1Password | a vault | `aquaman`, or `credentials.onePasswordVault` |
| Bitwarden | a folder | `aquaman`, or `credentials.bitwardenFolder` |
| Bitwarden organization | a collection | `credentials.bitwardenCollectionId` |
| Keeper | a folder | `credentials.keeperFolderUid` |
| HashiCorp Vault | a KV v2 secrets engine | `secret`, or `credentials.vaultMountPath` |

- You approve each change in a window. A key is checked at its new place before it is removed from the old one, and your projects and agents need no change.
- Anyone who can open a shared vault or folder can read the keys in it.
- aquaman's own records stay in the place the settings name. Do not change that setting afterwards: use `aquaman vault place`.
- If you move an item yourself in the vault's own app, aquaman no longer finds it. Put it back, then use `aquaman vault move`.
- To give a project no place of its own any more, give it the one all new keys go to: `aquaman vault place Work --project shop`.
- Items of your own that you [linked](1password.md#use-the-items-you-already-have) stay where you have them, in any of these places.

## Stop using aquaman

Put the keys back while aquaman still runs, because the files hold only tokens:

```bash
aquaman keys                 # what was moved, with its id
aquaman keys restore <id>    # writes the key back into the file; asks you in a window
aquaman agents               # who is connected; then: aquaman agents disconnect claude-code
aquaman service uninstall    # the login item, if you added it
aquaman stop
```

Then `brew uninstall aquaman-app aquaman` or `npm uninstall -g aquaman-proxy aquaman-coder`. Keys that are in your vault stay there.

## What leaves your machine

No account, no server of ours, no usage statistics, no update check. aquaman listens on a socket only your user can open and, if turned on, on `127.0.0.1`. It connects to:

- **The services your apps call**, with that service's key, and for Microsoft Teams, Feishu and Google Chat the address they sign in at. `aquaman audit tail` lists each request, as does Activity in the Mac app.
- **Your vault, if it is a remote one.** HashiCorp Vault over the network; 1Password, Bitwarden and Keeper through their own command line tools, which sync with your account.

Installing and updating is done by `npm`, Homebrew or your agent's plugin command when you run it. A test ([`local-only.test.ts`](https://github.com/tech4242/aquaman/blob/main/test/compliance/local-only.test.ts)) holds a list of the files with network code and fails when one is added.

**Check it yourself:** turn off your Wi-Fi and run `aquaman scan`. It finds the same keys.

## Good to know

- **aquaman has to run**, or the app's requests fail to connect. `aquaman start` starts it, `aquaman service install` does so [at every login](autostart.md). After an update run `aquaman start` once.
- **1Password's desktop app** asks for Touch ID per terminal, so run `aquaman daemon` in one of your own ([why](1password.md#how-often-1password-asks-you)).
- **macOS may ask** whether Node may open your Desktop, Documents or Downloads folder when a project there is moved.
- **Node from Homebrew:** after each upgrade of it, macOS asks again before it hands over a stored key. "Always Allow" settles it until the next one. Node from nodejs.org or nvm does not have this.
