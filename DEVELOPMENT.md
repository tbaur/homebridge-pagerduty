# Development

HomeKit talks to the platform. The platform owns accessory identity and starts one controller. The controller holds the saved state, turns switch writes, timers, maintenance and signal rows into desired state, and wakes one sender. The sender asks the reconciler what to send next and posts it to PagerDuty.

```mermaid
flowchart LR
  HomeKit --> platform
  platform --> devices["devices/"]
  devices --> controller
  reader["signals/reader"] --> controller
  controller --> store["state/store"]
  controller --> sender["delivery/sender"]
  sender --> reconcile["state/reconcile"]
  sender --> http["delivery/http"]
  http --> pd["PagerDuty Events API"]
```

- `src/state/` is the model. `desired.ts` computes what should be true, `reconcile.ts` compares it with what PagerDuty accepted and picks the next action, `mutations.ts` holds every change to saved state, `store.ts` reads and writes the state file, and `instance-lock.ts` keeps a second instance off it. `reconcile.ts` and `desired.ts` are pure: no timers, no I/O.
- `src/delivery/` sends events: event bodies, the HTTPS client, the sender with its backoff, and the delivery-health tracker.
- `src/signals/` is the published signal store: the schema text and the SQLite reader.
- `src/devices/` holds the HomeKit accessories, and `src/platform.ts` connects them to the controller. `src/diagnostics/` is the opt-in health heartbeat.

PagerDuty facts live in [docs/EVENTS-API.md](docs/EVENTS-API.md), and the signal store interface in [docs/SIGNALS.md](docs/SIGNALS.md) and [docs/SIGNALS-AGENT.md](docs/SIGNALS-AGENT.md), not here.

`dist/` is committed so a git install works. CI fails if it drifts from `src/`. Run `npm run build` and commit `dist/` with every source change. Do not add a `prepare` script: it dirties the tree on every `npm install`. A release rebuilds from a clean `dist/` and fails if the result differs from the committed one.

## Invariants

Break one of these and someone does not get paged, gets paged for nothing, or loses their tiles.

