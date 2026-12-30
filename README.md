# homebridge-pagerduty

[![Tests](https://github.com/tbaur/homebridge-pagerduty/actions/workflows/test.yml/badge.svg)](https://github.com/tbaur/homebridge-pagerduty/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/homebridge-pagerduty?style=flat-square)](https://www.npmjs.com/package/homebridge-pagerduty)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-pagerduty?label=downloads&style=flat-square)](https://www.npmjs.com/package/homebridge-pagerduty)
[![Node.js](https://img.shields.io/badge/node-22.13%20%7C%7C%2024%20%7C%7C%2026-green)](https://nodejs.org)
[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-pagerduty.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Homebridge](https://img.shields.io/badge/homebridge-2.x-purple)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**Page someone through PagerDuty when something goes wrong at home.** Each alert you set up is a HomeKit switch. Turn it on and a PagerDuty alert opens. Turn it off and the alert resolves. A Home automation does the rest: when a leak sensor detects water, the `Leak` switch turns on, and PagerDuty pages whoever is on call.

## Features

- **A switch for each alert.** An alert can have up to four severity levels, such as `Freezer Warning` and `Freezer Critical`. Each level gets its own switch, named with the alert's prefix and the severity, and they all send the same PagerDuty message.
- **Maintenance switch.** It holds new pages while someone works on the house, and sends them afterwards if the condition is still there. Resolves always go out.
- **Delivery sensor.** A contact sensor that opens when a page isn't going out, so the Home app can tell you. The log says whether PagerDuty rejected one event or paging has stopped.
- **Resolve timer,** for a condition that has no clear end.
- **Pages from other plugins.** Another Homebridge plugin can page directly, without an automation, through a small local [signal store](docs/SIGNALS.md). Each plugin shows up in the settings by itself, but it only pages after you allow it. You can change the PagerDuty message and severity of each signal, or give it a HomeKit switch.
- **Survives restarts and outages.** When PagerDuty answers again, the plugin sends every alert that's still active and every resolve that was waiting. It sends how things are now, not everything that happened in between, so an alert that starts and ends while PagerDuty can't be reached isn't sent.
- **No analytics and no runtime dependencies.** The plugin only talks to PagerDuty.

The [detailed documentation](docs/README-DETAILED.md) describes every accessory and setting, and the log lines you're most likely to see.

## Integrated Plugins with Signal

These plugins write to the [signal store](docs/SIGNALS.md), so they can page without any HomeKit automations. Each one only pages after you allow it.

- [homebridge-myleviton](https://github.com/tbaur/homebridge-myleviton)
- [homebridge-navilink](https://github.com/tbaur/homebridge-navilink)
- [homebridge-myalarmcom](https://github.com/tbaur/homebridge-myalarmcom)
- [homebridge-mynest](https://github.com/tbaur/homebridge-mynest)
- [homebridge-myresideo](https://github.com/tbaur/homebridge-myresideo)
- [homebridge-concert](https://github.com/tbaur/homebridge-concert)
- [homebridge-myairthings](https://github.com/tbaur/homebridge-myairthings)

If you've added support to another plugin, [let me know](https://github.com/tbaur/homebridge-pagerduty/issues) and I'll add it to this list.

## Quick Start

### 1. Install

**In the Homebridge UI** (recommended): open Plugins, search for `homebridge-pagerduty`, and install it. Or run this:

```bash
npm install -g homebridge-pagerduty
```

### 2. Prepare PagerDuty

In PagerDuty, open the service that should get the pages, and add an integration of type **Events API v2**. Copy its **Integration Key**, which is 32 characters long.

Three settings on that service matter:

- **Let severity set urgency** if you want `warning` and `info` alerts to be quieter than `critical` and `error`. In the service's urgency settings, choose "Use alert severity to determine urgency".
- **Turn on auto-resolve.** If Homebridge goes down while an alert is open, PagerDuty doesn't get the resolve, and auto-resolve closes the incident.
- **Don't use PagerDuty maintenance windows on this service.** PagerDuty drops resolves during a window, so an incident stays open and keeps notifying people. Use this plugin's maintenance switch instead.

### 3. Configure

**In the Homebridge UI** (recommended): open the plugin settings and paste the integration key. Then click **Add Alert** for each thing that should page someone, and open the new alert to fill it in. An alert needs an accessory prefix, a PagerDuty message, an ID and a severity. Everything else is optional.

Or add this to `config.json`:

```json
{
  "platforms": [
    {
      "platform": "PagerDuty",
      "name": "PagerDuty",
      "routingKey": "<your 32-character integration key>",
      "alerts": [
        {
          "id": "leak",
          "name": "Leak",
          "summary": "Water leak detected",
          "levels": [{ "severity": "critical" }]
        }
      ]
    }
  ]
}
```

Choose each alert's `id` once and keep it. If you change an `id`, or the `severity` of a level, you get a new switch, and the old switch is removed with its automations. You can change a `name` at any time. The [configuration reference](docs/README-DETAILED.md#full-configuration-reference) lists every option.

### 4. Restart Homebridge, then test it

Each level shows up as a switch. Turn one on in the Home app and check that the alert opens in PagerDuty. Then turn it off and check that the alert resolves.

**Don't skip this test.** PagerDuty accepts events for a deleted or disabled integration key and answers as if everything worked, so the plugin can't tell by itself that a key is wrong.

### 5. Add automations

In the Home app, create an automation for each sensor: when the sensor detects the problem, turn the alert's switch on. Then add a second automation that turns the switch off when the problem clears, or set `resolveAfterMinutes` on the alert.

## Good to know

- **The plugin never reads PagerDuty.** If someone acknowledges or resolves an incident in PagerDuty, the switch doesn't move.
- **Turning on a switch that's already on sends nothing.** To page again on purpose, turn it off and on.
- **PagerDuty never lowers an alert's severity,** so if you turn off a higher level while a lower one stays on, the plugin sends nothing.

## Not Working?

1. **The log says `trigger sent`, but nothing appears in PagerDuty.** Check that the key belongs to an **Events API v2** integration on the service you're watching. PagerDuty also accepts events for a deleted key, without telling you.
2. **`no routingKey set; PagerDuty is not started`.** Add the integration key in the plugin settings.
3. **`platform disabled; cached accessories kept`.** The plugin can't use your configuration, and the lines before this one say why. Your switches show No Response until you fix it.
4. **The delivery sensor is open.** A page isn't going out. The log says whether PagerDuty rejected one event or paging has stopped.

The [full troubleshooting list](docs/README-DETAILED.md#troubleshooting) also covers EU accounts, key changes and more.

## Security

Homebridge keeps the integration key in its configuration file, like the credentials of every other plugin. Anyone who has the key can page the people on call for that service, so treat it like a password. The plugin never writes it to the log. [SECURITY.md](SECURITY.md) has the details.

## Requirements

- Homebridge 2.x
- Node.js 22 (22.13 or later), 24 or 26
- A PagerDuty service with an Events API v2 integration
- A working internet connection

## More Info

- [Detailed documentation](docs/README-DETAILED.md)
- [Signal store](docs/SIGNALS.md): how another plugin pages through this one
- [Signal store for coding agents](docs/SIGNALS-AGENT.md): give this to an agent to add signal support to a plugin
- [Events API reference](docs/EVENTS-API.md): what PagerDuty does with each event
- [Development](DEVELOPMENT.md)
- [Report Issues](https://github.com/tbaur/homebridge-pagerduty/issues)
- [Changelog](CHANGELOG.md)

## Trademarks

homebridge-pagerduty is an independent project. It is not affiliated with or endorsed by PagerDuty. PagerDuty is a trademark of PagerDuty, Inc.

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) file for details.
