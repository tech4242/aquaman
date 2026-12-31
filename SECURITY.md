# Security Policy

How to report a vulnerability in aquaman, what is in scope, and which versions get fixes. Security reports get priority over everything else.

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private reporting: **[Report a vulnerability](https://github.com/tech4242/aquaman/security/advisories/new)**.

You get an acknowledgement within **7 days**. For a confirmed vulnerability the fix and the release ship together, followed by an advisory that credits you, unless you prefer otherwise. There is no bug bounty.

## Supported versions

| Version | Supported |
|---|---|
| Latest release (all packages) | ✅ |
| Anything older | ❌ Upgrade first |

The packages are released together; a fix bumps all of them.

## Scope

**In scope:** anything that breaks what aquaman promises.

- A credential reaching the agent's process, transcript or environment outside the documented flow
- A way past the request policies, the local tokens or the file permissions
- A change to the audit log that `aquaman audit verify` does not detect, within what it is [documented to detect](docs/compliance/nist-800-53.md#the-audit-logs-anchor)
- A way to read, move or redirect the audit anchor through aquaman, or to hand out a reference, send a key to a service from `services.yaml`, move or restore a key, link a vault item or install the login item without a person's approval
- A credential value handed out without an audit entry
- Vulnerabilities in the packages, the Mac app, their published artifacts or the release pipeline

**Out of scope:**

- The vaults and the agents themselves: report those to their makers
- Prompt injection as such. aquaman prevents a credential from leaking, not from being used: the agent uses it through the proxy by design, and request policies limit what it can do. A bypass of the policies is in scope
- Software running as the same user on the machine
- Redaction misses for secrets aquaman did not inject

## Where the design is documented

- [How aquaman fits together](docs/how-it-fits.md) and [configuration](docs/configuration.md)
- [`docs/compliance/`](docs/compliance/): mappings to MITRE ATLAS, NIST SP 800-53, OWASP and BSI TR-02102-1, each claim with a test you can run (`npx vitest run test/compliance/`)

If this file and those disagree, those win. Please report the discrepancy.
