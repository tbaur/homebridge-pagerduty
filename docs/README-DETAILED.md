# homebridge-pagerduty: detailed documentation

The [README](../README.md) shows you how to install the plugin and set it up. This page covers everything else.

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

It doesn't:

- acknowledge incidents, or read anything from PagerDuty, so a switch never moves because of something that happened in PagerDuty
- send change events, images or links
- change PagerDuty service settings such as auto-resolve or dynamic notifications
- notice that Homebridge itself is down. For that, you need a monitor that runs somewhere else
- detect a deleted or revoked integration key, because PagerDuty answers as if it accepted the event

## Accessories in detail

Every accessory shows the Manufacturer `homebridge-pagerduty`, a model name, a serial number that's generated once and then kept, and the plugin version as Firmware.

### Alert switches

The model is `Alert Switch`. Each level of each alert you configure is one `Switch` accessory.

On means "this condition is present". When someone turns the switch on or off, the plugin updates its saved state and answers at once. It sends to PagerDuty afterwards, so a slow or failing PagerDuty never shows up as an error in the Home app.

Each level is its own accessory with its own tile.

### Maintenance switch

The model is `Maintenance Switch`. You get one if `maintenance.switch` is true. It's named `PagerDuty Maintenance`, unless you set `maintenance.name`. See [Maintenance](#maintenance).

### Delivery sensor

The model is `Delivery Sensor`. It's a `ContactSensor`, and you get one unless `options.deliveryFaultSensor` is false. It's named `PagerDuty Delivery`, unless you set `options.deliveryFaultSensorName`. **When it's open, a page isn't going out.** Create a Home app notification for it.

If PagerDuty rejects an event, the sensor opens, other alerts still send, and the log says so. If a page stays unsent, or the signal store stays unreadable, the sensor opens and the log says `pages are not going out`.

It opens when any of these is true, and closes when none of them is:

- An alert has been waiting to be sent for 2 minutes, and PagerDuty hasn't accepted it. Alerts that are held by maintenance or for flapping don't count.
- PagerDuty rejected an event, and the alert hasn't changed since.
- The signal store has been unreadable for 5 minutes.

If the sensor is open when Homebridge restarts, it stays open until the reason is gone: nothing is waiting to be sent anymore, the store can be read, or the rejected alert has changed. A restart in the middle of an outage therefore doesn't look like a recovery.

Maintenance never opens the sensor on its own. The sensor can't detect a deleted integration key, because PagerDuty accepts events for one.

## How alerts behave

### Alerts and levels

An alert has an `id` that stays the same, a summary, and one or more levels. Each level has a severity and is one switch. However many levels an alert has, it's one alert in PagerDuty.

- **Open:** an alert is open while any of its levels is on.
- **Severity:** the highest severity among the levels that are on.
- **Trigger:** the plugin sends one when the alert should be open but, as far as the plugin knows, isn't open in PagerDuty, when its severity goes up, or when its message changes while the severity stays the same. If an alert was opened before this plugin stored summaries, its message doesn't count as changed, so an upgrade doesn't page again for every open alert.
- **Resolve:** the plugin sends one when no level is on and the alert is open in PagerDuty.
- **Lowering:** if you turn off a higher level while a lower one stays on, the plugin sends nothing. PagerDuty doesn't lower an alert's severity, so the plugin doesn't try.

It doesn't matter in which order the levels turn on.

### On while already on

The plugin sends nothing. To page again on purpose, turn the switch off and on.

But turning on a switch that's already on does restart the alert's resolve timer, if it has one.

### Resolve timer

Set `resolveAfterMinutes` on an alert, or `0` for no timer. The timer starts when any level turns on, and it starts again every time a level is turned on, even one that was on already. When the time runs out, every level turns off and the alert resolves.

If you turn off all the levels, the timer is canceled. If you set `resolveAfterMinutes` back to `0`, that cancels a timer that's already running, and the switches stay as they are.

The plugin saves the deadline as a date and time, so it survives a restart. If the deadline passes while Homebridge is down, the timer fires at startup. If the clock is corrected while the timer runs, as on a board that starts with the wrong time, the timer still runs for its full length. On Linux, that's also true when Homebridge restarts in between.

### Maintenance

While the maintenance switch is on:

- The plugin holds new triggers, severity raises and summary updates.
- It always sends resolves.
- It doesn't hold alerts with `bypassMaintenance: true`.
- It holds signals from other plugins too, unless **Page During Maintenance** is checked for that signal.

