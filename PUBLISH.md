# PUBLISH.md

How a release of the Apify Zapier app (app ID `15018`, `.zapierapprc`) is published, and how to
check that a release is **live**. Written for the release tracking agent: it reports what it finds
and leaves fixing a failed publish to a maintainer.

A release is **live** when Zapier reports its version with state `promoted`. Every other signal in
this file (the GitHub Release, the workflow run, the release commit) only shows the pipeline got that
far. Only the Zapier CLI can confirm `promoted`, so the final check needs the CLI and a Zapier
credential.

## Pipeline

A maintainer starts every release by publishing a GitHub Release. Everything after that is automated.

1. **GitHub Release.** A maintainer publishes a release with tag `vX.Y.Z` targeting `master`. The
   release body becomes the `CHANGELOG.md` entry.
2. **`release-published.yml`** runs on `release: published` with no secrets and dispatches
   `publish.yml` on `master`, passing `tag` and `target-branch` (the release's target, normally
   `master`). It exists because the `automation` environment that holds the tokens only accepts runs
   on `master`, and a release event runs on the tag.
3. **`publish.yml`**, one job `setup_and_test`, in this order:
   1. Fails unless the tag is on `master` (compare status `identical` or `behind`).
   2. Checks out the tag, runs `npm ci`, `zapier-platform validate`, lint, and the tests against the
      live Apify API.
   3. Sets `package.json` to `X.Y.Z` (the tag without its leading `v`).
   4. Prepends `## X.Y.Z / <YYYY-MM-DD>` and the release body to `CHANGELOG.md`, unless that heading
      already exists.
   5. Commits `chore(release): set version to X.Y.Z` as Apify Service Account and pushes it to the
      target branch.
   6. `zapier-platform push` uploads the build. Zapier now has `X.Y.Z` as a `draft`.
   7. `zapier-platform promote --yes X.Y.Z` turns it into the `promoted` version.

Steps 5 to 7 are not rolled back when a later step fails. A run takes about 5 to 10 minutes.

## Checking a release

Run the checks in order and stop at the first one that fails: it tells you where the pipeline
stopped. The checks only read; GitHub's public API needs no token (60 requests per hour per IP), so
check at intervals of a few minutes rather than in a tight loop.

### 1. The release exists

```bash
gh release view vX.Y.Z --repo apify/apify-zapier-integration --json tagName,publishedAt,targetCommitish
```

Without `gh`: `https://api.github.com/repos/apify/apify-zapier-integration/releases/tags/vX.Y.Z`.

Done when the release exists, is not a draft, and the tag matches `vX.Y.Z` exactly. A tag in any
other shape (an old one is `v.4.5.6`) yields a wrong version in step 3.3.

### 2. The publish run succeeded

Find the run in two hops, because a dispatched `publish.yml` run is on `master` with the generic
title "Release & Publish Apify on Zapier" and does not name its tag:

1. The `release-published.yml` run whose `head_branch` is the tag (`event: release`).
2. The first `publish.yml` run (`event: workflow_dispatch`) created after it.

```bash
gh run list --repo apify/apify-zapier-integration --workflow release-published.yml --limit 10 \
  --json databaseId,headBranch,conclusion,createdAt
gh run list --repo apify/apify-zapier-integration --workflow publish.yml --limit 10 \
  --json databaseId,event,conclusion,createdAt,url
gh run view <id> --repo apify/apify-zapier-integration --json jobs \
  --jq '.jobs[].steps[] | "\(.conclusion)\t\(.name)"'
```

Without `gh`: `https://api.github.com/repos/apify/apify-zapier-integration/actions/workflows/<file>/runs`.
Runs from before the dispatch setup (v5.1.0 and older) were `event: release` runs of `publish.yml`
itself, with the tag as `head_branch`.

Done when the `publish.yml` run is `completed` with conclusion `success`. On a failure, the failed
step's name places it in the table under [Failures](#failures).

### 3. The release commit landed

