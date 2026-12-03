# Keeper secrets for Codex and Claude Code, without Keeper Secrets Manager

Your tokens stay in the Keeper vault your company already uses. aquaman reads them through Keeper Commander, Keeper's own command-line client. It does not use Keeper Secrets Manager, so that add-on is not needed. When a command your coding agent runs needs a token, aquaman sets it for that command only and removes it from the output. Nothing is exported in your shell profile and nothing is pasted into the chat.

## Set up

Once, in your own terminal:

```bash
pip install keepercommander
keeper shell                                    # log in, then run: this-device register
                                                #                   this-device persistent-login on
```

Create a folder in Keeper for the records aquaman stores itself, and give aquaman its UID (`keeper get "<folder name>" --format json` shows it):

```bash
npm install -g aquaman-proxy aquaman-coder
export AQUAMAN_KEEPER_FOLDER_UID=<folder UID>
aquaman setup --backend keeper                  # saves the folder UID in aquaman's config; press Enter to skip the provider keys
```

Then, in the project:

```bash
cd ~/code/my-app
aquaman init --agent codex --no-hooks           # or: --agent claude-code
```

`init` starts the aquaman daemon, registers the directory as a project and installs a skill that tells the agent how to use it. The agent then runs commands that need a token as `aquaman-coder exec -- <command>`.

**Codex only:** its sandbox has to be allowed to reach the daemon. [The setting is in the Codex guide](codex.md#set-up).

The Keeper backend needs aquaman 0.16.0 or later.

## Use the records you already have

Point a reference at each record, and name the variable your tests read. Requires aquaman 0.19.0 or later.

```bash
aquaman request aquaman://github/token      --env GITHUB_TOKEN      --from 'keeper://<record UID>/password'
aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --from 'keeper://<record UID>/password'

aquaman-coder exec -- npm test
```

- **Each `request` opens an approval dialog** that names the reference and the Keeper record. You allow it; nothing is typed. aquaman reads the record only after you agree.
- **The locator is `keeper://<record UID>/<field>`.** A record is addressed by its UID, not its title. The field defaults to `password`.
- **aquaman only reads a linked record.** It never changes or deletes it. `aquaman credentials unlink github/token` removes the link and leaves the record as it was.
- **You or the agent can run these.** The agent gets the reference, never the value. It should use a locator only if you gave it one, because the dialog shows you exactly what it wrote.

A token that is not in Keeper yet: leave out `--from`, and the dialog asks you to type it. aquaman stores it as a record titled `aquaman::<service>::<key>` in the folder you named.

## Good to know

- **Values are cached in the daemon's memory for 15 minutes** by default. Each Commander run logs in and syncs the vault, so without the cache every command would wait for that. `credentials.cacheTtlSeconds: 0` in `~/.aquaman/config.yaml` turns it off.
- **If the persistent login has lapsed,** a read fails with Commander's message and the fix: run `keeper shell`, log in, and turn `this-device persistent-login on` again. aquaman runs Commander with its input closed, so a lapsed login fails at once and does not wait for a prompt.
- **Each read is logged** on your machine: `aquaman audit tail`.
- **The command holds the real token while it runs.** The agent, the transcript and your repository do not. To keep a key out of the program as well, route the program through aquaman's proxy: [Keep an API key out of the app your agent builds](app-through-proxy.md).
- **After a reboot** the daemon is gone unless you installed the login item: [Start the aquaman daemon at login](autostart.md).
- **What was run:** the Keeper backend and linked reads were written against the source of Keeper Commander 18.1.5 and are tested against a stand-in for it, not against a live Keeper account.

## If you are an agent

- **Hand the Keeper setup to the person.** `keeper shell` asks for their login and `aquaman setup` asks questions. Give them the commands above.
- **Never ask for a token in the conversation.** Run `aquaman request <ref> --env NAME`, with `--from 'keeper://...'` only when the person gave you the record UID. Do not guess one.
- **Run commands that need a token** as `aquaman-coder exec -- <command>`. A value shown as `[REDACTED:injected-value]` is set; do not try to print it.
- The full contract, with statuses and exit codes: [agent setup](agent-setup.md).

More: [Codex guide](codex.md) · [Claude Code guide](claude-code.md) · [main README](../README.md)
