# Maintenance scripts

These scripts do what CI can't: send a real event to a real PagerDuty service, and write a real signal row. They aren't part of the published package (`files` in `package.json` leaves this directory out), and they aren't part of the test suite.

| Script | Sends to PagerDuty? | What it is for |
| --- | --- | --- |
| `smoke.js` | Yes, after asking | End-to-end check before a release: one trigger, a wait, then the matching resolve |
| `reference-writer.js` | No | The signal store writer from [docs/SIGNALS.md](../docs/SIGNALS.md), ready to run. It writes one row |

## smoke.js

```bash
npm run build
node scripts/smoke.js
node scripts/smoke.js --region eu --severity warning --wait 60
```

It loads the compiled plugin from `dist/`, so the result tells you something about the code that actually ships. Run `npm run build` first.

The script takes the integration key from `PAGERDUTY_ROUTING_KEY`, or asks you for it without showing what you type. **It doesn't accept a key as a command-line argument,** because that would put the key in your shell history and, on most systems, in the process list for every user on the machine. Anyone with the key can page whoever is on call.

**This pages whoever is on call for that service,** so point it at a test service. The script says what it will send, and asks you before it sends anything. `--yes` skips the question.

| Option | Default | Meaning |
| --- | --- | --- |
| `--region` | `us` | `us` or `eu` |
| `--source` | `homebridge-smoke` | Event source and first part of the `dedup_key` |
| `--severity` | `info` | `info`, `warning`, `error` or `critical` |
| `--raise` | | After the wait, send a second trigger on the same key at this higher severity, then wait again before resolving. This is what a second alert level does |
| `--wait` | `30` | Seconds between the trigger and the resolve, 0–600 |
| `--yes` | | Don't ask before sending |

If the script ends without an error, that only proves PagerDuty accepted the events. PagerDuty also accepts events for a deleted key, so watch the service in PagerDuty: the alert should open, then resolve.

## reference-writer.js

```bash
node scripts/reference-writer.js --storage /path/to/homebridge --plugin homebridge-example --signal door --severity warning --summary "Door open"
node scripts/reference-writer.js --storage /path/to/homebridge --plugin homebridge-example --signal door --clear
```

`--storage` is the Homebridge storage directory, the one with `config.json` in it. The plugin only pages once you've allowed `homebridge-example` (or whatever you use for `--plugin`) under **Plugin Signals**. It shows up there after the first write and a Homebridge restart.

The file has no dependencies and doesn't load `dist/`, because a plugin that writes signals must not depend on this package. If you write a plugin, you can copy the file, or use the TypeScript module in [docs/SIGNALS-AGENT.md](../docs/SIGNALS-AGENT.md). A test checks that its schema text matches the plugin's character for character, and that the plugin reads what it writes.

You need Node 22.13 or later.
