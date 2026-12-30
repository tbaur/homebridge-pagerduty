# Signal store: instructions for coding agents

You're adding signal support to a Homebridge plugin, so that it can page people through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty). This file is the whole specification. It has the rules, the code to copy, the tests to write and the README text to add. You don't need any other file.

The examples use `homebridge-example`. Use the plugin's real package name from its `package.json` everywhere it appears.

## How it works

- homebridge-pagerduty reads a SQLite file in the Homebridge storage directory. Other plugins write rows to it.
- Each row is one condition that a person should know about, such as `sump-high`. It's called a signal.
- While a row has `active = 1`, homebridge-pagerduty keeps a PagerDuty alert open for it. When the row changes to `active = 0`, homebridge-pagerduty resolves the alert.
- Once the plugin has written a row, it shows up with its signals under **Plugin Signals** in homebridge-pagerduty's settings screen, after the next restart. homebridge-pagerduty ignores every row until the user checks **Allow this plugin to page** there. The writing plugin can't change that setting, and must not try.
- For each signal, the user can change the PagerDuty message and severity, let it page during maintenance, mute it, or give it a HomeKit switch. The writing plugin doesn't need to do anything for that.
- homebridge-pagerduty checks the file every 2 seconds. Only a change to `active`, `severity` or `summary` sends anything to PagerDuty, and a `summary` change sends nothing once the user has set their own message for that signal.

## Do not

- Don't add a dependency on `homebridge-pagerduty`, and don't import from it.
- Don't import `node:sqlite` at the top of a file. On a Node version without it, the whole plugin would fail to load.
- Don't change the table definition in any way.
- Don't write rows with any `plugin` value other than this plugin's package name.
- Don't clear signals on shutdown, and don't write `active = 0` for a condition whose state the plugin doesn't know yet. Either one resolves a page that's still needed, and the next write opens a new one.
- Don't write on a timer, or more than once per second for one signal. The module retries a failed write by itself.
- Don't put a credential, token, address or person's name in a summary. Summaries are sent to PagerDuty.
- Don't raise the plugin's `engines.node` for this feature.
- Don't create the store unless the user turned the feature on.

## Steps

