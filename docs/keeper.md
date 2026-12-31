# Keeper secrets for Codex and Claude Code, without Keeper Secrets Manager

Your tokens stay in your Keeper vault. aquaman reads them through Keeper Commander, Keeper's own command-line client, so the Secrets Manager add-on is not needed. When a command needs a token, aquaman sets it for that command only and removes it from the output.

## Set up

Once, in your own terminal:

```bash
pip install keepercommander
keeper shell                                    # log in, then: this-device register
                                                #              this-device persistent-login on
```

Create a folder in Keeper for the records aquaman stores itself. `keeper get "<folder name>" --format json` shows its UID:

```bash
npm install -g aquaman-proxy aquaman-coder
export AQUAMAN_KEEPER_FOLDER_UID=<folder UID>
aquaman setup --backend keeper                  # saves the UID in aquaman's config

cd ~/code/my-app
aquaman init --agent codex --no-hooks           # or: claude-code, grok-build, antigravity, copilot
```

`init` starts the daemon, registers the folder and installs a skill for the agent, which then runs commands that need a token as `aquaman-coder exec -- <command>`. Codex also needs [its sandbox opened](codex.md#set-up).

## Use the records you already have

```bash
aquaman request aquaman://github/token      --env GITHUB_TOKEN      --from 'keeper://<record UID>/password'
aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --from 'keeper://<record UID>/password'

aquaman-coder exec -- npm test
```

- Each `request` opens a dialog that names the record. You allow it and type nothing.
- A record is addressed by its UID, not its title. The field defaults to `password`.
- aquaman only reads a linked record. `aquaman credentials unlink github/token` removes the link.
- Without `--from` you type a new token, and aquaman stores it as `aquaman::<service>::<key>` in your folder.

## Good to know

- **Values are cached for 15 minutes** in the daemon's memory, because each Commander run logs in and syncs. `credentials.cacheTtlSeconds: 0` turns it off.
- **If the persistent login has lapsed**, a read fails with Commander's message: run `keeper shell`, log in and turn `this-device persistent-login on` again.
- Each read is logged on your machine: `aquaman audit tail`.
- The command holds the real token while it runs; the agent, the transcript and your repository do not. To keep it out of the program as well, [route it through the proxy](app-through-proxy.md).
- After a reboot, [start the daemon again](autostart.md).
- Agents: use `--from` only with a record UID the person gave you. [The contract](agent-setup.md).
