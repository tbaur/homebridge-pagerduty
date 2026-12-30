# Contributing to homebridge-pagerduty

Thanks for helping out. This page explains how to set up the project, make a change and open a pull request.

## Getting Started

You need **Node.js 22.13 or later, 24 or 26**, which is the range in `engines`. CI runs the test suite on 22.13.0, 22, 24 and 26.

1. Fork the repository
2. Clone your fork:
   ```bash
   git clone https://github.com/YOUR_USERNAME/homebridge-pagerduty.git
   cd homebridge-pagerduty
   ```
3. Install dependencies:
   ```bash
   npm install
   ```

## Development Workflow

### Running Tests

```bash
npm test              # Build, then Jest with coverage (NODE_ENV=test)
npm run lint          # Warnings are failures
npm run lint:fix      # Auto-fix style issues
npm run typecheck     # src, tests and the JavaScript scripts
```

The tests never send an event. They also refuse to run if `PAGERDUTY_ROUTING_KEY` is set in your environment, so that a half-finished test can't page a real person.

### Code Style

- Use `const`/`let`, never `var`
- Use async/await instead of raw Promises
- Add JSDoc comments for public functions
- Comments explain *why*, not *what*
- Follow existing code patterns

### Making Changes

1. Create a branch. Start its name with the Conventional Commit type that the PR title will use, such as `feat/`, `fix/` or `docs/`:
   ```bash
   git checkout -b fix/short-description
   ```
2. Make your changes
3. Add or update tests
4. Make sure all tests pass: `npm test`. Coverage must stay at or above 90%
5. Make sure linting passes: `npm run lint`
6. Rebuild and commit the compiled output: run `npm run build`, then commit any changes under `dist/`. `dist/` is in git so that installing from a git URL works, and CI fails if it doesn't match `src/`.
7. Commit with a message that says what you changed

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org). release-please reads the PR titles to decide what to release, so use prefixes like these:

- `feat:` - New feature (minor bump)
- `fix:` - Bug fix (patch bump)
- `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer - major bump
- `docs:` / `test:` / `refactor:` / `chore:` / `ci:` - no release

Example: `feat: add a routing key per alert`

[RELEASING.md](RELEASING.md#version-bumps) has the full table.

## Pull Request Process

1. Update the docs if your change affects them
2. Make sure CI passes (build, lint, `npm run typecheck`, tests, `dist/` in sync)
3. Ask a maintainer for a review

> release-please writes `CHANGELOG.md` from your Conventional Commit and PR titles, so don't edit it by hand. See [RELEASING.md](RELEASING.md).

### PR Checklist

- [ ] Tests added or updated
- [ ] Linting passes
- [ ] `dist/` rebuilt and committed (`npm run build`)
- [ ] Documentation updated
- [ ] No integration key, address or real name in any committed file
- [ ] Descriptive PR title (Conventional Commits)

## Changing Behavior

Read the invariants in [DEVELOPMENT.md](DEVELOPMENT.md#invariants) first. You should also know these three things before you start:

- **This plugin pages people.** A bug here either wakes someone for nothing or doesn't wake them when it matters. Changes to what the plugin sends belong in `src/state/desired.ts` or `src/state/reconcile.ts`, which are pure and have table-driven tests.
- **The signal schema is a published interface.** Other plugins run that exact text, copied from `docs/SIGNALS.md`, `docs/SIGNALS-AGENT.md` or `scripts/reference-writer.js`. If you change it in a way that breaks a writer, it needs a new interface identifier, and your PR needs to say why. See [Signal store interface](DEVELOPMENT.md#signal-store-interface).
- **Don't break anyone's tiles.** The plugin identifies an alert switch by its alert id plus severity, and a signal switch by its package name plus signal name. If your change alters the identity of an existing accessory, that accessory is removed, with its room and automations. If there's no way around that, say so clearly in the PR, so it's handled as a migration.

## Reporting Bugs

Use the GitHub issue template. Include:
- Homebridge version
- Plugin version
- Node.js version
- Steps to reproduce
- Expected vs actual behavior
- Relevant logs, including the lines from startup. If you turn on `options.diagnosticsInterval` and `options.structuredLogs`, the JSON line after `Diagnostics start` is a useful summary of your setup

**Never paste your integration key.** The plugin never logs it, so as far as the key goes, a log is safe to share. But paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts. The log also has the names of your alerts and switches in it, and it can have file paths and a host name, so read it before you paste it, and replace anything private.

## Feature Requests

Open an issue with:
- A clear description of the feature
- What you'd use it for, and why you need it
- Any ideas you have about how to build it

## Questions?

Look through the [existing issues](https://github.com/tbaur/homebridge-pagerduty/issues) first, and open a new one if your question isn't there.

---

Thanks for contributing.