If the plugin already writes signals, this is an update, so follow [Upgrade this plugin](#upgrade-this-plugin) instead.

1. **Read the plugin.** Find its package name, its language and module format, its `engines.node` range, where it learns that a condition started or ended, its `config.schema.json`, its tests and its README.
2. **Choose the signals.** Only report conditions that need a person, such as a leak, a device that went offline, or a failed backup. For each one, choose:
   - a name: lowercase letters, digits, dot, underscore and hyphen, up to 64 characters, such as `hub-offline`;
   - a severity: `info`, `warning`, `error` or `critical`;
   - a summary that a person on call understands without context, such as `Sump water level is high`. 1 to 1024 characters, on one line.

   Signal names become a public interface once they're released, because each user's settings for a signal are saved under its name. Don't rename them later.

   The summary is also the starting value of the user's PagerDuty Message setting for that signal, and when the user saves the settings screen, it stays there as fixed text. Write a summary that still reads well as a fixed message. If it includes a detail that changes, homebridge-pagerduty sends the current text as a detail field when the user's message is different.
3. **Add a setting,** off by default, and make sure the settings screen shows it. See [Setting](#setting).
4. **Add the module** from [Module to copy](#module-to-copy) as one file, for example `src/pagerduty-signals.ts`. Copy it unchanged. For a JavaScript plugin, remove the type annotations, the `import type` line and the `export type` and `export interface` declarations.
5. **Connect it to the plugin.** See [Wiring](#wiring).
6. **Add tests.** See [Tests](#tests).
7. **Document it.** Add the section from [README section](#readme-section) to the plugin's README.
8. **Check it end to end,** if you have a test Homebridge with homebridge-pagerduty. Set homebridge-pagerduty's `options.dryRun` to `true`, so that it logs each event it would send and pages no one. Write the signals once and restart Homebridge, then check **Allow this plugin to page** for `homebridge-example` under **Plugin Signals**, save and restart. Then trigger a condition and look for the event in the Homebridge log. After a restart, homebridge-pagerduty's startup log also lists the signals it found, in a line such as `Signals from homebridge-example: hub-offline, sump-high`.

## Upgrade this plugin

This is for a plugin that already writes signals. Give this prompt to a coding agent that works in that plugin's repository:

```text
Update this plugin's homebridge-pagerduty signal support to the current module.

1. Read https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS-AGENT.md in full.
2. Find this plugin's copy of the module: the file that contains `const INTERFACE_ID = 'signals-`. Compare its `// Module revision N.` line with the one in the module under "Module to copy". A copy without that line is revision 1.
3. If the copy is older, replace the whole file with the module, unchanged. If the plugin's lint rules would restyle it, exempt that file from formatting rules instead of changing it.
4. Bring the plugin up to the "Done when" list in that file. Keep every signal name as it is.
5. Run the plugin's build, lint and tests, and report what changed.
```

An older copy keeps working until you update it, so the update can wait for the plugin's next release.

## Specification

The module below does all of this. This section is here so that you can check it, or write a writer in another form.

### File

```text
<storage>/homebridge-pagerduty/signals-2026-10-24/signals.sqlite
```

`<storage>` is `api.user.storagePath()`. Create both directories with mode `0700` and the file with mode `0600` before SQLite opens it. Keep the store on a local disk, because SQLite's WAL mode doesn't work on network filesystems.

`signals-2026-10-24` is the interface identifier. It names this table definition and these rules, and it isn't homebridge-pagerduty's version. It only changes for a change that would break a writer, and homebridge-pagerduty keeps reading an identifier until at least its next major version. Use the identifier from this file. Don't look for other directories, and don't write to more than one.

### Table definition

Run this exact text every time you open the store. The first process to run `CREATE TABLE IF NOT EXISTS` defines the table for every other process.

```sql
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS signals (
  plugin     TEXT    NOT NULL CHECK (length(plugin) BETWEEN 1 AND 128 AND plugin NOT GLOB '*[^a-z0-9@/._-]*'),
  signal     TEXT    NOT NULL CHECK (length(signal) BETWEEN 1 AND 64 AND signal NOT GLOB '*[^a-z0-9._-]*'),
  active     INTEGER NOT NULL CHECK (active IN (0, 1)),
  severity   TEXT    NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  summary    TEXT    NOT NULL CHECK (length(summary) BETWEEN 1 AND 1024),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin, signal)
) STRICT;
```

| Column | Value |
|---|---|
| `plugin` | This plugin's npm package name. |
| `signal` | The condition's name. |
| `active` | `1` while the condition is present, `0` once it has cleared. |
| `severity` | `info`, `warning`, `error` or `critical`. |
| `summary` | The alert title in PagerDuty, on one line. |
| `updated_at` | The time of the write, in Unix milliseconds. |

### Opening the store

1. Create the directory and the file, owner-only.
2. Open the file read-write, and set `PRAGMA busy_timeout` to 1000 ms or less. `node:sqlite` is synchronous, so a long wait blocks the whole bridge process.
3. Run the table definition. Don't read or set `PRAGMA user_version`: the directory names the interface.

Open the store once and keep the connection.

### Writing

- Write a signal as soon as the plugin knows its state, at startup or later, active or not. Never write `active = 0` as a placeholder before the plugin knows the state.
- Once the plugin knows every signal it owns, for example after its first complete device list, call `clearExcept` with all their names. That resolves a signal for a device that was removed while Homebridge was down. If the store file was lost too, the signal resolves later, as described below. A device list that failed or came back empty isn't complete.
- When a condition changes, insert or update its row, and set `updated_at`. While `active` stays `1`, a new summary updates the open alert unless the user set their own message, and a higher severity updates it unless the user chose their own severity. A lower severity sends nothing, and neither does changing only `updated_at`.
- To clear a condition, write `active = 0`. Deleting its row also clears it, if homebridge-pagerduty has read that row from the current file.
- When a condition goes away for good, for example because a device was removed from the config, write `active = 0`, or delete its row.
- If the store file is deleted or replaced, each active signal stays active until its plugin writes it to the new file, active or not.
  - Deleting a row that the new file never had changes nothing in it, and `clearExcept` only finds rows that are there and signals that this process wrote.
  - If a signal isn't written again, homebridge-pagerduty counts it as cleared one hour after it first reads a row from that plugin in the new file, or after 12 hours if the plugin writes nothing.
  - The hour starts again when Homebridge restarts. The 12 hours add up across restarts, but each start waits at least an hour.

`node:sqlite` needs Node 22.13 or later. On Node 22, it prints an `ExperimentalWarning` the first time it loads. That warning comes from Node and does no harm.

## Module to copy

```ts
import { closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type * as Sqlite from 'node:sqlite'

// homebridge-pagerduty signal writer.
// Module revision 2. Copy this file unchanged from homebridge-pagerduty's
// docs/SIGNALS-AGENT.md, and update it the same way. Every revision keeps
// working with homebridge-pagerduty.

export type SignalSeverity = 'info' | 'warning' | 'error' | 'critical'

export interface SignalState {
  active: boolean
  severity: SignalSeverity
  summary: string
}

export interface PagerDutySignalsOptions {
  /** This plugin's npm package name, exactly as in package.json. */
  plugin: string
  /** `api.user.storagePath()` */
  storagePath: string
  log: { warn(message: string): void }
}

const STORE_DIR = 'homebridge-pagerduty'
// The signal store interface this module writes. Change it only by copying a
// newer version of this module from homebridge-pagerduty's docs/SIGNALS-AGENT.md.
const INTERFACE_ID = 'signals-2026-10-24'
const STORE_FILE = 'signals.sqlite'
const MAX_SUMMARY_LENGTH = 1024
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]+/g
const SIGNAL_NAME = /^[a-z0-9._-]{1,64}$/
const PLUGIN_NAME = /^[a-z0-9@/._-]{1,128}$/
const SEVERITIES: readonly string[] = ['info', 'warning', 'error', 'critical']
const FIRST_RETRY_MS = 5_000
const LAST_RETRY_MS = 300_000

// The table definition of interface signals-2026-10-24. Every writer must run
// this exact text: the first process to run it defines the table.
const SCHEMA = `PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS signals (
  plugin     TEXT    NOT NULL CHECK (length(plugin) BETWEEN 1 AND 128 AND plugin NOT GLOB '*[^a-z0-9@/._-]*'),
  signal     TEXT    NOT NULL CHECK (length(signal) BETWEEN 1 AND 64 AND signal NOT GLOB '*[^a-z0-9._-]*'),
  active     INTEGER NOT NULL CHECK (active IN (0, 1)),
  severity   TEXT    NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  summary    TEXT    NOT NULL CHECK (length(summary) BETWEEN 1 AND 1024),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin, signal)
) STRICT;`

const UPSERT = 'INSERT INTO signals (plugin, signal, active, severity, summary, updated_at) VALUES (?, ?, ?, ?, ?, ?) '
  + 'ON CONFLICT (plugin, signal) DO UPDATE SET active = excluded.active, severity = excluded.severity, '
  + 'summary = excluded.summary, updated_at = excluded.updated_at'

const ACTIVE_ROWS = 'SELECT signal, severity, summary FROM signals WHERE plugin = ? AND active = 1'

/**
 * Writes this plugin's conditions to the homebridge-pagerduty signal store.
 * Never throws. A write that fails is logged once and tried again on its own.
 */
export class PagerDutySignals {
  private readonly options: PagerDutySignalsOptions
  private db: Sqlite.DatabaseSync | undefined
  private opened: { dev: number; ino: number } | undefined
  /** The state each signal should have in the store. */
  private readonly wanted = new Map<string, SignalState>()
  /** What is in the store for each signal, as far as this process knows. */
  private readonly written = new Map<string, string>()
  private readonly warned = new Set<string>()
  private retry: ReturnType<typeof setTimeout> | undefined
  private retryMs = FIRST_RETRY_MS
  private isDisabled = false
  /** The signals to keep, from a clearExcept that has not finished yet. */
  private keep: Set<string> | undefined

  constructor(options: PagerDutySignalsOptions) {
    this.options = options
  }

  /** Record a signal's current state. Skipped when nothing changed since the last write. */
  write(signal: string, state: SignalState): void {
    try {
      if (typeof signal !== 'string' || !SIGNAL_NAME.test(signal)) {
        this.warnOnce(`name:${String(signal)}`, `PagerDuty signal ${String(JSON.stringify(signal)).slice(0, 80)} is not written: `
          + 'a name is 1 to 64 lowercase letters, digits, dot, underscore or hyphen')
        return
      }
      if (typeof state !== 'object' || state === null || !isSeverity(state.severity)) {
        this.warnOnce(`state:${signal}`, `PagerDuty signal ${signal} is not written: its severity must be info, warning, error or critical`)
        return
      }
      // Truthy, as revision 1 read it, so a plugin that passes 1 still pages.
      this.wanted.set(signal, { active: Boolean(state.active), severity: state.severity, summary: cleanSummary(state.summary, signal) })
      this.flush()
    } catch (error) {
      this.warnOnce('store', `PagerDuty signals were not written: ${messageOf(error)}`)
    }
  }

  /**
   * Resolve this plugin's active signals that are not listed. Call it once the
   * plugin knows every signal it owns, for example after its first full device
   * list, so a signal for a device removed while Homebridge was down resolves.
   * Never creates the store.
   */
  clearExcept(signals: Iterable<string>): void {
    try {
      this.keep = new Set(signals)
      this.flush()
    } catch (error) {
      this.warnOnce('store', `PagerDuty signals were not cleared: ${messageOf(error)}`)
    }
  }

  /** Close the connection. Call on Homebridge `shutdown`. Never clears a signal. */
  close(): void {
    clearTimeout(this.retry)
    this.retry = undefined
    this.closeConnection()
  }

  /** Write every signal whose state the store does not have yet. A failure is retried on its own. */
  private flush(): void {
    if (this.isDisabled || !this.pluginNameIsUsable()) {
      return
    }
    try {
      if (this.keep !== undefined) {
        this.markCleared(this.keep)
        this.keep = undefined
      }
      // Nothing to write, unless the store was replaced and needs every signal again.
      const pending = [...this.wanted].some(([signal, state]) => this.written.get(signal) !== fingerprint(state))
      if (!pending && (this.db === undefined || this.isCurrent())) {
        return
      }
      const db = this.connection()
      const upsert = db.prepare(UPSERT)
      for (const [signal, state] of this.wanted) {
        if (this.written.get(signal) !== fingerprint(state)) {
          upsert.run(this.options.plugin, signal, state.active ? 1 : 0, state.severity, state.summary, Date.now())
          this.written.set(signal, fingerprint(state))
        }
      }
      this.warned.delete('store')
      this.retryMs = FIRST_RETRY_MS
    } catch (error) {
      if (!this.isDisabled) {
        this.warnOnce('store', `PagerDuty signals were not written: ${messageOf(error)}; trying again`)
        this.retryLater()
      }
    }
  }

  /** Mark this plugin's active signals that are not in `keep` as cleared, in memory and from the store. */
  private markCleared(keep: ReadonlySet<string>): void {
    for (const [signal, state] of this.wanted) {
      if (!keep.has(signal) && state.active) {
        this.wanted.set(signal, { ...state, active: false })
      }
    }
    if (!existsSync(this.path())) {
      return
    }
    for (const row of this.connection().prepare(ACTIVE_ROWS).all(this.options.plugin)) {
      const { signal, severity, summary } = row
      if (typeof signal === 'string' && !keep.has(signal) && isSeverity(severity)) {
        this.wanted.set(signal, { active: false, severity, summary: cleanSummary(summary, signal) })
      }
    }
  }

  /** The table accepts only a lowercase package name. Anything else would fail every write, so turn off once. */
  private pluginNameIsUsable(): boolean {
    const { plugin } = this.options
    if (typeof plugin === 'string' && PLUGIN_NAME.test(plugin)) {
      return true
    }
    this.isDisabled = true
    this.warnOnce('plugin', `PagerDuty signals are off: ${String(JSON.stringify(plugin)).slice(0, 80)} is not an npm package name`)
    return false
  }

  /** True while the open connection is still on the file at the store's path. */
  private isCurrent(): boolean {
    const now = statSync(this.path(), { throwIfNoEntry: false })
    return this.db !== undefined && now !== undefined && now.dev === this.opened?.dev && now.ino === this.opened.ino
  }

  private retryLater(): void {
    if (this.retry !== undefined || this.isDisabled) {
      return
    }
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.flush()
    }, this.retryMs)
    this.retry.unref()
    this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS)
  }

  /** The open connection, reopened when the file was deleted or replaced, which rewrites every signal. */
  private connection(): Sqlite.DatabaseSync {
    if (this.db !== undefined && this.isCurrent()) {
      return this.db
    }
    this.closeConnection()
    this.written.clear()
    return this.open()
  }

  private open(): Sqlite.DatabaseSync {
    // Loaded here, not imported at the top, so the plugin still loads on a
    // Node version without node:sqlite.
    const sqlite = typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule('node:sqlite') as typeof Sqlite | undefined
      : undefined
    if (sqlite === undefined) {
      this.isDisabled = true
      this.warnOnce('store', 'PagerDuty signals need Node 22.13 or later; not writing signals')
      throw new Error('node:sqlite is not available')
    }
    const file = this.path()
    mkdirSync(join(this.options.storagePath, STORE_DIR, INTERFACE_ID), { recursive: true, mode: 0o700 })
    closeSync(openSync(file, 'a', 0o600))
    const db = new sqlite.DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout = 1000')
      db.exec(SCHEMA)
    } catch (error) {
      db.close()
      throw error
    }
    const stats = statSync(file)
    this.db = db
    this.opened = { dev: stats.dev, ino: stats.ino }
    return db
  }

  private closeConnection(): void {
    try {
      this.db?.close()
    } catch {
      // Already closed. Nothing is lost: the next write opens it again.
    }
    this.db = undefined
    this.opened = undefined
  }

  private path(): string {
    return join(this.options.storagePath, STORE_DIR, INTERFACE_ID, STORE_FILE)
  }

  private warnOnce(key: string, message: string): void {
    if (!this.warned.has(key)) {
      this.warned.add(key)
      this.options.log.warn(message)
    }
  }
}

/** Control characters become spaces and the text is capped; empty text becomes the signal name. */
function cleanSummary(summary: unknown, signal: string): string {
  const text = typeof summary === 'string' ? summary.replace(CONTROL_CHARACTERS, ' ') : ''
  const capped = text.length > MAX_SUMMARY_LENGTH ? text.slice(0, MAX_SUMMARY_LENGTH).replace(/[\uD800-\uDBFF]$/, '') : text
  return capped.length > 0 ? capped : signal
}

function fingerprint(state: SignalState): string {
  return `${state.active ? 1 : 0}|${state.severity}|${state.summary}`
}

function isSeverity(value: unknown): value is SignalSeverity {
  return typeof value === 'string' && SEVERITIES.includes(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
```

What the module handles for you:

- **It opens the store on the first write,** so a plugin with the setting off never creates the file.
- **It skips a write when nothing changed** since the last write of that signal. You can call `write` freely, for example on every device update.
- **It never throws, and it retries.** If a write fails, the module logs one `warn` and tries again by itself, waiting longer each time, until the write succeeds or you call `close`.
- **It checks what you give it.** For a bad signal name or severity, it logs a `warn` that names the signal, and doesn't write that signal. If a summary is empty, it uses the signal name instead.
- **It notices a deleted or replaced store,** and writes every signal's current state into the new one.
- **It turns itself off,** with one `warn`, on a Node version without `node:sqlite`.
- **It cleans the summary.** Control characters such as newlines become spaces, and the summary is cut to 1024 characters.
- **`clearExcept` resolves what the plugin no longer owns.** That takes longer if the store file was lost, as [Writing](#writing) describes. It never creates the store.

The first lines of the module name its revision. homebridge-pagerduty keeps reading what every revision writes for as long as it reads `signals-2026-10-24`, so an older copy keeps working. A newer revision fixes bugs in the older ones, so update when you can: see [Upgrade this plugin](#upgrade-this-plugin).

In TypeScript, the `node:sqlite` types come from `@types/node` 22.13 or later. If the plugin's `@types/node` is older, raise it in `devDependencies` only.

## Setting

Add a boolean to `config.schema.json`, off by default:

```json
"pagerdutySignals": {
  "title": "Send Signals to PagerDuty",
  "type": "boolean",
  "default": false,
  "description": "Write this plugin's alert conditions to homebridge-pagerduty's signal store. Then allow homebridge-example to page in homebridge-pagerduty's settings. Needs Node 22.13 or later."
}
```

Add it to the plugin's config type as an optional boolean, and treat a missing value as `false`.

**If `config.schema.json` has a `layout` array, add `pagerdutySignals` to the layout too.** Homebridge's settings screen only shows the fields that the layout lists. If a setting is missing from the layout, it still saves and loads, but users never see it, and no test catches that. Put it in the section with the plugin's other optional settings, for example:

```json
{
  "type": "fieldset",
  "title": "Advanced",
  "expandable": true,
  "items": ["pagerdutySignals"]
}
```

If that section already exists, add `"pagerdutySignals"` to its `items` instead of creating a second one. If there's no `layout` array, the setting shows up by itself, and you don't need to do anything else.

## Wiring

Adapt this to the plugin's structure. What matters is when `write` and `close` are called.

```ts
import { PagerDutySignals } from './pagerduty-signals'

// In the platform constructor:
this.signals = config.pagerdutySignals === true
  ? new PagerDutySignals({ plugin: 'homebridge-example', storagePath: api.user.storagePath(), log })
  : undefined

// Once the plugin knows the state of a condition, at startup or later:
this.signals?.write('sump-high', { active: sumpIsHigh, severity: 'error', summary: 'Sump water level is high' })

// Once the plugin knows every signal it owns, for example after its first
// complete device list. Pass every name, the fixed ones too. The device part
// must follow the name rules: lowercase letters, digits, dot, underscore or
// hyphen, with the whole name at most 64 characters.
this.signals?.clearExcept(['hub-offline', ...devices.map((device) => `sump-high.${device.id.toLowerCase()}`)])

// Wherever the plugin learns that a condition changed:
this.signals?.write('sump-high', { active: sumpIsHigh, severity: 'error', summary: 'Sump water level is high' })

api.on('shutdown', () => {
  this.signals?.close()
})
```

- If the plugin learns the state of its devices later than `didFinishLaunching`, for example after its first poll of a cloud service, write each signal as soon as the plugin knows its state.
- If a condition can change faster than once per second, only write its latest state, and at most once per second.
- If a condition belongs to one device, include the device in the signal name, such as `sump-high.basement`. Keep the name the same for as long as the device exists.

### Startup log

When the setting is on, log one `info` line at startup, once per process:

```text
homebridge-pagerduty support is enabled (sump-high, hub-offline)
```

- Use that sentence. Put this plugin's signal names in the parentheses, in a fixed order, separated by a comma and a space.
- If a signal's name includes a device, log the pattern once, such as `sump-high.<device>`. Don't log one name per device: a device name belongs to the user, and people copy this line into logs and issue reports.
- Log it with the plugin's other startup lines, and before the first operation that can fail, so the line still shows up if startup then fails.
- Don't log it when the setting is off, and don't log it again when startup retries.
- On a Node version without `node:sqlite`, still log the line. The module's warning comes later, on the first write.

## Tests

Use the plugin's test framework. Run each test against a real SQLite file in a temporary directory, and skip the tests that need `node:sqlite` on a Node version without it. homebridge-pagerduty tests the module itself, so these tests check how the plugin uses it:

- A write creates `homebridge-pagerduty/` and `homebridge-pagerduty/signals-2026-10-24/` with mode `0700`, and `signals-2026-10-24/signals.sqlite` with mode `0600`.
- A row read back through a separate `DatabaseSync` connection has the expected `plugin`, `signal`, `active`, `severity` and `summary`.
- With `process.getBuiltinModule` replaced by a function that returns `undefined`, nothing is created, and the plugin logs exactly one `warn`.
- With the setting off, no directory or file is created.
- Each signal is written once the plugin knows its state, and not before. `close` is called on shutdown, and nothing is written there.
- If the plugin's signal names include a device, `clearExcept` is called with every name once the device list is complete, and not after a failed or empty list.
- With the setting on, startup logs `homebridge-pagerduty support is enabled` once, and the line names every signal. With the setting off, it doesn't log that line. A retried startup doesn't log it again.

## README section

Add this to the plugin's README, with the real signals in the table:

```markdown
## PagerDuty

This plugin can page through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when something needs attention. It needs Node 22.13 or later.

1. Turn on **Send Signals to PagerDuty** (`pagerdutySignals`) in this plugin's settings.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-example to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step and what else you can set for each signal.

Each condition below then opens a PagerDuty alert while it is present, and resolves it when it clears.

| Signal | Severity | Active when |
| --- | --- | --- |
| `sump-high` | error | The sump water level is above the alarm line |
```

## Done when

- [ ] The setting exists, is off by default, and nothing touches the store while it's off.
- [ ] The setting shows in Homebridge's settings screen. If `config.schema.json` has a `layout` array, `pagerdutySignals` is listed in it.
- [ ] The module is copied unchanged, its revision line matches the one in this file, and `node:sqlite` isn't imported anywhere else. If the plugin's lint rules would restyle it, the file is exempt from formatting rules only.
- [ ] Every signal is written once its state is known, and again whenever it changes. Nothing is written as inactive before its state is known.
- [ ] If signal names include a device, `clearExcept` is called with every name once the device list is complete.
- [ ] With the setting on, startup logs `homebridge-pagerduty support is enabled` once, with every signal named, before the first operation that can fail. With the setting off, it doesn't log that line.
- [ ] `close` is called on shutdown, and no signal is cleared there.
- [ ] The tests above pass, and the plugin's existing tests and lint still pass.
- [ ] The README section lists every signal, with its name, its severity and when it's active.
