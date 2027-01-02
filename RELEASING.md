# Releasing

[release-please](https://github.com/googleapis/release-please) makes the releases. It works out the version, `CHANGELOG.md`, the git tag, the GitHub Release, and `npm publish` from the commit messages, so don't edit or run any of those by hand.

## Shipping a release

1. **Branch and commit.** Commit the `dist/` build together with the source. CI fails if they don't match.
2. **Open a PR with a Conventional Commit title.** The title decides the next version. See [Version bumps](#version-bumps).
3. **Let the checks pass, then squash-merge to `main`.** The PR title becomes the commit that release-please reads.
4. **release-please opens a Release PR** titled `chore(main): release X.Y.Z`. If you merge several PRs, they all go into the same one.
5. **Read its diff.** It must change exactly four files. See [Read the Release PR diff](#read-the-release-pr-diff).
6. **Approve its checks.** GitHub holds them, so they won't run on their own. See [Approve the Release PR checks](#approve-the-release-pr-checks).
7. **Merge it.** `release.yml` then tags `vX.Y.Z`, publishes the GitHub Release, and runs the `build`, `verify` and `publish` jobs described in [Release jobs](#release-jobs).
8. **Confirm it landed:** `npm view homebridge-pagerduty version`. It can take a few minutes for a new version to show up there.

## Before a release

The test suite never sends an event, so it can't tell you whether PagerDuty still behaves the way this plugin expects. Run this against a PagerDuty test service:

```bash
npm run build
node scripts/smoke.js
```

`smoke.js` sends one trigger and its resolve through the plugin's own compiled code. Watch the service in PagerDuty while it runs. If the script ends without an error, that only proves PagerDuty accepted the events, and it accepts them for a deleted key too.

Don't edit `CHANGELOG.md` by hand. release-please writes it on the Release PR.

## Release jobs

A release has three jobs in `release.yml`. They're separate so that no development tool ever runs in a place where it could change or publish the package:

- **`build`** installs with `--ignore-scripts`, audits the runtime dependencies, builds with `tsc`, checks the build against the committed `dist/`, and packs the tarball. Only npm and the TypeScript compiler run here. The `dist/` check makes sure that the published files are exactly the ones in git.
- **`verify`** runs the code checks and the tests on the same commit. It can't publish, and it never touches the tarball.
- **`publish`** downloads that tarball and publishes it with provenance. It's the only job with `id-token: write`, and publishing a tarball doesn't run any of the package's scripts.

`publish` only runs if `build` and `verify` both pass. If an advisory comes out between the merge and the release, the runtime audit in `build` stops the release.

### If a release job fails

release-please has already tagged `vX.Y.Z` and published the GitHub Release by the time these jobs run, so if one fails, you have a release that never reached npm. The most likely cause is the runtime audit, because an advisory came out after the Release PR was merged.

1. Fix the cause on a branch. For an advisory, update the runtime dependency it's about. Dependabot's `fix:` pull requests do this for you.
2. Merge it. release-please opens the next Release PR, `vX.Y.Z+1`, and that one publishes as usual.
3. Edit the GitHub Release for `vX.Y.Z` to say it was never published to npm. Don't delete or move the tag, because release-please reads it.

## Approve the Release PR checks

`github-actions[bot]` opens the Release PR, because `release.yml` passes `github.token` to release-please. GitHub creates its Tests and OSV-Scanner runs, but holds them until someone with write access approves them.

**Approve them before you merge.** Click "Approve and run" on the Release PR's Checks tab, or do it from the command line:

```bash
sha=$(gh pr view <PR> --json headRefOid --jq .headRefOid)
gh api "repos/tbaur/homebridge-pagerduty/actions/runs?head_sha=$sha" --jq '.workflow_runs[] | select(.conclusion=="action_required" or .status=="action_required") | .id'
gh api -X POST repos/tbaur/homebridge-pagerduty/actions/runs/<RUN_ID>/approve
```

- Approve each run id that the list returns. A Release PR usually has two.
- You have to do this for every release, and again each time release-please updates an open Release PR.
- **You can't merge the Release PR until they pass.** Its required checks are among the held runs, so the ruleset blocks the merge until someone has approved them and they're green. If nobody ever approves a held run, it can end as `failure`, with no jobs and no logs. That means nobody approved it, not that anything broke.

## Read the Release PR diff

A good Release PR changes exactly four files: `package.json`, `package-lock.json`, `CHANGELOG.md` and `.release-please-manifest.json`. Every change is a version number or changelog text.

**If it changes anything else, the release branch was made before some of the commits it's releasing, and merging it would undo them.** Close the Release PR, delete its branch (`release-please--branches--main--components--homebridge-pagerduty`), and let the next push to `main` open a fresh one.

## Version bumps

| PR title prefix | Example | Version bump |
|---|---|---|
| `fix:` | `fix: honor Retry-After given as a date` | patch (1.0.0 → 1.0.1) |
| `feat:` | `feat: add a routing key per alert` | minor (1.0.0 → 1.1.0) |
| `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer | `feat!: drop Node 22` | major (1.0.0 → 2.0.0) |
| `chore:`, `docs:`, `refactor:`, `test:`, `ci:` | `docs: fix typo` | no release |

To choose the version yourself, add a `Release-As: X.Y.Z` footer to the squash commit.

Dependabot titles runtime bumps `fix:` and development bumps `chore:` (see `.github/dependabot.yml`), so an update to something that users install makes a patch release by itself, while an update to a test tool waits for the next release.

## One-time setup

- **Publishing** uses npm Trusted Publishing (OIDC), so there's no `NPM_TOKEN`. On npmjs.com, link the package to this repo's `release.yml`, under Settings → Trusted Publisher. You only have to do this once.
- **Actions may create pull requests** (Settings → Actions → General → Workflow permissions). Without it, release-please makes the branch but can't open the PR.
- **Protect `main`:** a PR is required (0 approvals) and merged by squash, force-pushes and deletions are blocked, and `Tests passed` and the OSV scan of the PR must pass before a PR can merge. `Tests passed` is green only when the test matrix, `security` and `secrets` all are. If you add a job to `test.yml` that has to pass, add it to the `needs` of `tests-passed` too. OSV-Scanner also runs on every push to `main`, so an alert that's been fixed closes when you merge. Release starts on a push to `main` too. The `build` and `verify` jobs run the runtime audit, build, lint and tests before `publish` starts, so nothing reaches npm untested.

## Notes

- **The version comes from `.release-please-manifest.json`.** release-please also sets the one in `package.json`, so don't edit either by hand.
- **release-please settings** are in `release-please-config.json`.
- **If you change what the plugin sends, say so in the PR title,** because the title becomes the changelog entry. A change like that affects who gets paged, and when. Explain it in the PR description too.
- **A change to the signal store is an interface change.** Other plugins run that code. Say so in the PR, and follow [Signal store interface](DEVELOPMENT.md#signal-store-interface): a breaking change needs a new identifier, and only a major release may stop reading an old one.
- **If you change how an accessory is identified, say so in the PR title too.** Anything that changes an accessory's identity creates it again in HomeKit, and the user loses its room and automations. If you can, take over the existing accessory instead. If you can't, explain why in the PR.

## Manual fallback

You'll rarely need this. It skips the provenance from CI and doesn't update the manifest. If there's no other way:

```bash
npm run clean && npm run build && npm run lint && npm test
npm publish --dry-run   # verify contents
npm publish             # requires npm login + OTP
```
