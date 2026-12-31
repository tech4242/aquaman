# Give a host its key from your vault with `aquaman get`

Several hosts can run a command and use what it prints as a key. `aquaman get <reference>` prints one value you approved, from your vault, and logs each read.

```bash
aquaman request aquaman://anthropic/api_key         # allow handing it out, in a dialog
aquaman get aquaman://anthropic/api_key | wc -c     # the bare value, no trailing newline
```

The host receives the key and holds it ([resolve](how-it-fits.md)), so this is not isolation from the host, and request policies do not apply. Where aquaman can keep the key out ([OpenClaw](openclaw.md), [Hermes](hermes.md)), use that instead.

- **The command finds the daemon through `HOME`** or `AQUAMAN_CONFIG_DIR`, and the daemon has to be [running](autostart.md).
- **A refusal prints nothing on stdout and exits 1**, with the reason and fix on stderr: a reference you did not approve, a stopped daemon, a locked vault.
- **At a terminal** it prints nothing without `--show`.
- **`aquaman broker revoke <ref>` stops the next read.** A host that already has the value keeps it until it asks again.

## Claude Code: `apiKeyHelper`

In `~/.claude/settings.json`:

```json
{
  "apiKeyHelper": "aquaman get aquaman://anthropic/api_key"
}
```

- Runs at start, after `CLAUDE_CODE_API_KEY_HELPER_TTL_MS`, and on a 401.
- For another home, add `"env": { "AQUAMAN_CONFIG_DIR": "/path/to/.aquaman" }`.
- **On failure** Claude Code shows aquaman's message and still sends the request with an empty key, three times.

## Codex: a provider's `auth` command

Codex refuses an auth command on its built-in `openai` provider, so define your own in `~/.codex/config.toml`:

```toml
model_provider = "my-api"

[model_providers.my-api]
name = "My API"
base_url = "https://llm.example.com/v1"
wire_api = "responses"

[model_providers.my-api.auth]
command = "aquaman"
args = ["get", "aquaman://openai/api_key"]
```

- Runs once per start and on a 401. `aquaman` and `node` have to be on Codex's `PATH`.
- **On failure** Codex first sends several requests without a key, then stops and shows aquaman's message.

## Hermes: `key_cmd` on a provider

In `~/.hermes/config.yaml`:

```yaml
providers:
  my-api:
    base_url: "https://llm.example.com/v1"
    transport: chat_completions
    default_model: my-model
    key_cmd: "aquaman get aquaman://openai/api_key"
```

- Runs about twice per chat.
- **On failure** Hermes sends no chat request and reports `key_cmd for provider ... exited 1`, without aquaman's message.
- Hermes's `secrets.command` expects `KEY=VALUE` lines instead; use aquaman's own [secret source](hermes.md#project-secrets) for project secrets.

## OpenClaw: an exec secrets provider

In `openclaw.json`:

```json
{
  "secrets": {
    "providers": {
      "aquaman_openai": {
        "source": "exec",
        "command": "/absolute/path/to/node",
        "args": ["/absolute/path/to/aquaman-proxy/dist/cli/index.js", "get", "aquaman://openai/api_key"],
        "passEnv": ["HOME"],
        "jsonOnly": false
      }
    }
  }
}
```

Refer to it with `"apiKey": { "source": "exec", "provider": "aquaman_openai", "id": "value" }`.

- **`command` must be a real file, not a symlink**, so give Node's own path and the CLI file. `npm root -g` prints the folder that holds `aquaman-proxy`.
- **`jsonOnly: false` and `passEnv` are both needed.** OpenClaw otherwise rejects the bare value and passes no `HOME`.
- **A running gateway keeps the value** it read at start, also after you revoke it.
- **On failure** OpenClaw sends nothing and reports the reference as unresolved, without aquaman's message.

## If you are an agent

The person approves each reference in the dialog `aquaman request <ref>` raises. Never run `aquaman get` yourself to read a value into the conversation.

All four were run on macOS with a stand-in API: Claude Code 2.1.332, Codex 0.172.0, Hermes 0.23.4 and OpenClaw 2026.11.10.