When maintenance ends, the plugin sends anything that's still active. If a condition started and ended during maintenance, the plugin sends nothing for it.

Maintenance turns itself off after `maintenance.maxMinutes` (240 by default, 10080 at most), even if the clock is corrected in the meantime. Turning it on or off logs an `info` line. When it turns itself off, the log has a `warn`.

If you set `maintenance.switch` to false while maintenance is on, maintenance ends at the next start and the switch is removed. If the plugin can't read the setting, such as `"true"` in quotes, the switch stays and shows No Response, and maintenance that's on still turns itself off on time.

### Flapping

An alert that has sent 5 triggers in 10 minutes is flapping, usually because an automation or a sensor keeps turning it on and off. Its next new alert or summary update waits until the oldest of those 5 is 10 minutes old, and then the plugin sends its current state. A severity raise and a resolve don't wait for that, so an alert that gets worse still pages at the higher severity. For each period of flapping, the log has one `warn` that names the alert and says how long it waits.

This protects the pages of your other alerts. PagerDuty has a rate limit for each integration key. Once the plugin hits that limit, it waits minutes before it sends anything. Without this, one flapping alert could hold up a real page.

### What the plugin does not track

The plugin never reads the state of an incident from PagerDuty. If a person resolves the incident while the switch stays on, the plugin sends nothing until the switch changes. Turning the switch off and on then opens a new incident. The same is true when the service auto-resolves the incident. While an incident is acknowledged, PagerDuty doesn't notify anyone again, even when the severity goes up.

### Pages from other plugins

