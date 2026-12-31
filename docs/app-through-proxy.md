# Keep an API key out of the app a coding agent builds

By default aquaman sets a key as an environment variable for each command an agent runs, so the app it starts holds the key. Here the app holds a local token instead: it sends its requests to aquaman on your machine, which checks your [rules](configuration.md#request-policies), swaps the token for the real key and sends them on over HTTPS.

It works for any app that reads its API's address from the environment. For keys that are already in a `.env` file, see [move the keys](move-keys.md); for AWS, [its own page](aws.md).

## Set up

```bash
aquaman init --agent claude-code --no-hooks --loopback        # or: codex, grok-build, antigravity, copilot
aquaman request aquaman://stripe/secret_key --env STRIPE_SECRET_KEY --via-proxy STRIPE_API_BASE
aquaman-coder exec -- npm start
```

- `--loopback` turns on a listener on `127.0.0.1` (port 8585) that answers only requests with one of aquaman's tokens.
- `--via-proxy STRIPE_API_BASE` makes `STRIPE_API_BASE` the proxy's address (`http://127.0.0.1:8585/stripe`) and `STRIPE_SECRET_KEY` a token. The token is new after each daemon start, so restart a long-running app then.
- A reference bound only this way is not handed out: `aquaman get` refuses it. If you allowed it for direct use before, that still holds, and `aquaman request` says so: run `aquaman broker revoke <ref>`, then the request again. Binding the variable again without `--via-proxy` goes back to setting the value.

**In the app**, read the address from the environment and fall back to the vendor's. The same code then works in CI and production, where the variable is unset and the key comes from that platform's secrets.

## Clients

| Client | Address | Key |
|---|---|---|
| `@anthropic-ai/sdk`, `anthropic` (Python), Claude Agent SDK | `ANTHROPIC_BASE_URL` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_BASE_URL` | `OPENAI_API_KEY` |
| `@octokit/rest` | `baseUrl` option | `auth` option |
| `stripe` (JavaScript) | a fetch client that swaps the origin ([below](#a-worked-example-an-app-that-calls-four-apis)) | first constructor argument |
| `@slack/web-api` | `slackApiUrl` option | first constructor argument |
| `slack_sdk` (Python) | `base_url` argument | `token` argument |
| `fetch`, `requests`, `httpx` with basic auth | your own variable | the password, or the user name |

```bash
aquaman request aquaman://openai/api_key --env OPENAI_API_KEY --via-proxy OPENAI_BASE_URL    # ends in /openai/v1
aquaman request aquaman://github/token   --env GITHUB_TOKEN   --via-proxy GITHUB_API_URL
```

```js
const openai = new OpenAI();   // reads both variables itself
const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN, baseUrl: process.env.GITHUB_API_URL ?? 'https://api.github.com' });
```

```python
slack = WebClient(
    token=os.environ["SLACK_BOT_TOKEN"],
    base_url=os.environ.get("SLACK_API_URL", "https://slack.com/api/"),
)
```

aquaman adds `/v1` to the address for OpenAI and `/api` for Slack; `--base-path` sets it for anything else. If you give the Claude Agent SDK its own `env`, include both variables.

Every client in the table except the Agent SDK is run in aquaman's tests as its own process, with a server in place of the vendor that checks it received the real key and never the token. The Agent SDK was run by hand (0.3.327).

## Which services can be routed

| How the key is sent | Built in |
|---|---|
| In a header | `anthropic`, `openai`, `gemini`, `github`, `xai`, `mistral`, `huggingface`, `cloudflare-ai`, `elevenlabs`, `stripe`, `slack`, `discord`, `matrix`, `mattermost`, `line`, `telnyx`, `zalo` |
| Basic auth | `twilio`, `nextcloud`, `bluebubbles` |
| Signed by the proxy | [`aws`](aws.md) |

`aquaman services list` shows the key names. The reference has to name the key the proxy sends (`stripe/secret_key`, `slack/bot_token`); `aquaman request` checks this before anyone is asked. Telegram, MS Teams, Feishu, Google Chat, Nostr and Tlon cannot be routed this way. For your own Matrix, Mattermost, Nextcloud or BlueBubbles server, add an entry under a name of its own, as below.

## Your own service

Any other HTTP API that takes a header or basic auth is an entry in `~/.aquaman/services.yaml`:

```yaml
services:
  - name: linear
    upstream: https://api.linear.app
    authHeader: Authorization
    authPrefix: ""                          # "Bearer " for bearer tokens; empty for a bare key
    credentialKey: api_key
  - name: zendesk
    upstream: https://yourcompany.zendesk.com
    authMode: basic
    authHeader: Authorization
    credentialKey: email                    # the user name: you@yourcompany.com/token
    additionalCredentialKeys: [api_token]   # the password: the API token
