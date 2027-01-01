# MITRE ATLAS Mapping

The **MITRE ATLAS v5.4.0** techniques aquaman addresses, with the feature and the test for each. ATLAS is a catalog, not a conformance program, so this is not a certification.

| Technique | aquaman's mitigation | Test |
|---|---|---|
| **AML.T0055** Unsecured Credentials | Credentials are in a vault. On the proxy path the agent holds an address and a local token; the proxy removes what the client sent and adds the real key on the way out. A redactor catches secrets in tool output | [`t0055-unsecured-credentials`](../../test/compliance/atlas/t0055-unsecured-credentials.test.ts), [`loopback-listener`](../../test/compliance/loopback-listener.test.ts) |
| **AML.T0012** Valid Accounts | Method and path rules block privileged endpoints before a credential is added, and the log records each denial | [`t0012-valid-accounts`](../../test/compliance/atlas/t0012-valid-accounts.test.ts) |
| **AML.T0062** Exfiltration via AI Agent Tool Invocation | The same rules and log. The OpenClaw plugin removes preset `Authorization` and `X-API-Key` headers; the proxy drops `Authorization` and the service's own auth header | [`t0062-exfiltration-via-tool`](../../test/compliance/atlas/t0062-exfiltration-via-tool.test.ts), [`cov-plugin-units`](../../test/unit/cov-plugin-units.test.ts) |
| **AML.T0090** OS Credential Dumping | On the proxy path the key is in another process, reached over a `0600` Unix socket or a token-gated listener. On the coding-agent path it is set for one command | [`t0090-os-credential-dumping`](../../test/compliance/atlas/t0090-os-credential-dumping.test.ts), [`loopback-listener`](../../test/compliance/loopback-listener.test.ts) |
| **AML.T0098** AI Agent Tool Credential Harvesting | In layers: the key is not in the agent process (proxy path); it is set for one command instead of exported (coding agents); the redactor removes injected values and known secret shapes from output. The Hermes status tool never shows a token or key | [`t0098-credential-harvesting`](../../test/compliance/atlas/t0098-credential-harvesting.test.ts), [`test_compliance.py`](../../packages/hermes/tests/test_compliance.py) |

## Scope

- aquaman protects credentials from the agent and from apps routed through it. Software running as the same user on the machine is outside what it protects against.
- The rules are yours: `aquaman doctor` checks their form, not their intent.
- The redactor finds injected values also in base64, hexadecimal, percent-encoded and with colour codes inside. Isolation is the main mitigation; redaction is defense in depth.
- The daemon caches values of slow vaults in its own memory for 15 minutes. What an agent process can reach does not change ([`cache-residency`](../../test/compliance/cache-residency.test.ts)).

A machine-readable report: `npx vitest run test/compliance/atlas/ --reporter=json`. The matrix: https://atlas.mitre.org/
