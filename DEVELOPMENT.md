# Development

HomeKit talks to the platform. The platform owns the identity of each accessory and starts one controller. The controller holds the saved state. It turns switch writes, timers, maintenance and signal rows into the desired state, and wakes the one sender. The sender asks the reconciler what to send next, and posts it to PagerDuty.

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

- `src/state/` is the model. `desired.ts` works out what should be true. `reconcile.ts` compares that with what PagerDuty accepted, and picks the next action. `mutations.ts` has every change to the saved state, `store.ts` reads and writes the state file, and `instance-lock.ts` keeps a second instance away from it. `reconcile.ts` and `desired.ts` are pure: no timers and no I/O.
- `src/delivery/` sends the events. It has the event bodies, the HTTPS client, the sender with its backoff, and the delivery-health tracker.
- `src/signals/` is the published signal store: the schema text and the SQLite reader.
- `src/devices/` has the HomeKit accessories, and `src/platform.ts` connects them to the controller. `src/diagnostics/` is the health heartbeat, which is off by default.

Facts about PagerDuty are in [docs/EVENTS-API.md](docs/EVENTS-API.md), and the signal store interface is in [docs/SIGNALS.md](docs/SIGNALS.md) and [docs/SIGNALS-AGENT.md](docs/SIGNALS-AGENT.md), so you won't find them here.

`dist/` is in git so that installing from git works, and CI fails if it doesn't match `src/`. Run `npm run build` and commit `dist/` with every source change. Don't add a `prepare` script, because it would leave uncommitted changes in your working tree after every `npm install`. A release rebuilds from a clean `dist/` and fails if the result isn't the same as the committed one.

## Invariants

If you break one of these, someone doesn't get paged, gets paged for nothing, or loses their tiles.

- **A trigger is never lost silently.** One of four things happens to it: PagerDuty accepts it; PagerDuty rejects it, which logs a `warn` and opens the delivery sensor; maintenance holds it, with an `info` line; or flapping holds it, with a `warn`, and it's sent once the flapping stops counting. If an alert closes before its trigger could be sent, the plugin sends nothing.
- **Resolves are never held.** Maintenance holds triggers and raises. Flap damping holds new alerts and summary updates, but never a raise.
- **Delivered state is only written after a `2xx`.** The one record that's written earlier is a `swept` placeholder, which is saved just before a trigger goes out. It means that the alert may be open: the plugin still owes a trigger while the alert should be open, and a resolve once it shouldn't. The placeholder is only dropped when PagerDuty certainly didn't take the event. Without it, if PagerDuty took a trigger but the answer was lost, nothing would resolve that incident. A page never waits for that write.
- **What's recorded on a `2xx` is what was sent,** not the desired state at the moment the response arrives. If the severity went up while a request was in flight, the plugin still has to send that.
- **A read error is never a clear.** That applies to the signal store and to the state file.
  - A lost store file isn't a clear either. A missing row only counts as cleared if the plugin saw it in the file it's reading now, or once the row's plugin has had long enough to write it again.
  - That wait must end. If a plugin deletes a row that the new file never had, that leaves no trace, and a signal that stays active for good also keeps the next real one from paging.
  - When somebody puts back an older copy of the file, it can have a row that's older than a change the plugin has already read. That row doesn't count as a change, not even for a cleared signal, until its plugin writes it.
  - When the state has to start empty after corruption, every key that should be closed gets a `resolve`. Any other error while reading the state file disables the platform.
- **An invalid config entry is held, not removed.** An alert only counts as removed if its `id` is missing from a list in which every entry can be identified.
  - An entry with an unusable or repeated `id` could be any alert that's missing, so all of those are held.
  - A maintenance switch is held too if its setting can't be read.
  - The same goes for `signals`, but as little as possible is held. If an entry leaves it unknown whether a plugin may page, that plugin is held. If a signal's setting can't be read, the signal keeps paging with the default, and at most its switch is held. `null` counts as not set. Only a key that doesn't name anything usable is skipped.
  - The settings screen keeps a section for every held entry.
