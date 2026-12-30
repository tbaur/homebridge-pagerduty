---
name: Bug Report
about: Something doesn't work the way it should
title: '[Bug] '
labels: bug
assignees: ''
---

> **Never paste your PagerDuty integration key (routing key).** Anyone who has it can open incidents on your service. The plugin never logs it. Please keep it out of everything you paste here too, including parts of your `config.json`.

## Description
What's going wrong?

## Environment

- **Plugin version**:
- **Homebridge version**:
- **Node.js version**:
- **Operating system**:
- **Region**: `us` or `eu`
- **Which part**: alert switch / severity levels / resolve timer / maintenance switch / delivery sensor / signal store

## Steps to Reproduce

1.
2.
3.

## Expected Behavior
What did you expect to happen, in HomeKit and in PagerDuty?

## Actual Behavior
What happened instead? If PagerDuty shows something different from the log, say what you see in the incident timeline.

## Logs

Run Homebridge with debug logging (`homebridge -D`), and include the lines from startup and everything around the problem. Paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts. The log has the names of your alerts and switches in it, and it can have file paths and a host name too, so read it before you paste it, and replace anything you'd rather not publish.

<details>
<summary>Click to expand logs</summary>

```
Paste relevant logs here
```

</details>

## Additional Context
Anything else that could help.
