# Agentic AI Security Guidance

How aquaman relates to 2026 guidance on agentic AI security. None of these has a conformance program, so nothing here is a certification. The OWASP section links each claim to a test; the CISA and CSA sections are alignment narratives.

## OWASP Top 10 for Agentic Applications 2026 and Top 10 for LLM Applications 2025

> Sources: [OWASP Top 10 for Agentic Applications for 2026](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/) (Version 2026, December 2025) and [OWASP Top 10 for LLM Applications 2025](https://genai.owasp.org/llm-top-10/).

Only the categories aquaman makes a claim under are listed. Each claim names the test that tries to break it; a row marked *aligned* has no test of its own. Prompt injection and goal hijack (LLM01, ASI01) are not controls aquaman has: it limits what a hijacked agent can obtain.

| Category | What aquaman claims | Test |
|---|---|---|
| **ASI02** Tool Misuse and Exploitation, **LLM06:2025** Excessive Agency | A credential request never returns a value and never replaces a stored one; one dialog at a time and at most six in ten minutes; a declined reference is not asked about again for ten minutes; requests are accepted on the Unix socket only. The agents' hooks approve nothing, except Codex's, which has to answer `allow` for a command it rewrites. A deny rule in request policy is checked against every reading of the path and the method the proxy knows an upstream might apply. | [`credential-request.test.ts`](../../test/compliance/credential-request.test.ts), [`coder-hosts.test.ts`](../../test/unit/coder-hosts.test.ts), [`policy-evasion.test.ts`](../../test/compliance/policy-evasion.test.ts) (one row per spelling) |
| **ASI03** Identity and Privilege Abuse | The broker hands out only references that are declared and that a person approved, checked before the vault; OpenClaw-hosted proxies hand out none; LLM provider keys are never materialized over loopback. A routed program's token forwards requests to routed services and is refused by every broker endpoint. | [`broker-scope.test.ts`](../../test/compliance/broker-scope.test.ts), [`ref-approval.test.ts`](../../test/compliance/ref-approval.test.ts), [`service-approval.test.ts`](../../test/compliance/service-approval.test.ts), [`app-route.test.ts`](../../test/compliance/app-route.test.ts), [`app-route-sigv4.test.ts`](../../test/compliance/app-route-sigv4.test.ts) |
| **ASI04** Agentic Supply Chain Vulnerabilities, **LLM03:2025** Supply Chain | Packages cross-pin each other exactly; the KeePassXC and gRPC dependencies are optional peers, loaded only when used; the OpenClaw gateway is not in the lockfile. Releases are published from CI with provenance. Credentials are never written into `~/.claude/settings.json` or agent config (only the hook command and, on macOS, the socket's path are), so a config-stealing package finds no secrets there. | [`packaging-posture.test.ts`](../../test/unit/packaging-posture.test.ts) for the dependency claims; the rest *aligned* |
| **ASI09** Human-Agent Trust Exploitation | The credential dialog says what the caller can obtain once the person agrees: after an ordinary request the value is handed to commands, and the dialog says so; after a routed request the broker refuses the reference, and the dialog says the app gets a token and not the key. Caller-supplied text is one bounded line after aquaman's own sentences and cannot change them. | [`asi09-human-in-the-loop.test.ts`](../../test/compliance/owasp-agentic/asi09-human-in-the-loop.test.ts) |
| **LLM02:2025** Sensitive Information Disclosure | On the proxy paths the program holds a placeholder or a local token and never the key. On the coding-agent path the command holds the value and its output is redacted: the injected value in the form it was given, in the shapes ordinary tools print it in, and split across chunks. | [`llm02-output-redaction.test.ts`](../../test/compliance/owasp-agentic/llm02-output-redaction.test.ts), [`loopback-listener.test.ts`](../../test/compliance/loopback-listener.test.ts), [`app-route.test.ts`](../../test/compliance/app-route.test.ts) |

## CISA, NSA and Five Eyes: "Careful Adoption of Agentic AI Services"

[Joint guidance](https://media.defense.gov/2026/Apr/30/2003922823/-1/-1/0/CAREFUL%20ADOPTION%20OF%20AGENTIC%20AI%20SERVICES_FINAL.PDF), 30 April 2026.

| Theme | aquaman |
|---|---|
| **Incremental deployment** | An adapter per agent, added to a setup you already have. `aquaman doctor` checks it |
| **Governance, monitoring** | A log entry for every use, denial and hand-out; no value is handed out without one. `aquaman audit tail` shows them |
| **Supply chain** | Packages pin each other exactly and are published from CI with provenance |
| **Attack surface** | Credentials are in a separate process, reached over a Unix socket or a token-gated listener on loopback; nothing another machine can reach |
| **Privilege creep** | A credential is set for one command. Each project sees only the credentials bound to it |
| **Event records** | `aquaman audit verify` detects altered, inserted and deleted entries and a log that was cut short or replaced ([exactly what](nist-800-53.md#the-audit-logs-anchor)) |

## CSA MAESTRO

The Cloud Security Alliance's [seven-layer threat model](https://github.com/CloudSecurityAlliance/MAESTRO) for agentic systems.

| Layer | aquaman |
|---|---|
| **L2** Data Operations | Vaults and the output redactor |
| **L3** Agent Framework | Credential headers an agent's SDK presets are removed before routing |
| **L4** Deployment Infrastructure | A Unix socket by default, an opt-in token-gated loopback listener |
| **L5** Evaluation and Observability | The hash-chained log; the tests in `test/compliance/` |
| **L6** Security and Compliance | These mappings |
| **L7** Agent Ecosystem | One vault and one log across every supported agent |

## NIST CAISI: AI Agent Standards Initiative

[Announced in February 2026](https://www.nist.gov/caisi/ai-agent-standards-initiative). Its SP 800-53 overlays for AI systems were still in development on 2026-06-16; there was nothing to map to yet.
