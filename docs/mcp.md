# Credentials for MCP servers

An MCP server's token usually sits in `.mcp.json`, a file in the repository that the agent can read. This page keeps it in your vault.

| The server | What to use |
|---|---|
| Remote, with OAuth sign-in | The host's own sign-in, `/mcp` in Claude Code. aquaman is not needed |
| Remote, with a fixed token in a header | [`headersHelper`](#a-remote-server-that-takes-a-token-in-a-header) with `aquaman get` |
| Local (stdio) | [`aquaman-coder exec`](#a-stdio-server-under-aquaman-coder-exec) around it |
| Local, and it lets you set the API's address | The same, [with `--via-proxy`](#keeping-the-key-out-of-the-server---via-proxy): the server never holds the key |

## A stdio server under `aquaman-coder exec`

Put the wrapper in front of the server's own command:

```json
{
  "mcpServers": {
    "github-tools": {
      "command": "aquaman-coder",
      "args": ["exec", "--", "node", "./mcp/server.js"]
    }
  }
}
```

Register the project and bind the variable, once:

```bash
aquaman init --agent claude-code --no-hooks
aquaman request aquaman://github/token --env GITHUB_TOKEN
```

- The server gets the variables bound in the project whose folder it is started in. Claude Code starts it in the project folder.
- **Replies are redacted:** a value `exec` injected reaches the host as `[REDACTED:injected-value]`.
- If no key can be handed out, the server is not started and the reason is on its stderr.
- The token is read at start. After you replace it, reconnect the server (`/mcp`).

### Keeping the key out of the server: `--via-proxy`

If the server reads its API's address from a variable, bind the token through the proxy. The server then holds a local token, and the proxy adds the real key to each request:

```bash
aquaman init --agent claude-code --no-hooks --loopback
aquaman request aquaman://github/token --env GITHUB_TOKEN --via-proxy GITHUB_API_URL
```

`GITHUB_API_URL` is whatever variable your server reads. The `.mcp.json` entry stays the same. The local token is new after each daemon start, so reconnect the server then. Details: [route an app through the proxy](app-through-proxy.md).

## A stdio server that should get one token only

`exec` sets every variable of the project. To give a server just its own, let a shell read the token and then become the server:

```json
{
  "mcpServers": {
    "github-tools": {
      "command": "/bin/sh",
      "args": ["-c", "GITHUB_TOKEN=\"$(aquaman get aquaman://github/token)\" || exit 1; export GITHUB_TOKEN; exec node ./mcp/server.js"]
    }
  }
}
```

- Start the daemon and approve the reference first: `aquaman init --agent claude-code --no-hooks`, then `aquaman request aquaman://github/token`.
- Keep `|| exit 1`, or the server starts with an empty token when aquaman cannot hand it out, and keep `exec`, so nothing sits between the host and the server.
- Replies are not redacted this way.
- `aquaman` has to be on the `PATH` the host uses; otherwise write absolute paths for `node` and `aquaman`.

## A remote server that takes a token in a header

Claude Code can run a command on each connection and send the headers it prints. Store and approve the token (the names are yours to choose):

```bash
aquaman init --agent claude-code --no-hooks   # starts the daemon
aquaman credentials add acme-mcp token        # asks for the value, hidden
aquaman request aquaman://acme-mcp/token      # allow handing it out, in a dialog
```

A script, for example `~/bin/mcp-acme-headers.sh`, made executable:

```sh
#!/bin/sh
# Prints the request headers for one MCP server as JSON. The token comes from aquaman.
token="$(aquaman get aquaman://acme-mcp/token)" || exit 1
printf '{"Authorization": "Bearer %s"}' "$token"
```

And the server entry, with the script's absolute path:

```json
{
  "mcpServers": {
    "acme": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headersHelper": "/Users/you/bin/mcp-acme-headers.sh"
    }
  }
}
```

- The token is in the script's process and Claude Code's, which sends it. It is not in `.mcp.json`, your shell or the conversation.
- Claude Code allows the script 10 seconds ([its documentation](https://code.claude.com/docs/en/mcp)). If your vault asks you to unlock first, reconnect from `/mcp`.
- A token that contains `"` or `\` would need escaping; `printf` does not do it.
- `headersHelper` is a Claude Code setting.

The forms on this page were run in Claude Code 2.1.327 and 2.1.330 with stand-in servers. Each connection or start is an entry in `aquaman audit tail`.

## If you are an agent

- If the server offers OAuth, tell the person to sign in from the host.
- Never ask for the token in the conversation or write it into `.mcp.json`: use `aquaman request` ([contract](agent-setup.md)).
- Say what you will change in `.mcp.json` first, and that the server has to be reconnected afterwards.
- The daemon has to run when the server starts; after a reboot it is gone unless it [starts at login](autostart.md).