```bash
curl -s https://raw.githubusercontent.com/apify/apify-zapier-integration/master/package.json | grep '"version"'
curl -s https://raw.githubusercontent.com/apify/apify-zapier-integration/master/CHANGELOG.md | grep -m1 '^## '
```

Done when `package.json` has `"version": "X.Y.Z"` and the first `CHANGELOG.md` heading is
`## X.Y.Z / <date>`.

### 4. The version is promoted on Zapier

This is the check that decides **live**. It needs the Zapier CLI, run from the repository root (the
CLI reads the app ID from `.zapierapprc`), and a credential.

- **CLI.** `npm ci` installs the pinned `zapier-platform-cli` into `node_modules/.bin`. Without a
  checkout's dependencies, run `npx zapier-platform-cli@<version>` with the version pinned in
  `package.json`.
- **Credential.** Either the `ZAPIER_DEPLOY_KEY` environment variable or a `~/.zapierrc` written by
  `zapier-platform login`. Without one, every remote command fails with "`.zapierrc` not found.
  Please run `zapier-platform login`". Zapier's public pages don't expose the promoted version to a
  web fetch, so this check has no credential-free alternative.

The key can also push, promote and migrate versions. Run only `zapier-platform versions` and
`zapier-platform history` with it.

```bash
./node_modules/.bin/zapier-platform versions --format json \
  | node -e 'const v = JSON.parse(require("fs").readFileSync(0)).find((r) => r.Version === process.argv[1]);
             console.log(v ? `${v.Version} ${v.State}` : "not pushed")' X.Y.Z
```

The JSON rows are keyed by the table's column labels: `Version`, `Platform`, `Zap Users`, `State`,
`Legacy Date`, `Deprecation Date`, `Created at`, `Updated at`.

Done when the row for `X.Y.Z` has `State: promoted`. Exactly one version is `promoted` at a time.
What the other states mean here:

| State | Meaning for the release |
| --- | --- |
| `promoted` | Live. New Zaps use it. |
| `draft` | Pushed, never promoted. Not live. Maintainers also push drafts by hand to test (e.g. 5.1.1, 5.1.2), so a draft with a version number above the last release is not a release. |
| `available` | Promoted before, replaced by a newer promoted version. Existing Zaps may still run on it. |
| `deprecating` | Scheduled for removal on its `Deprecation Date`. |
| no row | Never pushed. |

## Failures

Match the failed step of the `publish.yml` run to what already happened.

| Failed step | Repo state | Zapier state | Report |
| --- | --- | --- | --- |
| Check that the tag is on master | untouched | untouched | Tag isn't on `master`; nothing published. |
| Install, validate, lint or tests | untouched | untouched | Release didn't pass CI; nothing published. |
| Commit changes | untouched | untouched | Push to the target branch was rejected, e.g. `master` moved past the tag, so tag + bump commit isn't a fast-forward. |
| Push Zapier app | release commit on `master` | no row or old draft | Repo says released, Zapier has nothing new. |
| Promote new version | release commit on `master` | `draft` | Pushed, not live. |
| none (`success`) | release commit on `master` | should be `promoted` | Confirm with check 4. |

A re-run of a failed publish is safe up to promote: the changelog step skips an existing heading and
the commit step finds nothing to commit.

The GitHub checks alone can call a release done when it isn't. v4.6.0 has a GitHub Release, a
release commit and a `CHANGELOG.md` entry, but its publish run failed at Promote on all three
attempts, and Zapier still lists 4.6.0 as `draft`. It was never live; 5.0.0 was the next promoted
version.

## Report

For each release checked, report:

- the tag and when it was published,
- the `publish.yml` run URL and its conclusion, and the failed step if any,
- whether the release commit and `CHANGELOG.md` heading are on `master`,
- the Zapier state of `X.Y.Z`, or that check 4 couldn't run and why (no CLI, no credential).

Call the release **live** only when check 4 returned `promoted`. Without check 4, the strongest
claim is "published by CI, not confirmed on Zapier".
