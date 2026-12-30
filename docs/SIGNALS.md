# Signal store

The signal store lets another Homebridge plugin page through this one. The other plugin writes one row for each condition it watches, such as "sump water is high", to a small SQLite file. This plugin reads the file and turns each row into a PagerDuty alert. You don't need an Apple Home automation, and the settings screen lists each plugin and its signals by itself.

- **You use PagerDuty with Homebridge:** read [For users](#for-users). It explains how to let a plugin page you, what you can change for each signal, and what happens when it pages.
- **You write a Homebridge plugin and want it to page people:** read [For plugin developers](#for-plugin-developers). It has the file location, the table definition, the rules, and code you can copy.
- **You want a coding agent to add signal support to your plugin:** point it at [SIGNALS-AGENT.md](SIGNALS-AGENT.md). That file has everything an agent needs, including a tested module to copy.

## For users

### Let a plugin page

Plugins that support homebridge-pagerduty show up on this plugin's settings screen by themselves. This plugin ignores each of them until you allow it.

1. Turn on PagerDuty support in the other plugin, as its documentation describes, and restart Homebridge.
2. In the Homebridge UI, open this plugin's settings. Under **Plugin Signals**, each plugin that has written to the store has its own section, with one entry for each of its signals.
3. Check **Allow this plugin to page**, look over each signal's settings, then save and restart Homebridge.

A plugin only shows up after it has written to the store and this plugin has started since then. Until you allow it, this plugin logs its name once after each restart:

```text
signal store: homebridge-example writes signals; allow it under Plugin Signals to page for it
```

### Settings for each signal

| Setting | What it does |
|---|---|
| **Page for this signal** | On by default. Turn it off to stop this one signal from paging. |
| **PagerDuty Message** | The text PagerDuty gets when the plugin raises this signal. It starts as the plugin's own text, and you can change it. Leave it blank to use whatever text the plugin writes. |
| **Severity** | The severity the plugin set. Choose a different one to page at that level instead. |
| **Page During Maintenance** | Page even while the maintenance switch is on. You only see this if you've added the maintenance switch in this plugin's settings. |
| **Create HomeKit Switch** | Adds a switch to HomeKit for this signal. See [Signal switches](#signal-switches). |
| **Switch Name** | The name that HomeKit shows. You only see this when Create HomeKit Switch is checked. You can rename the switch at any time, and it keeps its room and automations. |

In `config.json`, these settings are under `signals`, by package name. A scoped package such as `@scope/homebridge-x` is stored as `@scope:homebridge-x`, because the settings screen can't handle a `/` in a key.

```json
"signals": {
  "homebridge-example": {
    "allow": true,
    "signals": {
      "cloud-offline": { "enabled": true, "summary": "Example cloud is down", "severity": "plugin", "bypassMaintenance": true, "switch": true, "switchName": "Example Cloud" }
    }
  }
}
```

In that file, `severity` stays `plugin` until you choose a severity. The screen shows the severity the other plugin wrote, and pages use it. If that plugin changes the severity, pages use the new one. If you choose a severity, it stays at that level.

If an allowed plugin starts writing a new signal after you saved the settings, that signal pages with the defaults, as if you had left every setting alone.

### What happens once a plugin is allowed

- While a signal is active, its PagerDuty alert is open. When the signal clears, the alert resolves. A new summary or a higher severity while the signal stays active updates that alert. A lower severity sends nothing, because PagerDuty never lowers an alert's severity. A write that only changes `updated_at` sends nothing either.
- While the maintenance switch is on, new pages are held, unless **Page During Maintenance** is checked for the signal. If the signal is still active when maintenance ends, the page goes out then.
- If you turn off **Page for this signal**, or uncheck **Allow this plugin to page**, anything it had open resolves.
- If you remove or disable a plugin while one of its signals is active, nothing clears that signal, and its alert stays open. To resolve it, turn off **Allow this plugin to page**. At startup, the log names each signal that has been active for a day or more.
- If a signal [flaps](README-DETAILED.md#flapping), its next new page or title update waits until that slows down, and then the plugin sends its current state. A higher severity and a resolve don't wait for that. This keeps one flapping condition from delaying your other pages.
- If you edit the config by hand and a plugin's settings become unreadable, such as `"allow": "true"` in quotes, its signals are held: nothing they had open resolves, their switches stay, and nothing is sent for them until you fix the setting. If only one signal's settings are unreadable, that signal keeps paging, and only its switch is kept as it is. `null` counts as not set. The log names each entry.

### Signal switches

A signal switch shows the signal in the Home app, and lets you test it.

- The switch is on while the signal is active, and turns off when it clears.
- If you turn the switch on by hand, it pages with the signal's settings. If you turn it off, the alert resolves. If the plugin hasn't written the signal yet, the severity shows as Critical, and a page by hand is sent as `critical`.
- Whichever changed last wins. If you flip the switch, it stays that way until the plugin next changes the signal.
- Up to 20 signal switches work. Checking more never removes a switch that already exists, but one that's past the limit shows No Response until you uncheck another. Its signal still pages, and follows the plugin, whatever the switch was set to by hand.

### What allowing a plugin protects against

**Allow this plugin to page** is about consent. It stops a plugin from paging your on-call people unless you asked it to. It doesn't stop harmful code: any program that runs as the Homebridge user can write to the store under any package name. That program could also read your integration key from `config.json`. Only allow plugins you trust. See [Security](#security).

## For plugin developers

### What your plugin does

1. Open the store file at a fixed path in the Homebridge storage directory.
2. Create the table with the exact SQL below.
3. Write one row for each condition: once at startup, then whenever the condition changes.
4. Tell your users to check **Allow this plugin to page** for your plugin under **Plugin Signals** in this plugin's settings. Until they do, this plugin ignores your rows.

[SIGNALS-AGENT.md](SIGNALS-AGENT.md) has a TypeScript module that does all of this, and the wiring, tests and README text to go with it. It's written for coding agents, but it works just as well for people.

Your plugin doesn't need to know whether `homebridge-pagerduty` is installed. It's safe to write to the store either way. Don't add a dependency on this package. Copy the code on this page instead.

`node:sqlite` needs Node 22.13 or later. On Node 22, it prints an `ExperimentalWarning` the first time it loads. The warning comes from Node, not from the store.

### File location

```text
<storage>/homebridge-pagerduty/signals-2026-10-24/signals.sqlite
```

`<storage>` is `api.user.storagePath()`, the directory with `config.json` in it. Every child bridge on an install uses the same storage directory, so your plugin can reach the file from any bridge. `signals-2026-10-24` is the interface identifier. See [Interface identifier](#interface-identifier).

Keep the store on a local disk. SQLite's WAL mode doesn't work on network filesystems.

### Table definition

Run this text, exactly as written, every time you open the store:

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

Don't change it. `CREATE TABLE IF NOT EXISTS` lets the first process that runs it define the table, and every other process then has to use that table. A changed copy could break the store for every plugin on the install.

| Column | What to write |
|---|---|
| `plugin` | Your npm package name, scoped or not. |
| `signal` | Your name for the condition, such as `sump-high`. Lowercase letters, digits, dot, underscore and hyphen, up to 64 characters. |
| `active` | `1` while the condition is present. `0` once it has cleared. |
| `severity` | `info`, `warning`, `error` or `critical`, in lowercase. If the PagerDuty service uses alert severity to set urgency, `critical` and `error` are high urgency, and `warning` and `info` are low. |
| `summary` | The alert title in PagerDuty, 1 to 1024 characters, on one line. homebridge-pagerduty replaces control characters, such as newlines, with a space. It's also the starting value of the user's PagerDuty Message setting, so write text that still reads well if the user saves it as a fixed message. |
| `updated_at` | The time of this write, in Unix milliseconds. PagerDuty shows it as the time the condition changed. |

The `CHECK` constraints reject a bad value at the moment you write it, so you see the error in your own plugin, close to the bug.

### Interface identifier

The directory that holds the store names its interface: the path, the table definition, and the rules on this page. The current identifier is `signals-2026-10-24`, the date this interface was defined. It's separate from homebridge-pagerduty's version number, so it doesn't change with a release.

What homebridge-pagerduty promises:

- **A new identifier only for a breaking change.** That means a change that would break a writer made for the current identifier. Several major versions in a row can use the same identifier.
- **Old identifiers keep working until a major version.** If a minor release introduces a new identifier, it reads both the old and the new one, and so does every later release with the same major version. Only a later major version stops reading the old one. Its release notes say so, and at startup it logs a `warn` that names each plugin that still writes there.
- **Within one identifier, nothing you rely on changes.** homebridge-pagerduty may accept more than it did before. It may also add a column with a default value, which your plugin can ignore. You never have to change your plugin for it.

What your plugin does:

- **Write to one identifier,** the one in the code you copied. Don't look for other directories, and don't write to two at once. When you move to a new identifier, stop writing to the old one in the same release.
- **Name the columns in every `INSERT`,** as the code below does, so that a column that's added later doesn't break your writes.
- **Never alter, drop or rebuild the table,** and never touch rows from other plugins.
- **Don't read or set `PRAGMA user_version`.** The directory names the interface.

### Rules

1. **Open the store the same way every time:**
   1. Create the directory owner-only: `fs.mkdirSync(dir, { recursive: true, mode: 0o700 })`.
   2. Create the file owner-only: `fs.closeSync(fs.openSync(file, 'a', 0o600))`.
   3. Open the file read-write, and set `PRAGMA busy_timeout` to 1000 ms or less.
   4. Run the table definition.

   Keep the busy timeout short. `node:sqlite` is synchronous, so while it waits for a lock, your whole bridge process waits too.
2. **Open the store once and keep the connection.**
3. **Only write rows whose `plugin` is your own package name.**
4. **Write each signal as soon as you know its state,** at startup or later, active or not. Never write `active = 0` as a placeholder before you know: that resolves a page that's still needed, and the next write opens a new one. If your signal names include a device, resolve the signals of devices that are gone once you know every device. The module in [SIGNALS-AGENT.md](SIGNALS-AGENT.md) does that with `clearExcept`.
5. **When a condition changes, insert or update its row,** and set `updated_at` on every write. A new `summary` or a higher `severity` while `active` stays `1` updates the open PagerDuty alert. A lower `severity` sends nothing, and neither does a write that only changes `updated_at`.
6. **To clear a condition, write `active = 0`.** Deleting the row also clears it, but only if this plugin has read that row from the file before: see [a lost file](#how-this-plugin-reads-your-rows). A row never expires, so clear your signals when the user turns signal support off in your plugin.
7. **Write when something changes, not on a timer,** and at most once per second for each signal.

### Code to copy

There are two versions, and both write the same rows:

- **[SIGNALS-AGENT.md](SIGNALS-AGENT.md#module-to-copy)** has the module that plugins use, in TypeScript. It retries a failed write and resolves signals that the plugin no longer owns. Copy it unchanged.
- **[`scripts/reference-writer.js`](../scripts/reference-writer.js)** is the smallest complete writer. It has no dependencies, and you can run it from a terminal. In a plugin, pass `api.user.storagePath()` as its `storageDir`.

### Try it from a terminal

Do this on a test Homebridge install. Run the first command once and restart Homebridge, so that `homebridge-example` shows up under Plugin Signals. Allow it, save, and restart again. Then:

```bash
node scripts/reference-writer.js --storage /path/to/homebridge --plugin homebridge-example --signal door --severity warning --summary "Door open"
node scripts/reference-writer.js --storage /path/to/homebridge --plugin homebridge-example --signal door --clear
```

The first command opens an alert, and the second resolves it.

### How this plugin reads your rows

- **Every 2 seconds,** it checks whether the file changed. It only reads rows when something did.
- **It only reads rows from allowed plugins,** up to 1000, newest first. Rows from other plugins can't crowd yours out.
- **It also reads the name, severity and summary of every plugin's signals,** for the settings screen. There, a summary is only ever a field's starting value.
- **Only a change to `active`, `severity` or `summary` sends anything.** A new `updated_at` on its own doesn't, and neither does a new `summary` once the user has set their own PagerDuty Message for that signal.
- **A row that fails validation is ignored,** with a `debug` log line. If a summary is longer than PagerDuty accepts, the row isn't ignored. The plugin cuts the summary to fit.
- **A read error never resolves an alert.** If the file is missing, locked or damaged, the plugin keeps the last rows it read. It logs a `warn` at most once an hour, and its [delivery sensor](README-DETAILED.md#delivery-sensor) opens if the store stays unreadable. It's normal for the store to be locked for a moment, so in that case the first `warn` only comes when the sensor opens.
- **One bad row can't stop the others.** Even if a value is too large for a JavaScript number, such as `updated_at` in nanoseconds, the plugin can still read the rows.
- **The plugin notices a replaced file.** It checks the file's device and inode numbers on every poll, and opens the file again when they change.
- **A lost file isn't an all-clear.** If the file was deleted or replaced, even while Homebridge was down, each signal that was active stays active until your plugin writes it to the new file. After that, deleting its row clears it as usual.
  - Deleting a row that the new file never had leaves nothing to see, so write `active = 0` instead.
  - If your plugin never writes a signal again, the wait for it ends one hour after this plugin reads your plugin's first row in the new file, or after 12 hours if there is none. The signal then counts as cleared, with a `warn`.
  - The hour starts again when Homebridge restarts. The 12 hours add up across restarts, but each start waits at least an hour, because it starts your plugin too.
  - If the new file is an older copy, a row in it doesn't count as a change if it's older than the last change this plugin read for that signal.
- **Your values are cleaned before they reach a log line.** The plugin replaces control characters and limits the length.

### What PagerDuty receives

If the user leaves the settings alone:

| Event field | Value |
|---|---|
| `dedup_key` | `<source>/<plugin>/<signal>`. `<source>` is the user's `source` setting, `homebridge` by default. |
| `payload.summary` | Your `summary`, with each run of control characters replaced by a space |
| `payload.severity` | Your `severity` |
| `payload.timestamp` | Your `updated_at`. If it's in the future, or more than a year old (as a time in seconds would be), the plugin uses the time that it read the row instead. If it's more than a minute in the future, or more than a year old, the log also names your plugin once, so write Unix milliseconds. |
| `payload.component` | Your `signal` |
| `payload.group` | Your `plugin` |
| `payload.custom_details.origin` | `signal` |

When `active` goes from `1` to `0`, the plugin sends a `resolve` with the same `dedup_key`. [EVENTS-API.md](EVENTS-API.md) shows a complete event.

### What the user can change

The user can change the title and severity of each signal, let it page during maintenance, mute it, or give it a HomeKit switch. See [Settings for each signal](#settings-for-each-signal). When the user sets their own title, your `summary` goes into `custom_details.detail` whenever it's different from that title. None of these settings change the `dedup_key`.

## Security

**Allowing a plugin isn't authentication.** Any process that runs as the Homebridge user can write any `plugin` value. The setting stops a well-behaved plugin from paging people who never asked it to. It doesn't stop harmful code, and it doesn't need to: code that runs as that user can already read `config.json` and the integration key in it.

The plugin creates the `homebridge-pagerduty` directory, and the interface directory inside it, so that only the owner can use them (`0700`). It does the same for the store and its `-wal` and `-shm` files (`0600`). If it finds any of these directories or files with looser permissions, it tightens them and logs that.
