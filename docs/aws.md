# Call AWS without giving the app your AWS keys

An AWS client signs every request with the secret access key, so the key normally sits in the program. Here the program signs with a local token and a placeholder, and aquaman's proxy signs again with the keys from your vault.

This is the AWS form of [routing an app through the proxy](app-through-proxy.md).

## Set up

In your own terminal (the values are typed hidden):

```bash
aquaman credentials add aws access_key_id
aquaman credentials add aws secret_access_key
aquaman credentials add aws session_token        # only for temporary credentials
```

In the project:

```bash
aquaman init --agent claude-code --no-hooks --loopback        # or: codex, grok-build, antigravity, copilot
aquaman request aquaman://aws/access_key_id --env AWS_ACCESS_KEY_ID --via-proxy AWS_ENDPOINT_URL
aquaman-coder exec -- node app.mjs
```

The command then has these variables, and `aquaman get` is refused for both keys:

| Variable | Value |
|---|---|
| `AWS_ACCESS_KEY_ID` | a token (`aqm_rt_...`) only this machine's proxy accepts |
| `AWS_SECRET_ACCESS_KEY` | `aquaman-proxy-signs-with-the-stored-key`, a placeholder |
| `AWS_ENDPOINT_URL` | `http://127.0.0.1:8585/aws` |
| `AWS_ENDPOINT_URL_IAM` | `http://127.0.0.1:8585/aws/_global` |
| `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` | `http://127.0.0.1:8585/aws/_host/bedrock-runtime` |

The program needs no change if its AWS client reads [these variables](https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html). The region stays the program's own setting.

**Bedrock Runtime in JavaScript** uses HTTP/2 by default and the listener speaks HTTP/1.1: `new BedrockRuntimeClient({ requestHandler: new NodeHttpHandler() })`, from `@smithy/node-http-handler`.

## Which host a request goes to

The proxy builds the host itself, always under `amazonaws.com`, from the region and service in the request's signature:

| Endpoint | Host | For |
|---|---|---|
| `.../aws` | `<service>.<region>.amazonaws.com` | `s3`, `dynamodb`, `sqs` and others named after the service |
| `.../aws/_host/<prefix>` | `<prefix>.<region>.amazonaws.com` | A host named differently from the service it signs for |
| `.../aws/_global` | `<service>.amazonaws.com`, signed for `us-east-1` | One endpoint for all regions, such as IAM |

For another service that needs the second or third form, set [its own endpoint variable](https://docs.aws.amazon.com/sdkref/latest/guide/ss-endpoints-table.html). S3 is addressed path-style (`/bucket/key`); a bucket's own host name cannot be reached.

## Limit what the keys can do

[Request policies](configuration.md#request-policies) get two more fields for AWS:

```yaml
policy:
  aws:
    defaultAction: deny
    rules:
      - { method: GET, path: "/reports/**", action: allow, awsService: s3 }
      - { method: POST, path: "/", action: allow, awsService: dynamodb, awsActions: [GetItem, Query] }
      - { method: DELETE, path: "/reports-archive/**", action: deny }
```

- **`awsService`** is the signing name (`s3`, `dynamodb`, `sts`, `bedrock`). An allow rule needs it; a deny rule without it covers every service.
- **`awsActions`** lists actions, `"*"` for all. An allow rule covers a request that names an action only if it lists it; a deny rule without the field covers every action.
- **S3 copy and multi-object delete** are checked object by object: the source of a copy as a `GET`, each deleted key as a `DELETE`. One the proxy cannot read with certainty is refused.
- Leave `methodInBody` off for `aws`.
- Try a rule: `aquaman policy test aws POST / --aws-service dynamodb --aws-action GetItem`.

## What is refused

The proxy drops the program's signature and signs the host, date, body and every `x-amz-*` header itself. What it cannot sign completely it refuses, with a `code` and a `fix`:

| Request | Status | `code` |
|---|---|---|
| A body sent as signed chunks | 400 | `sigv4_streaming_unsupported` |
| A presigned URL, or a session token in the query | 400 | `sigv4_presigned_unsupported` |
| SigV4A (multi-Region access points) | 400 | `sigv4a_unsupported` |
| A body over 16 MiB that is not an unsigned S3 upload | 413 | `sigv4_body_too_large` |
| More than 8 bodies waiting to be hashed | 503 | `sigv4_busy` |
| A body that takes over 60 seconds to arrive | 408 | `sigv4_body_timeout` |
| A `+` in the query | 400 | `sigv4_query_ambiguous` |
| A doubled slash in the path | 400 | `sigv4_path_unsupported` |
| A region under another suffix (`cn-north-1`) | 400 | `sigv4_partition_unsupported` |
| A local token or the placeholder in the URL | 400 | `sigv4_local_token_in_url` |

S3 uploads the SDK sends as a stream (`UNSIGNED-PAYLOAD`) have no size limit. For work that needs one of the above, bind the keys without `--via-proxy`; the command then holds them.

## Good to know

- Requests are signed within your policy and the stored keys' IAM permissions.
- A stored session token is used until you replace it; the proxy does not renew it.
- In CI and production leave the endpoint variables unset.
- **What was run:** the signer against ten cases of AWS's published Signature Version 4 test suite, and an app using the AWS SDK for JavaScript v3 (S3, DynamoDB, IAM, Bedrock Runtime) through a real proxy, with a local server in place of AWS that checks every signature.
