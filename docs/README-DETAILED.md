# homebridge-pagerduty: detailed documentation

The [README](../README.md) covers installation and setup. This page covers everything else.

## Table of Contents

- [Scope](#scope)
- [Accessories in detail](#accessories-in-detail)
- [How alerts behave](#how-alerts-behave)
- [Reliability in detail](#reliability-in-detail)
- [Full configuration reference](#full-configuration-reference)
- [Accessory identity](#accessory-identity)
- [Reading the log](#reading-the-log)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [More](#more)

## Scope

The plugin turns HomeKit state into PagerDuty alerts. It sends `trigger` and `resolve` to the Events API v2, and nothing else.

It does not:

- acknowledge incidents, or read anything from PagerDuty, so a switch never moves because of something that happened in PagerDuty
- send change events, images or links
- change PagerDuty service settings such as auto-resolve or dynamic notifications
- detect that Homebridge itself is down. That needs a monitor outside the install
- detect a deleted or revoked integration key, because PagerDuty answers as if the event was accepted

## Accessories in detail

Every accessory reports Manufacturer `homebridge-pagerduty`, a model name, a serial number generated once and kept, and the plugin version as Firmware.

### Alert switches

Model `Alert Switch`. One `Switch` accessory per level of each configured alert.

On means "this condition is present". A write updates the plugin's saved state and returns at once. Sending to PagerDuty happens afterwards, so a slow or failing PagerDuty never shows as an error in the Home app.

Each level is its own accessory with its own tile.

### Maintenance switch

Model `Maintenance Switch`. Added when `maintenance.switch` is true, and named `PagerDuty Maintenance` unless `maintenance.name` says otherwise. See [Maintenance](#maintenance).

### Delivery sensor

Model `Delivery Sensor`. A `ContactSensor`, added unless `options.deliveryFaultSensor` is false, and named `PagerDuty Delivery` unless `options.deliveryFaultSensorName` says otherwise. **Open means a page is not going out.** A rejected event opens it while other alerts still send, and the log says so. A page that stays unsent, or a signal store that stays unreadable, opens it with `pages are not going out`. Create a Home app notification for it.

It opens when any of these is true, and closes when none is:

- An alert has needed sending for 2 minutes and has not been accepted. Alerts held by maintenance or for flapping do not count.
- PagerDuty rejected an event, and the alert has not changed since.
- The signal store has been unreadable for 5 minutes.

If it is open when Homebridge restarts, it stays open until a page gets through or the store can be read, so a restart in the middle of an outage does not look like a recovery.

Maintenance never opens it on its own. It cannot detect a deleted integration key, because PagerDuty accepts events sent to one.

## How alerts behave

### Alerts and levels

An alert has a stable `id`, a summary and one or more levels. Each level has a severity and is one switch. One alert is one PagerDuty alert.

- **Open:** an alert is open while any of its levels is on.
- **Severity:** the highest severity among the levels that are on.
- **Trigger:** sent when the alert should be open and it is not open in PagerDuty, its severity went up, or its message changed while the severity stayed the same. A message recorded before this plugin stored summaries is left as it is, so an upgrade does not re-page every open alert.
- **Resolve:** sent when no level is on and the alert is open in PagerDuty.
- **Lowering:** turning off a higher level while a lower one stays on sends nothing. PagerDuty does not lower an alert's severity, so the plugin does not try.

The order in which levels turn on does not matter.

### On while already on

Nothing is sent. To page again on purpose, turn the switch off and on.

A repeat On does restart the alert's resolve timer, if it has one.

### Resolve timer

`resolveAfterMinutes` on an alert, `0` for none. The timer starts when any level turns on and restarts on every On write. When it runs out, every level turns off and the alert resolves. Turning all levels off cancels it. Setting it back to `0` cancels a timer that is already running, and the switches stay as they are. The deadline is saved as a time of day, so it survives a restart, and a deadline that passed while Homebridge was down fires at startup. If the clock is corrected while the timer runs, as on a board that starts with the wrong time, the timer still runs for its full length, also when Homebridge restarts in between.

### Maintenance

While the maintenance switch is on:

- New triggers, severity raises and summary updates are held.
- Resolves are always sent.
- Alerts with `bypassMaintenance: true` are not held.
- Signals from other plugins are held too, unless **Page During Maintenance** is checked for that signal.

When maintenance ends, anything still active is sent. A condition that started and ended during maintenance sends nothing.

Maintenance turns itself off after `maintenance.maxMinutes` (default 240, at most 10080), even when the clock is corrected meanwhile. Turning it on or off logs at `info`; turning itself off logs at `warn`. If you set `maintenance.switch` to false while maintenance is on, maintenance ends at the next start and the switch is removed. If the setting cannot be read, such as `"true"` in quotes, the switch stays and shows No Response, and maintenance that is on still turns itself off on time.

### Flapping

An alert that has sent 5 triggers in 10 minutes is flapping, usually because an automation or a sensor keeps turning it on and off. Its next new alert or summary update waits until the oldest of those 5 is 10 minutes old, and then its current state is sent. A severity raise and a resolve always go out at once, so an alert that gets worse still pages at the higher severity. One `warn` names the alert and says how long it waits, once for each spell of flapping.

The point is everyone else's pages. PagerDuty rate-limits each integration key, and a rate limit makes the plugin wait minutes before it sends anything. Without this, one flapping alert could hold up a real page.

### What the plugin does not track

PagerDuty state is never read. If a person resolves the incident while the switch stays on, nothing is sent until the switch changes. Turning the switch off and on then opens a new incident. The same applies when the service auto-resolves it. While an incident is acknowledged, PagerDuty notifies no one again, even when the severity goes up.

### Pages from other plugins

Another Homebridge plugin can page through this one by writing to the [signal store](SIGNALS.md). Each plugin that has written appears under **Plugin Signals** in the settings, with its signals. It can page only after you check **Allow this plugin to page**. For each signal you can change the PagerDuty message and severity, let it page during maintenance, mute it, or add a HomeKit switch. [SIGNALS.md](SIGNALS.md#for-users) explains each setting.

## Reliability in detail

For every alert, the plugin saves two things to disk: what should be true, based on the switches, signal rows, timers and maintenance, and what PagerDuty has accepted. One sender compares the two and sends whatever makes PagerDuty match, one request at a time.

- **Restart:** the next start picks up where the last one stopped. An unsent resolve is sent then.
- **Outage:** nothing is queued. When PagerDuty answers again, the plugin sends the current state. An alert that opened and closed while PagerDuty was unreachable is not sent, and the recovery line counts it. An alert that opens and closes while another request is in flight is not sent either, and nothing counts it.
- **Only an accepted event counts:** an alert is recorded as open in PagerDuty only after PagerDuty accepts it. What is recorded is what was sent, so a severity raised while a request was in flight is still sent afterwards.
- **A lost answer:** if a page was sent but no answer came back, PagerDuty may or may not have it. The page is sent again under the same key, which cannot open a second incident. If the alert closes first, even while Homebridge restarts, a resolve is sent instead, so no incident is left open. A resolve for an alert that never opened is harmless.
- **Rejected events:** a `400`, `413` or `422` means the event itself is wrong. PagerDuty's reason is logged, the delivery sensor opens, and the same event is not sent again. The alert is retried once it changes, after an upgrade, or after the key, region or source changes.
- **Retries:** network errors, server errors, rate limits and any `4xx` that PagerDuty does not send are retried on their own, waiting longer each time. [Status handling](EVENTS-API.md#status-handling) gives each wait.
- **Send order:** resolves go first, then new alerts and severity raises, then summary updates, and a [flapping](#flapping) alert waits.
- **A lost state file:** if the state file cannot be parsed, it is moved aside (the newest few such files are kept, older ones deleted), and the plugin sends a resolve for every alert that should be closed. A resolve for an alert that is not open is harmless. Any other read error, such as a permission problem, stops the platform instead, so the problem is visible.
- **An invalid alert entry is held.** Its switch, its saved state and any open PagerDuty alert stay exactly as they were until the entry is fixed. A typo in a summary cannot resolve a live incident or delete a tile. If the `id` itself is damaged, the plugin cannot tell which alert the entry was, so it holds every alert that is missing from the list until the entry is fixed.
- **A removed alert** (its `id` is gone from the config, and every entry in the list can be read) is resolved if it was open, and its switches are removed.
- **A changed integration key:** PagerDuty ignores a resolve sent on a different key. One `warn` names each alert that was open on the old key, and each one that may be open because PagerDuty's answer to its page never arrived, so you can resolve them by hand. Then the plugin sends anything still active on the new key. The state file stores only a one-way fingerprint of the key.
- **One instance per install:** two copies of the plugin on one storage directory, such as in two child bridges, would overwrite each other's record of what PagerDuty accepted. The plugin holds a lock file while it runs, naming its host and process. A second copy logs an `error`, keeps its accessories at No Response, and starts on its own once the first one stops. If two copies start at the same moment and both take a stale lock, the one that lost notices within 30 seconds, stops sending and waits. A lock left by a crash is taken over at once if its process is gone, and within 5 minutes otherwise, including a lock from another host (another container sharing the storage directory), whose process cannot be checked.

Files written: everything goes in one `homebridge-pagerduty` directory inside the Homebridge storage directory, readable only by its owner. It holds `state.json`, `instance.lock` while the plugin runs, and, once a plugin is allowed or another plugin has created it, `signals-2026-10-24/signals.sqlite` with its `-wal` and `-shm` files. `signals-2026-10-24` names the signal store interface, and is explained in [SIGNALS.md](SIGNALS.md#interface-identifier). The settings screen for Plugin Signals is written to `.homebridge-pagerduty-v1.schema.json` in the storage directory itself, where the Homebridge UI looks for it. The state file is replaced atomically on every change, except new text that another plugin wrote for a signal, which is saved within seconds. Changes that arrive while a write is in progress are merged into the next write. Deleting the directory removes everything the plugin wrote; do that only with no alerts open, because the plugin then forgets what is open in PagerDuty.

## Full configuration reference

### Platform options

| Option | Default | Description |
| --- | --- | --- |
| `name` | `PagerDuty` | Name shown in Homebridge logs. Required by Homebridge |
| `routingKey` | | Events API v2 integration key, 32 letters and digits. Without it the plugin logs one line and starts nothing |
| `region` | `us` | `us` or `eu` |
| `source` | `homebridge` | Sent as the event source and used as the first part of every alert's key. 1–32 letters, digits, dot, underscore or hyphen. Two installs that share one integration key must use different values, or their alerts merge. Changing it pages again for each open alert |
| `alerts` | `[]` | Up to 30 alerts page. Any beyond that are held, like an invalid entry. See [`alerts[]` entries](#alerts-entries) |
| `maintenance.switch` | `false` | Add the maintenance switch |
| `maintenance.name` | `PagerDuty Maintenance` | The maintenance switch's name in HomeKit, up to 64 characters. See [HomeKit names](#homekit-names) |
| `maintenance.maxMinutes` | `240` | Maintenance turns itself off after this long, 15–10080 |
| `signals` | `{}` | Settings for each plugin that writes to the [signal store](SIGNALS.md), keyed by package name, with `@scope/name` stored as `@scope:name`. See [`signals` entries](#signals-entries) |
| `options.deliveryFaultSensor` | `true` | Add the delivery sensor |
| `options.deliveryFaultSensorName` | `PagerDuty Delivery` | The delivery sensor's name in HomeKit, up to 64 characters. See [HomeKit names](#homekit-names) |
| `options.dryRun` | `false` | Log each event that would be sent and send nothing. Accepted state and the key fingerprint stay as they were loaded. After a corrupt state file, the resolves that sweep would send are kept for the next real start |
| `options.diagnosticsInterval` | `0` | Seconds between health lines. `0` is off; 1–29 becomes 30; the maximum is 3600 |
| `options.structuredLogs` | `false` | With diagnostics, also log each report as one JSON line |

### `alerts[]` entries

| Field | Required | Description |
| --- | --- | --- |
| `id` | ✓ | Stable identifier: a lowercase letter, then up to 31 lowercase letters, digits or hyphens. Unique. Changing it creates a new alert and new switches |
| `name` | ✓ | Accessory Prefix, up to 64 characters. Each level's switch is named with it and the severity, such as `Leak Critical`. Also labels the alert in the Homebridge log. A missing name uses the alert `id`, and a longer one is cut to 64 characters, with a `warn`. See [HomeKit names](#homekit-names) |
| `summary` | ✓ | PagerDuty Message, 1–1024 characters. Sent when any of the alert's switches turns on, with that switch's severity |
| `levels` | ✓ | 1–4 levels, each with a different `severity` |
| `resolveAfterMinutes` | | Resolve automatically this many minutes after the last On, 0–10080. `0` (default) is never |
| `bypassMaintenance` | | Page even while maintenance is on (default false) |

Each level takes:

| Field | Required | Description |
| --- | --- | --- |
| `severity` | ✓ | `info`, `warning`, `error` or `critical`. If the service uses alert severity to set urgency, `critical` and `error` are high urgency, and `warning` and `info` are low |

Each level's switch is named `<prefix> <Severity>`, such as `Freezer Warning` and `Freezer Critical`.

**Severity is part of a switch's identity.** Changing it creates a new switch and removes the old one, along with its automations.

### `signals` entries

The Homebridge UI fills these in under **Plugin Signals**. Each plugin entry takes:

| Field | Default | Description |
| --- | --- | --- |
| `allow` | `false` | Let this plugin page. Until it is `true`, the plugin's rows are ignored |
| `signals` | `{}` | Settings for each of its signals, keyed by signal name |

Each signal takes:

| Field | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Page for this signal |
| `summary` | the plugin's text | PagerDuty Message, up to 1024 characters. Blank uses the plugin's text |
| `severity` | `plugin` | The settings screen shows the severity the plugin wrote. `plugin` keeps that severity, including when the plugin changes it. `info`, `warning`, `error` or `critical` replaces it |
| `bypassMaintenance` | `false` | Page even while maintenance is on |
| `switch` | `false` | Add a HomeKit switch for this signal. Up to 20 signal switches work. One past that number is not created. One that already existed is kept but shows No Response, and its signal follows the plugin, whatever the switch was set to by hand |
| `switchName` | the signal name in title case | The switch's name in HomeKit, up to 64 characters. See [HomeKit names](#homekit-names) |

A problem here never stops the plugin, and each one logs a `warn`:

- **`null` counts as not set.** Some tools write it for an empty box.
- **When it is unknown whether a plugin may page, it is held,** like an invalid alert. That is the whole `signals` value, or a plugin's entry, that is not an object, or an `allow` that is not `true` or `false` (`"true"` in quotes, for example). Its open alerts, switches and saved state stay as they were, its switches show No Response, and nothing is sent for it until it is fixed. Treating it as not allowed would resolve live incidents and delete switches with their automations.
- **When only a signal's settings cannot be read, it keeps paging,** and only its switch is kept as it is. That is a plugin's `signals` that is not an object, a signal entry that is not an object, or a `switch` that is not `true` or `false`. The signal pages with the defaults for what could not be read. Its switch shows No Response and, if it had one, keeps following the signal, because treating the box as unchecked would delete it.
- **An `enabled` or `bypassMaintenance` that is not `true` or `false`** uses its default, `true` and `false`.
- **A key that is not a package or signal name is skipped.** No earlier start could have read it either.
- **A bad message, severity or switch name** falls back to its default.

The settings screen keeps a section for every held entry, so saving it does not drop one.

### HomeKit names

HomeKit accepts a name that starts and ends with a letter or digit and holds only letters, digits, spaces and the punctuation `' ’ & ! . _ : ; ( ) / , -`. Another name draws a warning from HomeKit and can stop the Home app from adding the accessory. The settings screen flags such a name, and the plugin fixes it with a `warn`: characters HomeKit does not accept become spaces and the ends are trimmed. An alert's prefix only has to start with a letter or digit, because the severity ends the switch name. A prefix with no letters or digits left uses the alert `id`. A prefix too long for the severity to fit is cut short without an ellipsis.

### A complete example

```json
{
  "platform": "PagerDuty",
  "name": "PagerDuty",
  "routingKey": "<your 32-character integration key>",
  "region": "us",
  "source": "homebridge",
  "alerts": [
    {
      "id": "leak",
      "name": "Leak",
      "summary": "Water leak detected",
      "levels": [{ "severity": "critical" }],
      "bypassMaintenance": true
    },
    {
      "id": "freezer",
      "name": "Freezer",
      "summary": "Freezer temperature is high",
      "levels": [
        { "severity": "warning" },
        { "severity": "critical" }
      ]
    },
    {
      "id": "garage-door",
      "name": "Garage Door",
      "summary": "Garage door left open",
      "levels": [{ "severity": "warning" }],
      "resolveAfterMinutes": 60
    }
  ],
  "maintenance": { "switch": true, "name": "PagerDuty Maintenance", "maxMinutes": 240 },
  "signals": {
    "homebridge-example": {
      "allow": true,
      "signals": {
        "sump-high": { "summary": "Sump level high", "severity": "error", "switch": true, "switchName": "Sump" }
      }
    }
  },
  "options": {
    "deliveryFaultSensor": true,
    "deliveryFaultSensorName": "PagerDuty Delivery",
    "dryRun": false,
    "diagnosticsInterval": 0,
    "structuredLogs": false
  }
}
```

### How a bad config is handled

- **`null` counts as not set,** for every setting. Some tools write it for an empty box.
- **No `routingKey`:** one `info` line, nothing started, cached accessories kept.
- **A config that cannot be used** (a malformed key, a `source` that is set but invalid, `alerts` that is not a list): the reasons are logged at `error`, the platform stops, and cached accessories are kept. They show No Response until it is fixed. A guessed `source` could merge your alerts with another install's, so an invalid one is not replaced.
- **A blank or `null` `source`:** `homebridge` is used, with a `warn`. If you had set a different `source`, each open alert pages again under the new one. If another install that shares the integration key also uses `homebridge`, the alerts of the two installs merge, so set `source` on each.
- **One bad alert entry with a usable `id`:** that alert is held (see [Reliability in detail](#reliability-in-detail)), with a `warn` that names the problem.
- **An entry with no usable `id`, or a repeated `id`:** skipped with a `warn`. It may be an alert you already had, so every alert that is missing from the list is held until the entry is fixed: its switches show No Response, and nothing is sent or removed for it. To remove an alert, delete its whole entry.
- **A `maintenance` or `maintenance.switch` that cannot be read:** the maintenance switch is kept and shows No Response, with a `warn`.
- **Any other checkbox that is not `true` or `false`,** such as `"dryRun": "true"` in quotes: its default is used, with a `warn`. For `dryRun` that means real pages are sent.
- **Out-of-range numbers:** clamped, with a `warn`.
- **An unusable maintenance switch or delivery sensor name** (too long, not text, or with control characters): the default name is used, with a `warn`.
- **A name HomeKit would refuse:** fixed as [HomeKit names](#homekit-names) describes, with a `warn`.
- **An alert `name` that is missing, not text, too long or has control characters:** a missing name or one that is not text uses the alert `id`, control characters are replaced like other characters HomeKit refuses, and a name longer than 64 characters is cut to fit. Each fix logs a `warn` that names the alert. An alert is never held for its name, so it still pages.
- **A `signals` entry that cannot be read:** held, or its switch kept, as [`signals` entries](#signals-entries) describes.

## Accessory identity

A switch's identity is its alert `id` and its severity. A signal switch's identity is the plugin's package name and the signal name. The maintenance switch and the delivery sensor each have a fixed identity, whatever they are named. A display name never enters identity, so renaming keeps the room and the automations. The startup report notes each rename, for example `Alert switch: leak (critical; renamed Water Leak Critical to Leak Critical)`.

Cached accessories are adopted at startup, never recreated. Only removing an alert's `id` from the config removes its switches. A signal switch is removed when its box is unchecked, its signal is muted, its plugin is no longer allowed, or its signal entry is deleted. A held alert, a held signal, a held maintenance switch and a signal switch past the limit of 20 keep their accessories. While there is any of those, a cached accessory whose saved identity is damaged is kept too and shows No Response, because it may be one of them.

Only one `PagerDuty` platform is supported per Homebridge. A second block in the same process logs an error and disables itself. A second copy in another child bridge waits for the [instance lock](#reliability-in-detail).

## Reading the log

| Line | Level | Meaning |
| --- | --- | --- |
| `Starting vX.Y.Z: region US, source homebridge, plugins allowed 2` | info | Startup has begun. `(dry run: nothing is sent)` follows the version in dry-run mode. The count of allowed plugins appears when there are any |
| `Alert switch: freezer (warning, critical)` | info | One line for each alert at startup: its `id` and the severity of each level. The PagerDuty message is not logged. `; new` joins the brackets when its switches were added on this start (or `; new Freezer Critical` when only some were), and `; renamed Freezer Critical to Chest Freezer Critical` when the accessory prefix changed |
| `Signals from homebridge-example: flood, sump-high; muted: flood` | info | One line for each plugin that writes signals or is allowed, with the signal names it has written. `none written yet` means it has written nothing so far. `not allowed, so nothing is paged` means you have not allowed it. `muted: ...` lists signals with Page for this signal turned off |
| `Signal switch: Sump (new) for homebridge-example/sump-high` | info | A signal switch, at startup, with the signal it follows |
| `Sump: switched on` | info | Someone turned a signal switch on or off in HomeKit. On pages with that signal's settings. Off resolves the alert, and it pages again the next time the plugin raises the signal |
| `Maintenance switch: PagerDuty Maintenance; turns off after 240 min` | info | The maintenance switch, at startup. The delivery sensor gets a `Delivery sensor:` line. `(new)` follows the name when the accessory was added on this start, and `(renamed from ...)` when its name changed |
| `Platform ready` | info | Startup finished and everything is running. It follows the `Diagnostics start` line when diagnostics are on. If this line is missing, look for an `error` above it |
| `Freezer Warning: switched on` | info | A switch changed |
| `Freezer: trigger sent (warning)` | info | PagerDuty accepted a trigger |
| `Freezer: resolve sent` | info | PagerDuty accepted a resolve |
| `Garage Door: resolve timer expired; switched off` | info | The resolve timer ran out |
| `Garage Door: resolve timer cancelled; resolveAfterMinutes is 0` | info | The timer was turned off in config while one was still running. The switches stay as they are |
| `maintenance on: new pages are held for up to 240 min; resolves still go out` | info | Maintenance started |
| `maintenance off: sending anything still active` | info | Maintenance ended |
| `maintenance turned itself off after 240 min; paging is back on` | warn | `maintenance.maxMinutes` ran out |
| `PagerDuty is not reachable (...); retrying in 5s` | warn | Network or server error. Repeated at most hourly |
| `PagerDuty is rate limiting events (HTTP 429); retrying in 45s` | warn | Rate limited |
| `PagerDuty refused the request (HTTP 403); retrying in 45s` | warn | A `4xx` that PagerDuty does not send, likely from a proxy or network filter in front of it. Retried like a rate limit |
| `Leak: 5 triggers in 10 min; holding new triggers for up to 4 min, then sending the current state. Resolves still go out` | warn | The alert is [flapping](#flapping) |
| `PagerDuty recovered after 3 min` | info | Answering again. May add how many alerts opened and closed meanwhile |
| `Leak: PagerDuty rejected the trigger: ... Not retried until the alert changes` | warn | PagerDuty refused the event |
| `PagerDuty answered 200 rather than 202; treated as accepted` | warn | An undocumented success status |
| `PagerDuty rejected a page; delivery sensor open. Other pages still send` | warn | The delivery sensor opened because one event was rejected. Other alerts still send |
| `pages are not going out; delivery sensor open` | warn | The delivery sensor opened because a page is stuck or the signal store is unreadable |
| `pages are going out again; delivery sensor closed` | info | It closed |
| `alert garage-door is held until fixed (nothing is sent or removed): ...` | warn | An invalid alert entry |
| `until the alerts entry above is fixed, every alert that is missing from the list is held, ...` | warn | An `alerts` entry could not be identified. The line above it says which one. The startup report adds `Alerts missing from the list are held` |
| `maintenance.switch is not true or false; the maintenance switch is kept as it is until fixed` | warn | A maintenance setting that cannot be read |
| `options.dryRun is not true or false; using false` | warn | A checkbox that cannot be read. The line names the value in use |
| `the integration key changed while 1 alert(s) were open: ...` | warn | Resolve the named alerts in PagerDuty by hand. PagerDuty never answered for an alert listed as `may be open`, so check whether it is |
| `state file was unreadable; moved aside and starting empty: ...` | warn | Followed by a resolve sweep |
| `sending resolve for 4 alert(s) the lost state file may have left open` | warn | The resolve sweep |
| `signal store unavailable (...); keeping the last rows read` | warn | A read error. Nothing is cleared. A locked store (`busy`) logs this only after 5 minutes, when the delivery sensor opens |
| `signal store: homebridge-example wrote an updated_at that is not a time in Unix milliseconds; using the time it was read` | info | That plugin writes its times in seconds or nanoseconds. Its signals still work. Tell its author |
| `signal store: the file is new; 2 active signal(s) stay as they were while waiting for their plugins to write them again` | info | The store file was deleted or replaced. Its missing rows are not read as cleared |
| `signal store: homebridge-example has not written 1 active signal(s) again since the file was lost; counting as cleared: ...` | warn | The wait is over, and the named signals' alerts resolve, except one whose switch someone has turned on by hand since. The wait lasts an hour once that plugin has written to the new file, and 12 hours while it has written nothing. The 12 hours add up across restarts, but each start waits at least an hour. If a condition is still there, check that plugin: when it writes the signal, it pages again |
| `signal store: homebridge-example/sump-high has been active for 3 days. ...` | warn | Logged at startup for a signal that has been active for a day or more. If the plugin that wrote it was removed, see [Troubleshooting](#troubleshooting) |
| `signal store: homebridge-example writes signals; allow it under Plugin Signals to page for it` | info | A plugin writes signals but is not allowed. Allow it to let it page |
| `could not update the settings screen (...); Plugin Signals may be out of date` | warn | The settings screen file could not be written. Paging is not affected |
| `at most 20 signal switches are created; skipped ...` | warn | More than 20 signals have Create HomeKit Switch checked. The named ones get no switch but still page. If one of them had a switch, it is kept but shows No Response, and its signal follows the plugin |
| `alert leak: name #1 Leak is not a valid HomeKit name; using 1 Leak` | warn | A name HomeKit would refuse, fixed. Optional names log `maintenance.name ...` and the like |
| `signals.homebridge-example.allow is not true or false; held until fixed (nothing is sent or removed)` | warn | A `signals` entry that leaves unknown whether the plugin may page. The startup report adds `Signals from homebridge-example held until its entry is fixed` |
| `signals.homebridge-example.signals.door.switch is not true or false; the signal still pages, and its switch is kept as it is until fixed` | warn | A signal's settings that cannot be read. The startup report adds `Signal switch of homebridge-example/door kept as it is until its entry is fixed` |
| `another homebridge-pagerduty instance (pid 1234) is using this storage directory. ...` | error | A second copy of the plugin is running on this install. This one waits, and logs `the other instance is gone; starting` when it can start. `pid 1234 on other-host` names an owner on another host |
| `another homebridge-pagerduty instance (pid 1234) took this storage directory's lock. ...` | error | Two copies started together, and this one lost the lock. It stops sending and waits, like the line above |
| `tightened /path/to/homebridge-pagerduty/signals-2026-10-24/signals.sqlite-wal to owner-only` | info | A store file had a looser mode |

Names and values that come from config or from other plugins are escaped and length-capped before they reach the log.

### Diagnostics (optional)

Set `options.diagnosticsInterval` to log a health line on a schedule:

```text
Health: healthy | open 1 | pending 0 | held 0 | store ok | api p50 120ms p95 300ms (req 3, err 0)
```

- `open`: alerts that PagerDuty has accepted as open.
- `pending`: alerts waiting to be sent.
- `held`: alerts held by maintenance.
- `damped`: alerts whose new alert or summary update waits because they are [flapping](#flapping). Shown only when there are any.
- `store`: shown only when a plugin is allowed to page.
- `api`: request latency over the last 200 requests, and requests and errors since the previous line.

When health changes, the plugin logs a line such as `Health degraded: degraded [pagerDutyUnreachable]` at `warn`, or `Health recovered: healthy` at `info`. The reasons are `deliveryFault`, `pagerDutyUnreachable`, `eventRejected`, `signalStoreUnreadable` and `stateUnwritable`. The last means the state file cannot be saved: paging continues, but check that the storage directory is writable and not full. A `Diagnostics start` and `Diagnostics stop` line include a summary of the configuration as it runs after validation, so a clamped or defaulted value shows as the value in use. The integration key is shown only as present.

With `options.structuredLogs`, each report is also logged as one JSON line for log tooling.

## Troubleshooting

1. **The switch turns on but nothing appears in PagerDuty, and the log says `trigger sent`.** PagerDuty accepted the event. Check that the key belongs to an **Events API v2** integration on the service you are watching, that the integration and service are enabled, and that no PagerDuty maintenance window is active. PagerDuty accepts events for a deleted key without complaint.
2. **`no routingKey set; PagerDuty is not started`.** Add the integration key.
3. **`routingKey is not a 32-character PagerDuty integration key`.** Copy the **Integration Key** from the Events API v2 integration, not a REST API key or a service ID.
4. **`platform disabled; cached accessories kept`.** The lines before it say what is wrong. Your switches show No Response until it is fixed. Nothing has been removed.
5. **`alert <id> is held until fixed`.** One alert entry has a problem, and the line says what. That alert sends nothing and keeps its switch until you fix the entry.
6. **`PagerDuty rejected the trigger`.** PagerDuty refused the event, and the reason follows in the same line. The alert is tried again when it changes.
7. **`PagerDuty is not reachable`, `PagerDuty is rate limiting events` or `PagerDuty refused the request`.** The plugin retries on its own, and logs one line when PagerDuty answers again. A refused request that keeps coming back usually means a proxy or network filter is blocking `events.pagerduty.com`.
8. **The delivery sensor is open.** Pages are not going out. The log shows a rejected event or an unreachable PagerDuty, or says that the signal store has been unreadable for 5 minutes.
9. **An EU account.** Set `region` to `eu`. PagerDuty forwards EU keys sent to the US host, but recommends the EU host.
10. **A switch disappeared.** Its alert `id` or level `severity` changed, which makes it a new switch. Names can change freely. If a switch shows No Response instead, look for `held` or `kept` in the log.
11. **An incident stays open after the switch turned off.** Check the log for `resolve sent`. If it is there, a PagerDuty maintenance window probably dropped the resolve, or the key changed since the trigger. Resolve the incident in PagerDuty. If the alert belongs to a signal, the plugin that wrote it may be gone: a signal stays active until its plugin clears it, so turn off **Allow this plugin to page** for it, and its alerts resolve.
12. **The severity went down in HomeKit but not in PagerDuty.** PagerDuty never lowers an alert's severity.
13. **No one was notified for a severity raise.** Either the incident was acknowledged, or both severities have the same urgency: `info` and `warning` are both low, and `error` and `critical` are both high.
14. **`the integration key changed while ... open`.** Resolve the named alerts in PagerDuty. The plugin cannot.
15. **`saved state could not be loaded`.** The platform stopped rather than starting empty and losing track of open alerts. Check the permissions on the `homebridge-pagerduty` directory and the `state.json` inside it.
16. **A plugin writes signals but nothing pages.** Check **Allow this plugin to page** for it under Plugin Signals, and check that its signals have Page for this signal turned on. The log names any plugin that writes signals but is not allowed.
17. **A plugin does not appear under Plugin Signals.** It appears only after it has written to the store and this plugin has restarted. Turn on PagerDuty support in the other plugin, restart Homebridge, then reopen the settings.
18. **`ExperimentalWarning: SQLite is an experimental feature`.** Node 22 prints this once when the signal store opens. It is harmless.
19. **`a second PagerDuty platform is configured`.** Remove the extra `PagerDuty` block from `config.json`.
20. **`another homebridge-pagerduty instance (pid ...) is using this storage directory` or `took this storage directory's lock`.** The plugin is configured in two bridges, or in two containers that share one storage directory. Remove it from one. If no other copy is running, the lock clears itself within 5 minutes.
21. **`... triggers in 10 min; holding new triggers`.** An automation or a sensor is turning the alert on and off. Fix the automation, or add a condition so it does not repeat.
22. **`held until fixed (nothing is sent or removed)` or `kept as it is until fixed` for a `signals` entry.** Open the plugin settings and save them, or fix the named value in `config.json`. `true` and `false` must not be in quotes.

To check the whole path from a terminal, without Homebridge, see [`scripts/README.md`](../scripts/README.md).

## Security

The integration key lives in the Homebridge config file, like every Homebridge credential. It is never written to the log, the diagnostics output or an accessory's cache, and only its SHA-256 fingerprint is saved in the state file. PagerDuty's error responses are redacted before they are logged. The only network destination is the PagerDuty Events host for your region, over HTTPS, with redirects refused.

Allowing a plugin is not authentication. See [SIGNALS.md](SIGNALS.md#security) and [SECURITY.md](../SECURITY.md).

## More

- [README](../README.md)
- [Signal store](SIGNALS.md)
- [Signal store for coding agents](SIGNALS-AGENT.md)
- [Events API reference](EVENTS-API.md)
- [Development](../DEVELOPMENT.md)
- [Report Issues](https://github.com/tbaur/homebridge-pagerduty/issues)