Another Homebridge plugin can page through this one by writing to the [signal store](SIGNALS.md). Each plugin that has written to it shows up under **Plugin Signals** in the settings, with its signals. It can only page after you check **Allow this plugin to page**. For each signal, you can change the PagerDuty message and severity, let it page during maintenance, mute it, or add a HomeKit switch. [SIGNALS.md](SIGNALS.md#for-users) explains each setting.

## Reliability in detail

For every alert, the plugin saves two things to disk: what should be true, based on the switches, signal rows, timers and maintenance, and what PagerDuty has accepted. One sender compares the two and sends whatever is needed to make PagerDuty match, one request at a time.

- **Restart:** the plugin picks up where it stopped. If there's a resolve it hadn't sent yet, it sends it then.
- **Outage:** the plugin doesn't queue anything. When PagerDuty answers again, it sends the current state. An alert that opened and closed while PagerDuty couldn't be reached isn't sent, and the recovery line in the log counts it. An alert that opens and closes while another request is in flight isn't sent either, and nothing counts it.
- **Only an accepted event counts:** the plugin only records an alert as open in PagerDuty after PagerDuty accepts it. It records what it sent, so if the severity goes up while a request is in flight, the plugin still sends that afterwards.
- **A lost answer:** if the plugin sent a page but no answer came back, PagerDuty may or may not have it. The plugin sends the page again under the same key, which can't open a second incident. If the alert closes first, even while Homebridge restarts, the plugin sends a resolve instead, so no incident is left open. A resolve for an alert that never opened does no harm.
- **Rejected events:** a `400`, `413` or `422` means the event itself is wrong. The plugin logs PagerDuty's reason, opens the delivery sensor, and doesn't send the same event again. It tries the alert again once the alert changes, after an upgrade, or after the key, region or source changes.
- **Retries:** after a network error, a server error, a rate limit, or any other `4xx`, the plugin tries again by itself, and waits longer each time. [Status handling](EVENTS-API.md#status-handling) gives each wait.
- **Send order:** resolves go first, then new alerts and severity raises, then summary updates. A [flapping](#flapping) alert waits.
- **A lost state file:** if the plugin can't parse the state file, it moves the file aside and sends a resolve for every alert that should be closed. A resolve for an alert that isn't open does no harm. The plugin keeps the newest few of these files and deletes the older ones. Any other read error, such as a permission problem, stops the platform instead, so you can see that there's a problem.
- **An invalid alert entry is held.** Until you fix the entry, the plugin sends nothing for that alert: it doesn't page, and it doesn't resolve. Its switches show No Response. The switches, the saved state and any open PagerDuty alert stay exactly as they were, so a typo in a summary can't resolve a live incident or delete a tile. If the `id` itself is damaged, the plugin can't tell which alert the entry was, so it holds every alert that's missing from the list until you fix the entry.
- **A removed alert** is one whose `id` is gone from the config, while the plugin can identify every entry that's in the list. The plugin resolves it if it was open, and removes its switches.
- **A changed integration key:** PagerDuty ignores a resolve that's sent on a different key. One `warn` names each alert that was open on the old key, and each one that may be open because PagerDuty's answer to its page never arrived, so you can resolve them by hand. Then the plugin uses the new key to send anything that's still active. The state file only has a one-way fingerprint of the key.
- **One instance per install:** two copies of the plugin on one storage directory, such as in two child bridges, would overwrite each other's record of what PagerDuty accepted. To prevent that, the plugin holds a lock file while it runs, which names its host and process.
  - A second copy logs an `error`, keeps its accessories at No Response, and starts by itself once the first one stops.
  - If two copies start at the same moment and both take a stale lock, the one that lost notices within 30 seconds, stops sending and waits.
  - If a crash left a lock behind, the plugin takes it over at once if the crashed process is gone, and within 5 minutes otherwise. The second case includes a lock from another host, such as another container that shares the storage directory, because the plugin can't check a process there.

The plugin keeps its files in one `homebridge-pagerduty` directory inside the Homebridge storage directory, and only the owner can read it. It has `state.json`, and `instance.lock` while the plugin runs. It also has the signal store, `signals-2026-10-24/signals.sqlite` with its `-wal` and `-shm` files, once you've allowed a plugin or another plugin has created the store. `signals-2026-10-24` is the name of the signal store interface, and [SIGNALS.md](SIGNALS.md#interface-identifier) explains it.

One file is somewhere else: the settings screen for Plugin Signals. The plugin writes it to `.homebridge-pagerduty-v1.schema.json` in the storage directory itself, because the Homebridge UI looks for it there.

The plugin replaces the state file atomically on every change. The exception is new text that another plugin wrote for a signal, which is saved within seconds. If changes arrive while a write is in progress, they go into the next write.

If you delete the `homebridge-pagerduty` directory, everything the plugin saved is gone, except the settings screen. Only do that when no alerts are open, because the plugin then forgets what's open in PagerDuty.

## Full configuration reference

### Platform options

| Option | Default | Description |
| --- | --- | --- |
| `name` | `PagerDuty` | The name you see in the Homebridge log. Homebridge requires it |
| `routingKey` | | The Events API v2 integration key, 32 letters and digits. Without it, the plugin logs one line and starts nothing |
| `region` | `us` | `us` or `eu` |
| `source` | `homebridge` | The event source in PagerDuty, and the first part of every alert's key. 1–32 letters, digits, dot, underscore or hyphen. Two installs that share one integration key must use different values, or their alerts merge. If you change it, each open alert pages again |
| `alerts` | `[]` | Up to 30 alerts page. Any beyond that are held, like an invalid entry. See [`alerts[]` entries](#alerts-entries) |
| `maintenance.switch` | `false` | Add the maintenance switch |
| `maintenance.name` | `PagerDuty Maintenance` | The maintenance switch's name in HomeKit, up to 64 characters. See [HomeKit names](#homekit-names) |
| `maintenance.maxMinutes` | `240` | Maintenance turns itself off after this many minutes, 15–10080 |
| `signals` | `{}` | Settings for each plugin that writes to the [signal store](SIGNALS.md), by package name, with `@scope/name` stored as `@scope:name`. See [`signals` entries](#signals-entries) |
| `options.deliveryFaultSensor` | `true` | Add the delivery sensor |
| `options.deliveryFaultSensorName` | `PagerDuty Delivery` | The delivery sensor's name in HomeKit, up to 64 characters. See [HomeKit names](#homekit-names) |
| `options.dryRun` | `false` | Log each event that would be sent, and send nothing. The record of what PagerDuty accepted and the key fingerprint stay as they were loaded. If the state file was corrupt, the plugin saves the resolves that it would have sent, and sends them at the next real start |
| `options.diagnosticsInterval` | `0` | Seconds between health lines. `0` is off, 1–29 becomes 30, and the maximum is 3600 |
| `options.structuredLogs` | `false` | With diagnostics, also log each report as one JSON line |

### `alerts[]` entries

| Field | Required | Description |
| --- | --- | --- |
| `id` | ✓ | An identifier that you never change: a lowercase letter, then up to 31 lowercase letters, digits or hyphens. It must be unique. If you do change it, you get a new alert and new switches |
| `name` | ✓ | The Accessory Prefix, up to 64 characters. Each level's switch is named with it and the severity, such as `Leak Critical`. The Homebridge log also uses it for the alert. If it's missing, the plugin uses the alert `id`, and if it's too long, the plugin cuts it to 64 characters. Both log a `warn`. See [HomeKit names](#homekit-names) |
| `summary` | ✓ | The PagerDuty Message, 1–1024 characters. The plugin sends it when any of the alert's switches turns on, with that switch's severity |
| `levels` | ✓ | 1–4 levels, each with a different `severity` |
| `resolveAfterMinutes` | | Resolve automatically this many minutes after the last On, a whole number, 0–10080. `0` (the default) means never. With any other value, the alert is held and doesn't page. See [How a bad config is handled](#how-a-bad-config-is-handled) |
| `bypassMaintenance` | | Page even while maintenance is on (default false) |

Each level has:

| Field | Required | Description |
| --- | --- | --- |
| `severity` | ✓ | `info`, `warning`, `error` or `critical`. If the service uses alert severity to set urgency, `critical` and `error` are high urgency, and `warning` and `info` are low |

Each level's switch is named `<prefix> <Severity>`, such as `Freezer Warning` and `Freezer Critical`.

**Severity is part of a switch's identity.** If you change it, you get a new switch, and the old one is removed along with its automations.

### `signals` entries

The Homebridge UI fills these in under **Plugin Signals**. Each plugin entry has:

| Field | Default | Description |
| --- | --- | --- |
| `allow` | `false` | Let this plugin page. Until it's `true`, the plugin's rows are ignored |
| `signals` | `{}` | Settings for each of its signals, by signal name |

Each signal has:

| Field | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Page for this signal |
| `summary` | the plugin's text | The PagerDuty Message, up to 1024 characters. Leave it blank to use the plugin's text |
| `severity` | `plugin` | The settings screen shows the severity the plugin wrote. `plugin` follows the plugin, so if the plugin changes the severity, pages use the new one. `info`, `warning`, `error` or `critical` replaces it |
| `bypassMaintenance` | `false` | Page even while maintenance is on |
| `switch` | `false` | Add a HomeKit switch for this signal. Up to 20 signal switches work. One past that number isn't created. If it already existed, it's kept but shows No Response, and its signal follows the plugin, whatever the switch was set to by hand |
| `switchName` | the signal name in title case | The switch's name in HomeKit, up to 64 characters. See [HomeKit names](#homekit-names) |

A mistake in here never stops the plugin, and each one logs a `warn`:

- **`null` counts as not set.** Some tools write it for an empty box.
- **If the plugin can't tell whether another plugin may page, it holds that plugin,** like an invalid alert. That happens when the whole `signals` value isn't an object (then every plugin is held), when a plugin's entry isn't an object, or when an `allow` isn't `true` or `false` (`"true"` in quotes, for example). That plugin's open alerts, switches and saved state stay as they were, its switches show No Response, and nothing is sent for it until you fix it. If this plugin treated it as not allowed, live incidents would resolve, and switches would be deleted with their automations.
- **If only a signal's settings can't be read, the signal keeps paging,** and only its switch is kept as it is. That happens when a plugin's `signals` isn't an object, a signal entry isn't an object, or a `switch` isn't `true` or `false`. The signal pages with the defaults for whatever couldn't be read. If it had a switch, the switch shows No Response and keeps following the signal. If the plugin treated the box as unchecked, it would delete the switch.
- **If an `enabled` or `bypassMaintenance` isn't `true` or `false`,** the plugin uses the default, which is `true` for `enabled` and `false` for `bypassMaintenance`.
- **A key that isn't a package or signal name is skipped.** No earlier start could have read it either.
- **For a bad message, severity or switch name,** the plugin uses the default.

The settings screen keeps a section for every held entry, so you don't lose one when you save.

### HomeKit names

HomeKit accepts a name that starts and ends with a letter or digit, and that only has letters, digits, spaces and the punctuation `' ’ & ! . _ : ; ( ) / , -` in it. Any other name gets a warning from HomeKit and can stop the Home app from adding the accessory.

The settings screen points out a name like that. The plugin fixes it and logs a `warn`: characters that HomeKit doesn't accept become spaces, and the ends are trimmed. An alert's prefix only has to start with a letter or digit, because the severity ends the switch name. If a prefix has no letters or digits left, the plugin uses the alert `id`. If a prefix is so long that the severity doesn't fit, the plugin cuts it short, without an ellipsis.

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
- **No `routingKey`:** the plugin logs one `info` line, starts nothing, and keeps the cached accessories.
- **A config that the plugin can't use** (a malformed key, a `source` that's set but invalid, or `alerts` that isn't a list): the plugin logs the reasons at `error` and stops the platform. It keeps the cached accessories, and they show No Response until you fix the config. The plugin doesn't guess a replacement for an invalid `source`, because a guess could merge your alerts with another install's.
- **A blank or `null` `source`:** the plugin uses `homebridge` and logs a `warn`. If you had set a different `source`, each open alert pages again under the new one. If another install that shares the integration key also uses `homebridge`, the alerts of the two installs merge, so set `source` on each.
- **One bad alert entry with a usable `id`:** the plugin holds that alert, so it doesn't page until you fix the entry (see [Reliability in detail](#reliability-in-detail)). A `warn` names the problem.
- **An entry with no usable `id`, or a repeated `id`:** the plugin skips it and logs a `warn`. The entry may be an alert you already had, so the plugin holds every alert that's missing from the list until you fix the entry. The switches of those alerts show No Response, and nothing is sent or removed for them. To remove an alert, delete its whole entry.
- **A `maintenance` or `maintenance.switch` that can't be read:** the plugin keeps the maintenance switch, which shows No Response, and logs a `warn`.
- **Any other checkbox that isn't `true` or `false`,** such as `"dryRun": "true"` in quotes: the plugin uses the default and logs a `warn`. For `dryRun`, that means it sends real pages.
- **A number that's out of range:** the plugin uses the nearest limit and logs a `warn`. `resolveAfterMinutes` is different. If it isn't a whole number in its range, the alert entry is invalid and the plugin holds that alert: until you fix the number, the alert doesn't page, and it doesn't resolve if it's already open. Your other alerts keep working.
- **A maintenance switch or delivery sensor name that the plugin can't use** (too long, not text, or with control characters): the plugin uses the default name and logs a `warn`.
- **A name HomeKit would refuse:** the plugin fixes it, as [HomeKit names](#homekit-names) describes, and logs a `warn`.
- **An alert `name` that's missing, isn't text, is too long or has control characters:** if it's missing or isn't text, the plugin uses the alert `id`. It replaces control characters in the same way as other characters HomeKit refuses, and cuts a name that's longer than 64 characters. Each fix logs a `warn` that names the alert. An alert is never held for its name, so it still pages.
- **A `signals` entry that can't be read:** the plugin holds it, or keeps its switch, as [`signals` entries](#signals-entries) describes.

## Accessory identity

The plugin identifies an alert switch by its alert `id` and its severity, and a signal switch by the other plugin's package name and the signal name. The maintenance switch and the delivery sensor each have a fixed identity, whatever you name them. A display name is never part of the identity, so if you rename an accessory, it keeps its room and its automations. The startup report notes each rename, for example `Alert switch: leak (critical; renamed Water Leak Critical to Leak Critical)`.

At startup, the plugin adopts the cached accessories and never creates them again. An alert switch is only removed when you remove its alert's `id` from the config, or when you remove its level or change that level's `severity`. A signal switch is removed when you uncheck its box, mute its signal, stop allowing its plugin, or delete its signal entry.

A held alert, a held signal, a held maintenance switch and a signal switch past the limit of 20 keep their accessories. While you have any of those, the plugin also keeps a cached accessory whose saved identity is damaged, because it may be one of them. That accessory shows No Response.

You can only have one `PagerDuty` platform per Homebridge. A second block in the same process logs an error and disables itself. A second copy in another child bridge waits for the [instance lock](#reliability-in-detail).

## Reading the log

| Line | Level | Meaning |
| --- | --- | --- |
| `Starting vX.Y.Z: region US, source homebridge, plugins allowed 2` | info | Startup has begun. In dry-run mode, `(dry run: nothing is sent)` follows the version. You see the number of allowed plugins if there are any |
| `Alert switch: freezer (warning, critical)` | info | One line for each alert at startup, with its `id` and the severity of each level. The PagerDuty message isn't logged. You see `; new` in the brackets when its switches were added on this start (or `; new Freezer Critical` when only some were), and `; renamed Freezer Critical to Chest Freezer Critical` when the accessory prefix changed |
| `Signals from homebridge-example: flood, sump-high; muted: flood` | info | One line for each plugin that writes signals or is allowed, with the names of the signals it has written. `none written yet` means it hasn't written anything so far. `not allowed, so nothing is paged` means you haven't allowed it. `muted: ...` lists signals with Page for this signal turned off |
| `Signal switch: Sump (new) for homebridge-example/sump-high` | info | A signal switch, at startup, with the signal it follows |
| `Sump: switched on` | info | Someone turned a signal switch on or off in HomeKit. Turning it on pages with that signal's settings. Turning it off resolves the alert, and it pages again the next time the plugin raises the signal |
| `Maintenance switch: PagerDuty Maintenance; turns off after 240 min` | info | The maintenance switch, at startup. The delivery sensor has its own `Delivery sensor:` line. You see `(new)` after the name when the accessory was added on this start, and `(renamed from ...)` when its name changed |
| `Platform ready` | info | Startup is finished and everything is running. When diagnostics are on, it comes after the `Diagnostics start` line. If you don't see this line, look for an `error` earlier in the log |
| `Freezer Warning: switched on` | info | A switch changed |
| `Freezer: trigger sent (warning)` | info | PagerDuty accepted a trigger |
| `Freezer: resolve sent` | info | PagerDuty accepted a resolve |
| `Garage Door: resolve timer expired; switched off` | info | The resolve timer ran out |
| `Garage Door: resolve timer cancelled; resolveAfterMinutes is 0` | info | You turned the timer off in the config while it was still running. The switches stay as they are |
| `maintenance on: new pages are held for up to 240 min; resolves still go out` | info | Maintenance started |
| `maintenance off: sending anything still active` | info | Maintenance ended |
| `maintenance turned itself off after 240 min; paging is back on` | warn | `maintenance.maxMinutes` ran out |
| `PagerDuty is not reachable (...); retrying in 5s` | warn | A network or server error. You see the line again at most once an hour |
| `PagerDuty is rate limiting events (HTTP 429); retrying in 45s` | warn | The plugin has hit PagerDuty's rate limit. It waits, then tries again |
| `PagerDuty refused the request (HTTP 403); retrying in 45s` | warn | A `4xx` that PagerDuty doesn't document, probably from a proxy or network filter in front of it. The plugin retries it like a rate limit |
| `Leak: 5 triggers in 10 min; holding new triggers for up to 4 min, then sending the current state. Resolves still go out` | warn | The alert is [flapping](#flapping) |
| `PagerDuty recovered after 3 min` | info | PagerDuty is answering again. The line may also say how many alerts opened and closed in the meantime and weren't sent |
| `Leak: PagerDuty rejected the trigger: ... Not retried until the alert changes` | warn | PagerDuty refused the event |
| `PagerDuty answered 200 rather than 202; treated as accepted` | warn | A success status that PagerDuty doesn't document |
| `PagerDuty rejected a page; delivery sensor open. Other pages still send` | warn | The delivery sensor opened because PagerDuty rejected one event. Other alerts still send |
| `pages are not going out; delivery sensor open` | warn | The delivery sensor opened because a page is stuck or the signal store is unreadable |
| `pages are going out again; delivery sensor closed` | info | The delivery sensor closed |
| `alert garage-door is held until fixed (nothing is sent or removed): ...` | warn | An invalid alert entry |
| `until the alerts entry above is fixed, every alert that is missing from the list is held, ...` | warn | The plugin couldn't identify an `alerts` entry. The line above this one says which. The startup report adds `Alerts missing from the list are held` |
| `maintenance.switch is not true or false; the maintenance switch is kept as it is until fixed` | warn | The plugin can't read a maintenance setting |
| `options.dryRun is not true or false; using false` | warn | The plugin can't read a checkbox. The line names the value it uses instead |
| `the integration key changed while 1 alert(s) were open: ...` | warn | Resolve the named alerts in PagerDuty by hand. If an alert is listed as `may be open`, PagerDuty never answered for it, so check whether it is |
| `state file was unreadable; moved aside and starting empty: ...` | warn | The plugin then sends a resolve for every alert that should be closed |
| `sending resolve for 4 alert(s) the lost state file may have left open` | warn | The resolves after a lost state file |
| `signal store unavailable (...); keeping the last rows read` | warn | The plugin couldn't read the store. Nothing is cleared. For a locked store (`busy`), you only see this after 5 minutes, when the delivery sensor opens |
| `signal store: homebridge-example wrote an updated_at that is not a time in Unix milliseconds; using the time it was read` | info | That plugin writes its times in seconds or nanoseconds. Its signals still work. Tell its author |
| `signal store: the file is new; 2 active signal(s) stay as they were while waiting for their plugins to write them again` | info | The store file was deleted or replaced. A row that's missing from it doesn't count as cleared |
| `signal store: homebridge-example has not written 1 active signal(s) again since the file was lost; counting as cleared: ...` | warn | The wait is over, and the alerts of the named signals resolve. The wait lasts an hour once that plugin has written to the new file, and 12 hours while it has written nothing. The 12 hours add up across restarts, but each start waits at least an hour. If a condition is still there, check that plugin: when it writes the signal, it pages again |
| `signal store: homebridge-example/sump-high has been active for 3 days. ...` | warn | You see this at startup for a signal that has been active for a day or more. If the plugin that wrote it was removed, see [Troubleshooting](#troubleshooting) |
| `signal store: homebridge-example writes signals; allow it under Plugin Signals to page for it` | info | A plugin writes signals, but you haven't allowed it. Allow it if you want it to page |
| `could not update the settings screen (...); Plugin Signals may be out of date` | warn | The plugin couldn't write the settings screen file. Paging isn't affected |
| `at most 20 signal switches are created; skipped ...` | warn | More than 20 signals have Create HomeKit Switch checked. The named ones don't get a switch, but they still page. If one of them had a switch, it's kept but shows No Response, and its signal follows the plugin |
| `alert leak: name #1 Leak is not a valid HomeKit name; using 1 Leak` | warn | HomeKit would refuse this name, so the plugin fixed it. For the optional names, the line starts with `maintenance.name ...` and the like |
| `signals.homebridge-example.allow is not true or false; held until fixed (nothing is sent or removed)` | warn | The plugin can't tell from this `signals` entry whether the other plugin may page. The startup report adds `Signals from homebridge-example held until its entry is fixed` |
| `signals.homebridge-example.signals.door.switch is not true or false; the signal still pages, and its switch is kept as it is until fixed` | warn | The plugin can't read a signal's settings. The startup report adds `Signal switch of homebridge-example/door kept as it is until its entry is fixed` |
| `another homebridge-pagerduty instance (pid 1234) is using this storage directory. ...` | error | A second copy of the plugin is running on this install. This one waits, and logs `the other instance is gone; starting` when it can start. `pid 1234 on other-host` means that the other copy is on another host |
| `another homebridge-pagerduty instance (pid 1234) took this storage directory's lock. ...` | error | Two copies started together, and this one lost the lock. It stops sending and waits, like the line above |
| `tightened /path/to/homebridge-pagerduty/signals-2026-10-24/signals.sqlite-wal to owner-only` | info | A store file had looser permissions, and the plugin fixed that |

The plugin cleans names and values from the config or from other plugins before they go in the log. It replaces control characters and limits the length.

### Diagnostics (optional)

Set `options.diagnosticsInterval` to log a health line at a regular interval:

```text
Health: healthy | open 1 | pending 0 | held 0 | store ok | api p50 120ms p95 300ms (req 3, err 0)
```

- `open`: alerts that PagerDuty has accepted as open.
- `pending`: alerts waiting to be sent.
- `held`: alerts held by maintenance.
- `damped`: alerts whose new alert or summary update waits because they're [flapping](#flapping). You only see it when there are any.
- `store`: whether the plugin can read the signal store. You only see it when a plugin is allowed to page.
- `api`: how long the last 200 requests took, and how many requests and errors there were since the previous line.

When the health changes, the plugin logs a line such as `Health degraded: degraded [pagerDutyUnreachable]` at `warn`, or `Health recovered: healthy` at `info`. The reasons are `deliveryFault`, `pagerDutyUnreachable`, `eventRejected`, `signalStoreUnreadable` and `stateUnwritable`. The last one means that the plugin can't save the state file: paging continues, but check that the storage directory is writable and not full.

With `options.structuredLogs`, the plugin also logs each report as one JSON line for log tools. The JSON lines that go with `Diagnostics start` and `Diagnostics stop` include a summary of the configuration as the plugin uses it, so if it changed a value to a limit or a default, you see the value in use. For the integration key, the summary only says that there is one.

## Troubleshooting

1. **The switch turns on but nothing appears in PagerDuty, and the log says `trigger sent`.** PagerDuty accepted the event. Check that the key belongs to an **Events API v2** integration on the service you're watching, that the integration and service are enabled, and that no PagerDuty maintenance window is active. PagerDuty also accepts events for a deleted key, without telling you.
2. **`no routingKey set; PagerDuty is not started`.** Add the integration key.
3. **`routingKey is not a 32-character PagerDuty integration key`.** Copy the **Integration Key** from the Events API v2 integration, not a REST API key or a service ID.
4. **`platform disabled; cached accessories kept`.** The lines before this one say what's wrong. Your switches show No Response until you fix it. Nothing has been removed.
5. **`alert <id> is held until fixed`.** There's a problem with one alert entry, and the line says what it is. That alert sends nothing and keeps its switch until you fix the entry.
6. **`PagerDuty rejected the trigger`.** PagerDuty refused the event, and the same line gives the reason. The plugin tries the alert again when it changes.
7. **`PagerDuty is not reachable`, `PagerDuty is rate limiting events` or `PagerDuty refused the request`.** The plugin retries by itself, and logs one line when PagerDuty answers again. If you keep seeing that the request was refused, there's usually a proxy or network filter that blocks `events.pagerduty.com`.
8. **The delivery sensor is open.** A page isn't going out. The log shows that PagerDuty rejected an event or can't be reached, or that the signal store has been unreadable for 5 minutes.
9. **An EU account.** Set `region` to `eu`. If you leave it on `us`, PagerDuty forwards the events for an EU key, but it recommends the EU host.
10. **A switch disappeared.** Its alert `id` or level `severity` changed, which makes it a new switch. You can change names freely. If a switch shows No Response instead, look for `held` or `kept` in the log.
11. **An incident stays open after the switch turned off.** Look for `resolve sent` in the log. If it's there, a PagerDuty maintenance window probably dropped the resolve, or the key changed after the trigger. Resolve the incident in PagerDuty. If the alert belongs to a signal, the plugin that wrote it may be gone. A signal stays active until its plugin clears it, so turn off **Allow this plugin to page** for that plugin, and its alerts resolve.
12. **The severity went down in HomeKit but not in PagerDuty.** PagerDuty never lowers an alert's severity.
13. **No one was notified for a severity raise.** Either someone had acknowledged the incident, or both severities have the same urgency: `info` and `warning` are both low, and `error` and `critical` are both high.
14. **`the integration key changed while ... open`.** Resolve the named alerts in PagerDuty. The plugin can't do that.
15. **`saved state could not be loaded`.** The platform stopped, because if it started empty, it would lose track of open alerts. Check the permissions on the `homebridge-pagerduty` directory and the `state.json` inside it.
16. **A plugin writes signals but nothing pages.** Under Plugin Signals, check that **Allow this plugin to page** is on for it, and that its signals have Page for this signal turned on. The log names any plugin that writes signals but isn't allowed.
17. **A plugin doesn't appear under Plugin Signals.** It only shows up after it has written to the store and this plugin has restarted. Turn on PagerDuty support in the other plugin, restart Homebridge, then open the settings again.
18. **`ExperimentalWarning: SQLite is an experimental feature`.** Node 22 prints this once when the signal store opens. It does no harm.
19. **`a second PagerDuty platform is configured`.** Remove the extra `PagerDuty` block from `config.json`.
20. **`another homebridge-pagerduty instance (pid ...) is using this storage directory` or `took this storage directory's lock`.** The plugin is configured in two bridges, or in two containers that share one storage directory. Remove it from one of them. If no other copy is running, the lock clears by itself within 5 minutes.
21. **`... triggers in 10 min; holding new triggers`.** An automation or a sensor keeps turning the alert on and off. Fix the automation, or add a condition so it doesn't repeat.
22. **`held until fixed (nothing is sent or removed)` or `kept as it is until fixed` for a `signals` entry.** Open the plugin settings and save them, or fix the value that the line names in `config.json`. `true` and `false` must not be in quotes.

To check the whole path from a terminal, without Homebridge, see [`scripts/README.md`](../scripts/README.md).

## Security

Homebridge keeps the integration key in its config file, like the credentials of every other plugin. This plugin never writes it to the log, the diagnostics output or an accessory's cache, and only saves its SHA-256 fingerprint in the state file. Before it logs an error response from PagerDuty, it removes anything shaped like a key. It only talks to the PagerDuty Events host for your region, over HTTPS, and refuses redirects.

Allowing a plugin isn't authentication. See [SIGNALS.md](SIGNALS.md#security) and [SECURITY.md](../SECURITY.md).

## More

- [README](../README.md)
- [Signal store](SIGNALS.md)
- [Signal store for coding agents](SIGNALS-AGENT.md)
- [Events API reference](EVENTS-API.md)
- [Development](../DEVELOPMENT.md)
- [Report Issues](https://github.com/tbaur/homebridge-pagerduty/issues)