- **A trigger is never lost silently.** It is delivered, or rejected with a `warn` and an open delivery sensor, or held by maintenance with an `info` line, or held for flapping with a `warn` and sent once the flapping stops counting. An alert that closes before its trigger could be sent sends nothing.
- **Resolves are never held.** Maintenance holds triggers and raises. Flap damping holds new alerts and summary updates, never a raise.
- **Delivered state is written only after a `2xx`.** The one record written earlier is a `swept` placeholder, saved just before a trigger goes out. It means that the alert may be open: it still owes a trigger while the alert should be open, and a resolve once it should not. It is dropped only when PagerDuty certainly did not take the event. Without it, a trigger that was taken but whose answer was lost leaves an incident that nothing resolves. A page never waits for that write.
- **What is recorded on `2xx` is what was sent,** not the desired state at the moment the response arrives. A raise made while a request was in flight is still a gap.
- **A read error is never a clear.** That applies to the signal store and to the state file. A lost store file is not a clear either: a row counts as cleared by its absence only after it was seen in the file being read, or once its plugin has had long enough to write it again. That wait must end, because deleting a row that the new file never had leaves no trace, and a signal that stays active for good also keeps the next real one from paging. When an older copy of the file is put back, a row in it that is older than a change that was already read is not news, for a cleared signal either, until its plugin writes it. When state has to start empty after corruption, every desired-closed key gets a `resolve`. Any other read error disables the platform.
- **An invalid config entry is held, not removed.** Only an `id` that is absent from a list whose every entry can be identified is a removal. An entry with an unusable or repeated `id` may be any alert that is missing, so all of those are held. A maintenance switch whose setting cannot be read is held too. The same goes for `signals`, as narrowly as possible: an entry that leaves unknown whether a plugin may page is held, an unreadable signal setting keeps paging with its default and only holds its switch, `null` counts as not set, and only a key that names nothing usable is skipped. The settings screen keeps a section for every held entry.
- **The routing key never reaches a log.** Not its value, its length or a prefix. The state file holds only its fingerprint. `src/utils/redact.ts` redacts by shape, so a PagerDuty error that echoes the key is still covered. Adding a log line near the key means re-reading that file first.
- **Identity is never a name.** An alert switch is its alert id plus severity, and a signal switch is its package name plus signal name. Adopt a cached accessory that matches; never replace it.
- **Bad config disables the platform. It does not unregister anything.** A usable config unregisters an alert switch when its alert `id` is removed, and a signal switch when its box is unchecked, its signal is muted, or its plugin is no longer allowed. A signal switch past the limit of 20 keeps its accessory, so checking one more box never removes a switch that exists, but its signal follows its row, because nobody could turn it off. While anything is held, an accessory whose context cannot be read is kept too.
- **One instance per storage directory.** The platform holds `instance.lock` before it touches state. The file is created with a hard link so two starts cannot both create it, and an instance that finds another owner in it on a check stops sending and waits. A wrong "held" may only delay a start, never stop one for good, so a stale heartbeat always lets the next start in. A pid is compared only on its own host.
- **HomeKit writes never wait on PagerDuty.** A write updates state, persists, wakes the sender and returns. While nothing is running to take a write, the handler throws: HAP-NodeJS reports any return as success and stores the value.
- **The plugin never sends a lower severity for an open alert.**
- **The signal schema text is an interface.** `SIGNAL_SCHEMA_SQL`, `docs/SIGNALS.md`, `docs/SIGNALS-AGENT.md` and `scripts/reference-writer.js` must match character for character, and tests check all of them. See [Signal store interface](#signal-store-interface) before changing anything that a writer sees.

## Signal store interface

Other plugins write to `<storage>/homebridge-pagerduty/<identifier>/signals.sqlite`. The identifier is `SIGNAL_INTERFACE_ID` in `src/settings.ts`, currently `signals-2026-10-24`. Writers copy the module in `docs/SIGNALS-AGENT.md`, and nothing here can update those copies. These rules keep them working:

- **The identifier is not the package version.** It changes only for a breaking change: a different path or table definition, a column that writers must fill, or a row that used to be read and no longer would be. A major release does not need a new identifier, and several majors can share one.
- **Within one identifier, the reader only becomes more accepting.** Never start rejecting a row that a release with the same identifier read. Clean the value instead, as the reader does with control characters in a summary. A new column needs a default, and no writer may be required to fill it.
- **The published module is frozen per revision within an identifier.** `tests/fixtures/signal-modules/<identifier>/r<N>.ts.txt` is each copy that writers may have. The module in `docs/SIGNALS-AGENT.md` must match the newest revision of the current identifier. Every revision is kept and run against the reader for as long as the identifier is read. A change to the published module is a new revision, never an edit to a published one.
- **Name a new identifier `signals-<YYYY-MM-DD>`,** after the date that it was defined.

To introduce a new identifier, which a minor release may do:

1. Set `SIGNAL_INTERFACE_ID`, add its module as `r1.ts.txt` in a new fixture directory, and move `docs/SIGNALS.md`, `docs/SIGNALS-AGENT.md` and `scripts/reference-writer.js` to it.
2. Keep reading the old identifier for the rest of the major version. The reader opens one store today, so this step adds reading several. When a plugin has rows in both stores, the rows in the new store win.
3. Keep the old identifier's fixture directory for as long as its store is read.

To retire an identifier, which only a major release may do:

1. Stop reading it, and delete the code that read it.
2. Remove its fixture directory.
3. Say so in the release notes, in the `feat!:` commit body.

## Commands

Node 22.13 or later, 24 or 26, matching `engines`. 22.13 is the first 22.x where `node:sqlite` loads without a flag, so CI runs it by exact version alongside 22, 24 and 26, plus a runtime `npm audit`.

```bash
npm install
npm run build                          # commit dist/ with the source
npm run lint                           # warnings are failures
npm run typecheck                      # src, tests and the JavaScript scripts
npm test                               # jest with coverage (NODE_ENV=test)
```

The suite never touches the network. Delivery tests use a stand-in transport, and the one HTTP client test talks to a loopback server. `tests/setup.js` fails the run outright if `PAGERDUTY_ROUTING_KEY` is set, so a half-finished test cannot page a real person. Test keys are built at runtime in `tests/helpers/secrets.ts`, so no key-shaped literal is committed.

Coverage is gated at 90% on statements, branches, functions and lines.

Before a release, against a PagerDuty test service:

```bash
npm run build
node scripts/smoke.js
```

Watch the service in PagerDuty while it runs. A clean exit only proves PagerDuty accepted the events.

## Test helpers

- `tests/helpers/hap.ts`: the HAP stand-in, a fake logger and a fake accessory host.
- `tests/helpers/transport.ts`: `FakeEventsApi`, a scripted PagerDuty that records every body.
- `tests/helpers/sleeps.ts`: `ManualSleeps`, so backoff is driven step by step without real waits.
- `tests/helpers/config.ts`: small builders for alerts and resolved config.

Signal reader tests use real SQLite files in a temporary directory, including a writer in a child process.

## Dependency overrides

The plugin has no runtime dependencies, so every entry in `overrides` in `package.json` is a development package that never ships. Each one was added to keep a transitive package off versions with an advisory, at a time when its dependents still allowed them. To remove one, delete it, run `npm install`, and keep the change only if `npm audit` and `osv-scanner scan source -r ./` stay clean.

| Override | Why |
| --- | --- |
| `js-yaml` ^4.3.2 | Jest's coverage chain (`@istanbuljs/load-nyc-config`) asks for js-yaml 3. 4.3.2 is the first 4.x fixed for GHSA-5p4m-2wfm-xmqj and GHSA-2883-xcg3-v3hh |
| `brace-expansion` ^5.0.12 | 5.0.12 is the first release fixed for GHSA-q2hr-2g5m-vwhr (CVE-2026-102277) and the earlier denial-of-service advisories in 4.x and 5.x |
| `deepmerge` 4.1.2 | `jest-config` asks for ^4.3.1, and GHSA-gcqx-w48m-w2h4 (CVE-2026-93753) covers 4.2.0 through 4.3.1 with no fixed release, so this holds the last version before that range. GitHub has since withdrawn the advisory |
| `handlebars` ^4.7.10 | ts-jest allowed 4.7.9, which is affected by CVE-2026-106444, CVE-2026-106445 and CVE-2026-106446 |
| `glob` ^14.0.6 | Jest asks for glob 13 and its coverage chain for glob 10. 14.0.6 is the first release fixed for GHSA-qxr8-q827-836c and GHSA-c6wh-w8c3-cv3g |
| `minimatch` ^11.0.8 | ESLint, typescript-eslint and Jest's coverage chain ask for 10.x and 11.x. 11.0.8 is the first release fixed for GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75 |

`ts-jest` is pinned to an exact version in `devDependencies`. No commit records why: the pin came with the first commit, and Dependabot moves it one release at a time in the dev-dependencies group.

## Adding a setting

1. Add it to `PagerDutyPlatformConfig` and `ResolvedConfig` in `src/types/`, and validate it in `src/utils/validators.ts`. A bad value in one alert holds that alert; it must not disable the platform unless nothing can work without it.
2. Add it to `config.schema.json` with the same range as the validator. `tests/unit/verified-plugin.test.ts` compares them. `required` must be an array of property names (draft-07), and array items carry no `default`.
3. If it changes what is sent, it goes through `desired.ts` or `reconcile.ts`, with table-driven tests there.
4. If it should appear in diagnostics, add it to `redactConfig` in `src/diagnostics/collector.ts`. A secret appears only as present or absent.
5. Document it in the configuration reference in [docs/README-DETAILED.md](docs/README-DETAILED.md#full-configuration-reference).
6. `npm run build` and commit `dist/`.
