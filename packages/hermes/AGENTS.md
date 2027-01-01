# aquaman-hermes

A Python plugin for Hermes: a status command and a secret source. **Isolation is in the proxy; put none here.** The commands `aquaman hermes …` are in `packages/proxy/src/hermes/`.

Hermes builds its own HTTP client, so it is pointed at the loopback listener with variables it already reads: `ANTHROPIC_BASE_URL` (`<origin>/anthropic`), `OPENAI_BASE_URL` (`<origin>/openai/v1`), and the local token as the API key.

## Hermes owns its `.env`

aquaman neither writes nor reads it (`hermes/integration.ts`, `config-writer.ts`).

- Setup runs `hermes [-p <profile>] config set KEY VALUE` per setting and asks for each again. A setting is read with `config get <KEY> --raw`, only for names aquaman manages, with those names removed from the child's environment.
- **Each base URL is set before its key**: Hermes stores the key together with the address in force at that moment.
- A Hermes before 0.21.4 stores some settings elsewhere (`HERMES_CONFIG_SET_ENV_MIN`): nothing is run, and `aquaman hermes configure` prints what to add. A version that cannot be read is settled by `takesSettings()`.
- A real provider key is not replaced without `--replace-keys`.
- A managed `/etc/hermes/.env` beats everything; doctor finds it. Doctor also fails on an `.env` that others can read.
- `scan` and `take` (moving keys, on a person's command) are the only things that open the file.

## The plugin

- **Loopback only.** `_checked_origin()` is the one place an address becomes an origin, and `_open()` the one way out: no redirect, no proxy variable. An address that fails is an error, not a reason to try the next. Attacks: `tests/test_loopback_only.py`.
- **Secret source** (`secrets.aquaman.env`): `fetch()` never raises, prompts, or writes `os.environ`, and Hermes always starts. LLM provider keys are refused here and by the proxy; that rule is not negotiable. Read the environment through `_source_env()`.
- Every bound reference has to be approved with `aquaman request <ref>`.
- `tests/_hermes_conformance.py` is Hermes's own kit. CI runs it against the last PyPI build and the tag in `HERMES_REF`, the latter inside Hermes's locked environment.

## The catalog

The Hermes catalog pins one commit of this repository and installs `packages/hermes/aquaman_hermes` from it. It does not follow releases.

- Change that folder, its README included, only for a reason: a new pin is a reviewed pull request in their repository.
- `capabilities` in the entry and `plugin.yaml` have to match what the plugin registers.
- The plugin never installs the proxy, or fetches or replaces its own files.
- Public text starts with `hermes plugins install aquaman --enable`, then the proxy from npm. PyPI is named only for a Hermes without the catalog.