```

| Field | Meaning |
|---|---|
| `name` | Lowercase letters, digits, `.`, `_`, `-`. The service part of references and the first part of the proxy's path. Not a built-in name |
| `upstream` | Scheme, host and port. The path the app sends is the path the API receives |
| `authMode` | `header` (the default) or `basic` |
| `authHeader` | Required. For `basic`, `Authorization` |
| `authPrefix` | Text before the key in a header |
| `credentialKey` | The vault key that is sent; for `basic`, the user name |
| `additionalCredentialKeys` | For `basic`, a list whose first entry is the password |

```bash
aquaman services validate            # check the file
aquaman services approve linear      # a dialog shows where its key will be sent
```

- **You approve each service once**, because a file on disk is not proof of a person. If its address or keys change, it is refused until you approve it again. `aquaman services list --custom --approvals` shows where each stands and `revoke` takes one back.
- **Basic auth:** both halves have to be in the vault. Route one, usually the password, and add the other with `aquaman credentials add zendesk email`. The proxy builds the header from the two stored values and ignores the user name the app sends.
- **Names on 1Password and systemd-creds:** a name that would read a built-in service's item, such as `openai-eu` on 1Password, is refused (`service_item_collision`).
- Restart the daemon after editing the file.

## A worked example: an app that calls four APIs

A support agent that asks Claude, reads customers from Stripe, posts to Slack and reads tickets from Zendesk. With the `zendesk` entry above in place:

```bash
aquaman init --agent claude-code --no-hooks --loopback

aquaman request aquaman://anthropic/api_key  --env ANTHROPIC_API_KEY --via-proxy ANTHROPIC_BASE_URL
aquaman request aquaman://stripe/secret_key  --env STRIPE_SECRET_KEY --via-proxy STRIPE_API_BASE
aquaman request aquaman://slack/bot_token    --env SLACK_BOT_TOKEN   --via-proxy SLACK_API_URL
aquaman request aquaman://zendesk/api_token  --env ZENDESK_API_TOKEN --via-proxy ZENDESK_API_URL
aquaman credentials add zendesk email
aquaman services approve zendesk

aquaman-coder exec -- node support-agent.mjs
```

`ZENDESK_EMAIL` is an ordinary setting of the app. Stripe read-only, in `~/.aquaman/config.yaml` (restart the daemon afterwards):

```yaml
policy:
  stripe:
    defaultAction: deny
    rules:
      - { method: GET, path: "/v1/**", action: allow }
```

The app. All four "keys" in its environment are the same local token:

```js
import Anthropic from '@anthropic-ai/sdk';
import Stripe from 'stripe';
import { WebClient } from '@slack/web-api';

// Anthropic: the SDK reads ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY from the environment
const anthropic = new Anthropic();

// Stripe: its SDK takes a host but not a path, so hand it a fetch that swaps the origin
const base = process.env.STRIPE_API_BASE;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, base
  ? { httpClient: Stripe.createFetchHttpClient((url, init) => fetch(String(url).replace('https://api.stripe.com', base), init)) }
  : {});

// Slack: the base URL is the slackApiUrl option; unset, the client uses https://slack.com/api/
const slack = new WebClient(process.env.SLACK_BOT_TOKEN, { slackApiUrl: process.env.SLACK_API_URL });

// Zendesk: basic auth, "{email}/token" as the user name and the API token as the password
const zendesk = process.env.ZENDESK_API_URL ?? 'https://yourcompany.zendesk.com';
const zendeskAuth = Buffer.from(`${process.env.ZENDESK_EMAIL}/token:${process.env.ZENDESK_API_TOKEN}`).toString('base64');

const tickets = await (await fetch(`${zendesk}/api/v2/tickets.json`, { headers: { Authorization: `Basic ${zendeskAuth}` } })).json();
const customers = await stripe.customers.list({ limit: 3 });        // allowed: a GET
const reply = await anthropic.messages.create({
  model: 'claude-opus-5-5',
  max_tokens: 1024,
  messages: [{ role: 'user', content: `Draft a reply to ticket ${tickets.tickets[0].id} for ${customers.data.length} customers.` }],
});
const posted = await slack.chat.postMessage({ channel: 'C0SUPPORT', text: reply.content[0].text });

let refund;
try {
  await stripe.refunds.create({ charge: 'ch_1' }, { maxNetworkRetries: 0 });
  refund = 'sent';
} catch (err) {
  refund = `refused with ${err.statusCode}`;                         // 403 from the proxy; Stripe never sees it
}
```

## Good to know

- The token forwards requests to the services you routed, within your rules. No endpoint gives a key for it, and it is useless off your machine.
- A request that carries one of aquaman's tokens in its URL or body is refused, so it does not reach the vendor by accident.
- A client that cannot be given an address cannot be routed. Bind that key without `--via-proxy`.
- No certificate is added to your machine: the app talks plain HTTP to a local address, and aquaman makes the HTTPS call.
- Each request is in `aquaman audit tail`.