- **The routing key never reaches a log.** That includes its value, its length and any prefix. The state file only has its fingerprint. `src/utils/redact.ts` finds a key by its shape in text from outside, so a PagerDuty error that repeats the key is covered too. Before you add a log line near the key, read that file again.
- **Identity is never a name.** An alert switch is its alert id plus severity, and a signal switch is its package name plus signal name. Adopt a cached accessory that matches. Never replace it.
- **Bad config disables the platform. It doesn't unregister anything.** With a usable config, the plugin unregisters an alert switch when its alert `id` or its level is removed. It unregisters a signal switch when its box is unchecked, its signal is muted, or its plugin is no longer allowed. A signal switch past the limit of 20 keeps its accessory, so checking one more box never removes a switch that exists. But its signal follows its row, because nobody could turn it off at the switch. While anything is held, the plugin also keeps an accessory whose context it can't read.
- **One instance per storage directory.** The platform holds `instance.lock` before it touches state. It creates the file with a hard link, so two starts can't both create it. An instance that checks the file and finds another owner in it stops sending and waits. A wrong "held" may only delay a start, never stop one for good, so a stale heartbeat always lets the next start in. A pid is only compared on its own host.
- **HomeKit writes never wait for PagerDuty.** A write updates the state, saves it, wakes the sender and returns. While nothing is running that could take a write, the handler throws, because HAP-NodeJS reports any return as success and stores the value.
- **The plugin never sends a lower severity for an open alert.**
- **The signal schema text is an interface.** `SIGNAL_SCHEMA_SQL`, `docs/SIGNALS.md`, `docs/SIGNALS-AGENT.md` and `scripts/reference-writer.js` must match character for character, and tests check all of them. Read [Signal store interface](#signal-store-interface) before you change anything that a writer sees.

## Signal store interface

Other plugins write to `<storage>/homebridge-pagerduty/<identifier>/signals.sqlite`. The identifier is `SIGNAL_INTERFACE_ID` in `src/settings.ts`, currently `signals-2026-10-24`. Writers copy the module in `docs/SIGNALS-AGENT.md`, and nothing in this repository can update those copies. These rules keep them working:

- **The identifier isn't the package version.** It only changes for a breaking change: a different path or table definition, a column that writers must fill, or a row that used to be read and no longer would be. A major release doesn't need a new identifier, and several majors can share one.
- **Within one identifier, the reader only ever accepts more.** Never start rejecting a row that a release with the same identifier read. Clean the value instead, as the reader does with control characters in a summary. A new column needs a default, and you must not require a writer to fill it.
- **The published module is frozen per revision within an identifier.** Each `tests/fixtures/signal-modules/<identifier>/r<N>.ts.txt` is a copy that writers may have. The module in `docs/SIGNALS-AGENT.md` must match the newest revision of the current identifier. Every revision stays, and the tests run it against the reader for as long as the identifier is read. To change the published module, add a new revision. Never edit one that's already published.
- **Name a new identifier `signals-<YYYY-MM-DD>`,** after the date it was defined.

To introduce a new identifier, which a minor release may do:

1. Set `SIGNAL_INTERFACE_ID`, add its module as `r1.ts.txt` in a new fixture directory, and move `docs/SIGNALS.md`, `docs/SIGNALS-AGENT.md` and `scripts/reference-writer.js` to it.
2. Keep reading the old identifier for the rest of the major version. The reader only opens one store today, so you have to add reading several. When a plugin has rows in both stores, the rows in the new store win.
3. Keep the old identifier's fixture directory for as long as its store is read.

To retire an identifier, which only a major release may do:

1. Stop reading it, and delete the code that read it.
2. Remove its fixture directory.
3. Say so in the release notes, in the `feat!:` commit body.

## Commands

You need Node 22.13 or later, 24 or 26, the same as in `engines`. 22.13 is the first 22.x where `node:sqlite` loads without a flag, so CI runs that exact version as well as 22, 24 and 26. CI also runs `npm audit` on the runtime dependencies.

```bash
npm install
npm run build                          # commit dist/ with the source
npm run lint                           # warnings are failures
npm run typecheck                      # src, tests and the JavaScript scripts
npm test                               # jest with coverage (NODE_ENV=test)
```

The tests never touch the network. The delivery tests use a stand-in transport, and the one test of the HTTP client talks to a loopback server. `tests/setup.js` stops the whole run if `PAGERDUTY_ROUTING_KEY` is set, so a half-finished test can't page a real person. `tests/helpers/secrets.ts` builds the test keys at runtime, so nothing shaped like a key is committed.

The run fails if coverage of statements, branches, functions or lines is below 90%.

Before a release, run this against a PagerDuty test service:

```bash
npm run build
node scripts/smoke.js
```

Watch the service in PagerDuty while it runs. If the script ends without an error, that only proves PagerDuty accepted the events.

## Test helpers

- `tests/helpers/hap.ts`: a stand-in for HAP, a fake logger and a fake accessory host.
- `tests/helpers/transport.ts`: `FakeEventsApi`, a scripted PagerDuty that records every body.
- `tests/helpers/sleeps.ts`: `ManualSleeps`, which lets a test step through the backoff without really waiting.
- `tests/helpers/config.ts`: small builders for alerts and resolved config.

The tests of the signal reader use real SQLite files in a temporary directory, including a writer in a child process.

## Dependency overrides

The plugin has no runtime dependencies, so every entry in `overrides` in `package.json` is a development package that never ships. Each one was added to keep an indirect package off versions with an advisory, at a time when the packages that need it still allowed those versions. To remove one, delete it, run `npm install`, and only keep the change if `npm audit` and `osv-scanner scan source -r ./` stay clean.

| Override | Why |
| --- | --- |
| `js-yaml` ^4.3.2 | Jest's coverage chain (`@istanbuljs/load-nyc-config`) asks for js-yaml 3. 4.3.2 is the first 4.x fixed for GHSA-5p4m-2wfm-xmqj and GHSA-2883-xcg3-v3hh |
| `brace-expansion` ^5.0.12 | 5.0.12 is the first release fixed for GHSA-q2hr-2g5m-vwhr (CVE-2026-102277) and the earlier denial-of-service advisories in 4.x and 5.x |
| `deepmerge` 4.1.2 | `jest-config` asks for ^4.3.1, and GHSA-gcqx-w48m-w2h4 (CVE-2026-93753) covers 4.2.0 through 4.3.1 with no fixed release, so this holds the last version before that range. GitHub has since withdrawn the advisory |
| `handlebars` ^4.7.10 | ts-jest allowed 4.7.9, which is affected by CVE-2026-106444, CVE-2026-106445 and CVE-2026-106446 |
| `glob` ^14.0.6 | Jest asks for glob 13 and its coverage chain for glob 10. 14.0.6 is the first release fixed for GHSA-qxr8-q827-836c and GHSA-c6wh-w8c3-cv3g |
| `minimatch` ^11.0.8 | ESLint, typescript-eslint and Jest's coverage chain ask for 10.x and 11.x. 11.0.8 is the first release fixed for GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75 |

`ts-jest` is pinned to an exact version in `devDependencies`. No commit says why: the pin came with the first commit, and Dependabot moves it one release at a time in the dev-dependencies group.

## Adding a setting

1. Add it to `PagerDutyPlatformConfig` and `ResolvedConfig` in `src/types/`, and validate it in `src/utils/validators.ts`. A bad value in one alert holds that alert. It must not disable the platform unless nothing can work without it.
2. Add it to `config.schema.json` with the same range as the validator. `tests/unit/verified-plugin.test.ts` compares the two. `required` must be an array of property names (draft-07), and array items must not have a `default`.
3. If it changes what the plugin sends, it goes through `desired.ts` or `reconcile.ts`, with table-driven tests there.
4. If it should show up in diagnostics, add it to `redactConfig` in `src/diagnostics/collector.ts`. A secret only ever shows as present or absent.
5. Describe it in the configuration reference in [docs/README-DETAILED.md](docs/README-DETAILED.md#full-configuration-reference).
6. Run `npm run build` and commit `dist/`.
