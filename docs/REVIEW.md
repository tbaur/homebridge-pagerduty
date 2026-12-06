# Security, Reliability, Maintainability and Serviceability Review

This document summarizes how the plugin handles security, reliability, maintainability and serviceability, and which practices support each. The plugin's only network interface is PagerDuty's Events API v2, which it writes to and never reads.

## Security

| Area | Status | Notes |
|------|--------|-------|
| **Credential handling** | ✅ | The integration key is read from config, held in memory and sent only to the PagerDuty Events host for the configured region. It is never logged, not even its length or a prefix, and never placed in an accessory's cache |
| **Key at rest** | ✅ | The state file stores a SHA-256 fingerprint of the key, used only to detect a key change |
| **Secret redaction** | ✅ | `redact.ts` redacts key-shaped strings by shape, not by field name, so a PagerDuty error that echoes the key is still covered. Errors never include a URL or a request body |
| **Log injection** | ✅ | Every value from config or from another plugin passes through `forLog`, which escapes control characters and caps length |
| **Signal store** | ✅ | In the plugin's owner-only directory (`0700`). Owner-only files (`0600`), tightened if found looser. The list of allowed plugins is applied inside the SQL query. Values are constrained by `CHECK` constraints and validated again on read |
| **HTTPS only** | ✅ | Two fixed hosts, no redirects followed, connect and total deadlines, response size capped at 64 KiB |
| **Scripts** | ✅ | The key comes from the environment or a prompt that does not echo. A key passed as a command-line argument is refused and not repeated |
| **Tests** | ✅ | Test keys are built at runtime, and the suite refuses to run with `PAGERDUTY_ROUTING_KEY` set. CI rejects credential-shaped strings in docs and source |
| **npm audit / CI** | ✅ | Runtime audit and OSV scan in CI |

**Residual risk:** Homebridge stores the integration key in plain text in `config.json`. Anyone who can read that file can page the people on call for the service. Allowing a plugin to page is not authentication: any process running as the Homebridge user can write a row under any package name. That process could already read the key.

## Reliability

| Area | Status | Notes |
|------|--------|-------|
| **Reconciler** | ✅ | Desired state and accepted state are both saved. A pure function compares them and picks the next action, so restart, outage and maintenance need no special cases |
| **Delivery** | ✅ | One request at a time. Accepted state is recorded only after a `2xx`, and it records what was sent |
| **Retries** | ✅ | Full jitter from 5 seconds to 5 minutes for network and server errors. Equal jitter from 60 seconds to 5 minutes for `429`, `408` and any `4xx` PagerDuty does not document, with `Retry-After` honored up to 15 minutes |
| **Rejections** | ✅ | A `400`, `413` or `422` is not retried. It is remembered by a hash of the state, the key fingerprint, the region and the plugin version, so it is retried after a change or an upgrade, and never in a loop |
| **Flap damping** | ✅ | An alert that sends 5 triggers in 10 minutes holds its next new alert or summary update until the window clears, then sends its current state. Raises and resolves are never held. New pages go before summary updates |
| **Outage logging** | ✅ | One `warn` at the start, repeated at most hourly, one `info` on recovery with a count of alerts that opened and closed meanwhile |
| **State file** | ✅ | Atomic replace with `fsync`, owner-only, writes serialized and merged while one is in progress. A corrupt file is moved aside and followed by a resolve sweep. Any other read error disables the platform rather than starting empty |
| **Single instance** | ✅ | A lock file naming a host and pid, with a heartbeat, keeps a second instance off the state file. It is created atomically, a loser of a takeover race steps back within 30 seconds, and a crashed owner's lock goes stale within 5 minutes. The heartbeat is rewritten every 2 minutes, not every check |
| **Config errors** | ✅ | An invalid alert entry is held with its accessories and state. A `signals` entry is held only when it is unknown whether the plugin may page; otherwise the signal keeps paging and only its switch is kept. An unusable config disables the platform and keeps every cached accessory |
| **Signal store** | ✅ | A read error keeps the last rows. A replaced file is detected by inode and reopened. A busy store skips a poll after waiting at most 250 ms. Integers are read as `bigint`, so one oversized value cannot fail every poll. An `updated_at` that is not plausible Unix milliseconds is replaced by the read time |
| **Maintenance** | ✅ | Holds triggers and raises, never resolves, and turns itself off after at most 7 days (default 4 hours) |
| **Timers** | ✅ | Resolve and maintenance deadlines are saved as absolute times and fire at startup if they passed while Homebridge was down |
| **Shutdown** | ✅ | Waits for a state write in progress. State is saved on every change, and the next start delivers anything left |

## Maintainability

| Area | Status | Notes |
|------|--------|-------|
| **TypeScript** | ✅ | Strict, with `noUncheckedIndexedAccess`. Tests compile under the same settings, and the JavaScript scripts are type-checked with `checkJs` |
| **Lint** | ✅ | Type-aware ESLint, including no floating promises. Warnings fail the build |
| **Test coverage** | ✅ | 90% gate on statements, branches, functions and lines. The reconciler is tested table-driven, the reader against real SQLite including a child-process writer, and the HTTP client against a loopback server |
| **Code organization** | ✅ | `state/` (model, desired, reconcile, mutations, store), `delivery/`, `signals/`, `devices/`, `diagnostics/`, `utils/` |
| **Dependencies** | ✅ | None at runtime. HTTPS and SQLite come from Node |
| **Signal store interface** | ✅ | Versioned by an interface identifier in the store's path, separate from the package version. Every revision of the module published for an identifier is frozen in `tests/fixtures` and run against the reader. Within one identifier the reader only becomes more accepting, and only a major release stops reading one. See [DEVELOPMENT.md](../DEVELOPMENT.md#signal-store-interface) |

## Serviceability

| Area | Status | Notes |
|------|--------|-------|
| **Logging** | ✅ | Every send, rejection, outage, maintenance change and config problem has one documented line. See [README-DETAILED.md](README-DETAILED.md#reading-the-log) |
| **Delivery sensor** | ✅ | A HomeKit contact sensor that opens when pages are not going out, so the failure reaches a person |
| **Config schema and validator** | ✅ | `config.schema.json` mirrors the validator's ranges, and a test compares each pair |
| **Diagnostics** | ✅ | Opt-in heartbeat: open, pending, held and damped counts, store health, and API latency. `healthy` or `degraded` with reasons. Start and stop snapshots echo the validated config, redacted. Optional JSON lines |
| **Dry run** | ✅ | Logs each event that would be sent, and sends nothing |
| **Smoke script** | ✅ | `scripts/smoke.js` sends one trigger and its resolve through the plugin's own compiled code |

## Scope

The plugin sends `trigger` and `resolve` to one PagerDuty service. It does not acknowledge, read PagerDuty, or detect a revoked key, because PagerDuty accepts events for one. [FEATURES.md](FEATURES.md#out-of-scope) lists what is out of scope.

## Quality gates

- **Tests:** Jest, run in CI on Node 22.13.0, 22, 24 and 26.
- **Coverage:** 90% gate across statements, branches, functions and lines.
- **Lint:** ESLint flat config, zero warnings.
- **Build:** CI fails if `dist/` does not match `src/`.
- **Audit:** `npm audit` for runtime dependencies and an OSV scan.
