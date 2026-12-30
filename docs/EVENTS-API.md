# PagerDuty Events API v2: what the plugin relies on

This plugin uses one PagerDuty interface: `POST /v2/enqueue` on the Events API v2. It sends `trigger` and `resolve`. It never calls the REST API, and it never reads the state of an alert or incident from PagerDuty.

The table lists how PagerDuty behaves, as far as the plugin depends on it, and what the plugin does because of that.

## Facts and their consequences

| Fact | What the plugin does about it |
|---|---|
| The endpoint is `https://events.pagerduty.com/v2/enqueue`. EU accounts use `https://events.eu.pagerduty.com/v2/enqueue`. PagerDuty forwards EU keys sent to the US host, but recommends the EU host. | A `region` setting, `us` or `eu`. Each host is a constant, never a free-text URL. |
| `routing_key` is the 32-character integration key from a service integration or an event ruleset. | The plugin checks it against `^[A-Za-z0-9]{32}$`, and never logs it, not even its length or a prefix. |
| `payload.summary` (at most 1024 characters), `payload.source` and `payload.severity` are required on a `trigger`. | `summary` is required on every alert and capped at 1024. `source` is a setting. |
| Severity is exactly `critical`, `error`, `warning` or `info`, case-sensitive. | Validated in config, in the schema and in the signal store's `CHECK` constraint. |
| `dedup_key` is at most 255 characters. | The longest key the plugin can build is 226 characters. |
| A `trigger` with the key of an open alert adds an entry to that alert's log. It doesn't open a second alert. | It's safe to repeat a trigger, so a restart or a retry can't create duplicates. |
| An alert takes the highest severity it has received. PagerDuty raises the incident's urgency to match, and never lowers it. | When the severity goes up, the plugin sends another `trigger`. It never sends a lower severity for an open alert. |
| After an alert is resolved, a `trigger` with the same key opens a new alert. PagerDuty drops a `resolve` if there's no open alert. | Resolving a closed alert does no harm. That makes it safe to resolve an alert that only may be open, after a lost answer or a lost state file. |
| A `resolve` only works if it arrives on the same `routing_key` as the trigger. Otherwise PagerDuty drops it. | If the integration key changes, the plugin can't resolve the alerts that were open on the old one. It notices the change, names those alerts in a `warn`, and tells the user to resolve them in PagerDuty. |
| While an incident is acknowledged, PagerDuty sends no notifications, even for new triggers. | The [detailed documentation](README-DETAILED.md#what-the-plugin-does-not-track) says that nobody gets paged when the severity of an acknowledged incident goes up. |
| `202` means accepted and queued, not "incident created". `400` means the event is invalid, so don't retry it. Do retry `429`, `5xx` and network errors, with a backoff of minutes for `429`. Rate limits are dynamic and per service. | See [Status handling](#status-handling). |
| If the service uses alert severity to set urgency, `critical` and `error` are high urgency, and `warning` and `info` are low. | Changing between two severities with the same urgency doesn't change who is notified. That's why the [complete example](README-DETAILED.md#a-complete-example) pairs `warning` with `critical`. |
| During a PagerDuty maintenance window, PagerDuty drops triggers on the service. It also drops resolves, so the incident stays open and keeps notifying people. | This plugin's maintenance switch holds triggers and always sends resolves. The README tells users not to use PagerDuty maintenance windows on this service. |
| Events sent to a deleted integration key, a disabled service or a service in maintenance still get a `2xx`. | The plugin can't detect a revoked or deleted key. The README asks users to test once after setup, and `scripts/smoke.js` does the same from a terminal. |
| PagerDuty doesn't document whether a `429` comes with `Retry-After`. | The plugin follows it if it's there, up to 15 minutes, but never depends on it. |
| The payload limit is 512 KB. | The plugin never gets near it: a trigger body is a few kilobytes at most. |

## Status handling

The plugin only has one request in flight at a time, because there's one endpoint and one sender.

| Status | What happens |
|---|---|
| `202`, or any other `2xx` | Accepted. The plugin records the `dedup_key` and severity of the request it sent, never the state at the moment the response arrives. A `2xx` other than `202` also logs a `warn`, because PagerDuty doesn't document one. |
| `400`, `413`, `422` | Rejected, and not retried. The event itself is wrong, so sending it again can't help. PagerDuty only documents `400`, but the other two say the same about the body. The plugin takes the reason from PagerDuty's `message` and `errors`, removes anything shaped like a key, shortens it, and logs it. It remembers the rejected state so that it doesn't send it again, and the delivery sensor opens. It tries the alert again as soon as the alert changes, or after the plugin is upgraded or the key, region or source changes. |
| `408`, `429` | Retried with equal jitter: the plugin waits at least half the base, plus a random amount up to the other half. The base starts at 60 seconds and doubles up to 5 minutes. If a `Retry-After` header asks for longer, the plugin waits that long instead, up to 15 minutes. |
| Any other `4xx` | PagerDuty doesn't document one, so it more likely comes from a proxy or an edge in front of PagerDuty than from the event. The plugin retries it on the same backoff as `429`, and logs `PagerDuty refused the request`. If the plugin treated it as a rejection, it would drop every page until each alert changed. The [delivery sensor](README-DETAILED.md#delivery-sensor) opens if the page keeps waiting. |
| `3xx`, `5xx`, timeout, network error | Retried with full jitter: a random wait up to the base, which starts at 5 seconds and doubles up to 5 minutes. The plugin never follows a redirect. Unless no connection was made, PagerDuty may have taken the event, so if the alert closes before the retry, the plugin sends a `resolve`. |

When an outage starts, the plugin logs one `warn`. It repeats that at most once an hour, and logs one `info` when PagerDuty answers again.

### Send order and flapping

The sender sends resolves first, then new alerts and severity raises, then summary updates. A summary update doesn't tell the people on call anything new, so a page never waits behind one.

When an alert is [flapping](README-DETAILED.md#flapping), its next new alert or summary update waits. Flapping never holds a severity raise or a resolve. Neither can flap, because lowering the severity sends nothing, and each one tells the people on call something new. Holding the rest keeps one flapping condition from pushing the shared sender into PagerDuty's rate limit, because that backoff would delay every other page.

The plugin allows 5 seconds for the connection, and the whole request must finish in 30. It refuses a response larger than 64 KiB.

## Event bodies

Trigger:

```json
{
  "routing_key": "<routing key>",
  "event_action": "trigger",
  "dedup_key": "homebridge/freezer",
  "client": "Homebridge",
  "payload": {
    "summary": "Freezer temperature is high",
    "source": "homebridge",
    "severity": "critical",
    "timestamp": "2026-10-23T21:14:05.000Z",
    "component": "freezer",
    "group": "homebridge-pagerduty",
    "custom_details": { "origin": "switch", "level": "Freezer Critical" }
  }
}
```

Resolve:

```json
{ "routing_key": "<routing key>", "event_action": "resolve", "dedup_key": "homebridge/freezer" }
```

- `dedup_key` is `<source>/<alert id>` for an alert and `<source>/<plugin>/<signal>` for a signal. An alert id can't contain `/`, so the two forms never collide.
- `timestamp` is when the condition changed, not when the request was sent, so a trigger that's delivered after an outage still shows the real start time.
- A resolve always uses the `dedup_key` that was recorded when the alert opened. If you change `source` while an alert is open, the plugin resolves the old key and triggers the new one.
