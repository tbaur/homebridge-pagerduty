# Security Policy

## Supported Versions

| Version | Supported              |
| ------- | ---------------------- |
| 2.x.x   | ✅ Supported           |
| < 2.0   | ❌ Not supported       |

## Reporting a Vulnerability

Please don't open a public issue. [Report it privately on GitHub](https://github.com/tbaur/homebridge-pagerduty/security/advisories/new) instead. Say what you found, how to reproduce it, and what someone could do with it.

## Summary

**This plugin needs a PagerDuty integration key, and Homebridge keeps it in plain text in its configuration file.** That's true for the credentials of every Homebridge plugin, because Homebridge has no secret store.

This means that:

- Anyone who can read your Homebridge config can page the people on call for that service, with any message they like.
- The key can only send events to one service. It can't read incidents, change schedules or reach the rest of your PagerDuty account.
- PagerDuty accepts events for a deleted or disabled key without saying so, so the plugin can't tell you that a key has been revoked.

If a key leaks, delete the integration in PagerDuty, create a new one, and put the new key in the plugin settings. The plugin then warns you about any alerts that were open on the old key.

## Security Measures

- **The key stays in one place.** The plugin reads the integration key from the configuration, holds it in memory, and only sends it to the PagerDuty Events host for the region you set, over HTTPS. It never writes the key to a log, not even its length or a prefix, and never puts it in an accessory's cache. The scripts never accept the key as a command-line argument.
- **Only a fingerprint is saved.** The state file has a SHA-256 fingerprint of the key. The plugin only uses it to notice that the key has changed.
- **The plugin removes a key from an error.** If a PagerDuty error repeats the key, `src/utils/redact.ts` recognizes it by its shape and removes it before the error is logged. Errors never include a URL or a request body.
- **Log values are cleaned.** Alert names, and names that other plugins write, go through `forLog` before they're logged. It replaces control characters and limits the length, so nobody can use a name to fake a log line or to send escape codes to your terminal.
- **Config is checked at startup.** Without a key, nothing starts. If the plugin can't use the config, it disables the platform but keeps your accessories registered. If one alert entry is bad, the plugin holds that alert until you fix it.
- **Every request has limits.** There's one time limit for connecting, another for the whole request, and a limit on the size of the response. The plugin never follows a redirect.
- **Only the owner can read the files.** That's true for everything the plugin writes: the `homebridge-pagerduty` directory in the Homebridge storage directory with everything in it, and the settings screen file next to it. If the plugin finds its directories or the signal store with looser permissions, it tightens them and logs that. [README-DETAILED.md](docs/README-DETAILED.md#reliability-in-detail) lists the files.
- **No runtime dependencies.** HTTPS and SQLite come from Node.
- **Dependencies are audited.** CI fails on a moderate or worse advisory in a runtime dependency, and on a high or worse one anywhere in the tree. The release workflow's build job repeats the runtime audit. OSV-Scanner also scans the full tree.
- **A CI step looks for committed keys.** It fails if the docs, source, tests, scripts, schema or workflows have a value shaped like a key right after a routing key field name, so it catches a config block with a real key in it. It doesn't find a key that stands on its own. Tests build their fake keys at runtime, and the test suite refuses to run if `PAGERDUTY_ROUTING_KEY` is set.
- **Diagnostics are off by default and only go to the log.** `options.diagnosticsInterval` logs a health line at a regular interval, from counters in memory. It makes no network call, and its config summary only says whether there's a key.

## The signal store

Other plugins can raise alerts by writing rows to `homebridge-pagerduty/signals-2026-10-24/signals.sqlite` in the Homebridge storage directory. [docs/SIGNALS.md](docs/SIGNALS.md) describes the interface, and [docs/SIGNALS-AGENT.md](docs/SIGNALS-AGENT.md) describes the same interface for coding agents.

**Allowing a plugin isn't authentication.** The **Allow this plugin to page** setting stops a well-behaved plugin from paging someone who never asked it to. It doesn't stop hostile code, because any process that runs as the Homebridge user can write a row under any package name. But a process like that can also read `config.json`, and the key in it, so the store doesn't expose anything new.

This is how the plugin reads the store safely:

- The list of allowed plugins is part of the SQL query, so rows from other plugins can't push allowed rows out of the read.
- The plugin checks the names and text that other plugins write, and limits their length. On the settings screen, it only ever uses a plugin's free text as the starting value of a field. It never uses that text as a title or description, because the Homebridge UI renders those as markup. Package and signal names do appear as section titles, but they can only have lowercase letters, digits and `@/._-` in them, so they can't carry markup.
- The schema's `CHECK` constraints only allow package-name characters in `plugin`, and limit every text column. The plugin checks each row again when it reads it, in case another plugin created the table differently.
- A read error never clears an alert, so a damaged or locked store can't silently resolve a page.

## Best Practices for Users

1. Keep Homebridge and this plugin up to date.
2. Run Homebridge with as few privileges as it needs, and don't expose it to the internet.
3. Protect the Homebridge configuration file, and any backup of it, like a password file, because it has a key in it that can page people.
4. Use a separate PagerDuty service for this plugin, or at least a separate integration, so you can revoke its key without affecting anything else.
5. Under Plugin Signals, only allow plugins you trust.
6. Test once after setup and after every key change, because PagerDuty accepts events for a revoked key.

## Response Timeline

- **First reply**: Within 48 hours
- **Initial assessment**: Within 1 week
- **Fix timeline**: Depends on severity
  - Critical: 24-48 hours
  - High: 1 week
  - Medium: 2 weeks
  - Low: Next release
