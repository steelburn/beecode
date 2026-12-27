# Security policy

beeCode drives real applications on a user's desktop and holds their model credentials. The
design answers that with a deny-by-default permission model — see
[`docs/desktop-permissions.md`](docs/desktop-permissions.md) — and a few properties that
are worth stating plainly here.

## What the design assumes

* **The service is the only writer of credentials.** API keys and sign-in tokens live in
  `~/.beecode/secrets.json` and `~/.beecode/llm-logins.json`, written by the service, never
  read back into `config.json`, never sent to the renderer.
* **Every desktop action is authorized before it runs.** A tool the user has not left
  permitted is refused, not softened, and the refusal is written to the audit log.
* **The permission decision is in the service**, not in the UI, so a compromised renderer
  cannot widen it.
* **The HTTP transport binds loopback and requires a bearer token** generated per process
  (or pinned with `BEECODE_SERVICE_TOKEN`).
* **The renderer is sandboxed** with a narrow typed RPC proxy through `preload/`.

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private
[security advisory form](https://github.com/steelburn/beecode/security/advisories/new) — it
keeps the report, the discussion and the fix private until an advisory is published.

A useful report names the version (Settings → About), the platform, what you ran and what
you expected the permission model to do. A sample `audit.jsonl` entry is the most valuable
thing you can attach: it records the action, the decision and the reason.

## Scope

In scope: a permission decision that can be bypassed, a tool that runs before its approval,
a credential that reaches the renderer or a log, a remote page that escapes the internal
browser's policy, and anything that turns a loopback service request into code execution.

Out of scope: the consequences of a permission the user granted on purpose, and
vulnerabilities in a third-party model provider or MCP server once the user has connected
it.

## Supported versions

Fixes land on `main` and ship in the next release; only the newest release is supported.
