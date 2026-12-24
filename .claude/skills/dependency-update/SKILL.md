---
name: dependency-update
description: Open the PRs that update pgstencil's npm dependencies and GitHub Actions pins, either the weekly routine batch or the fix for an open security alert. Use for "update dependencies", "bump X", a Dependabot alert, or a published advisory in a package we use, by hand or from tend.
---

# Update dependencies

Dependabot only raises alerts; these PRs are how updates happen. Skip a package an open PR already updates. Never merge, and never change `version` in a package: that is a release.

## Who a dependency reaches

Say in the PR which of these it touches:

- **Applications, through pgstencil's next release**: `dependencies` of `packages/*`. Their ranges are the only thing an application receives.
- **Applications, through their own update**: `peerDependencies`. The application picks the version; we only state the range.
- **Nobody**: the root `package.json`, `examples/`, every `devDependencies`, and the lockfile.

An override in `pnpm-workspace.yaml` changes only this checkout. It never fixes a vulnerability for an application.

## Which file to change

- **`dependencies` of `packages/*`**: raise the range to the new version, so the floor is what CI tested.
- **`peerDependencies`**: leave a range that admits the release alone and move only the lockfile. Widen it (`^4.13.7 || ^5.0.0`) only for a major a maintainer asked for, and give the matching `devDependencies` entry the same range.
- **An exact pin** stays exact: edit it. `better-auth` has one version in `packages/auth` and `examples/better-auth`.
- **Everything else**: the lockfile alone, with ranges unchanged.

## Security

Run for every open alert, on the first night it is open. Leave an alert alone when an open PR or issue already covers it, unless a fix has since been released:

```sh
gh api --paginate 'repos/diffplug/pgstencil/dependabot/alerts?state=open&per_page=100' \
  --jq '.[] | [.number, .dependency.manifest_path, .dependency.package.name, .dependency.relationship, .security_advisory.severity, .security_vulnerability.vulnerable_version_range, (.security_vulnerability.first_patched_version.identifier // "no fix")] | @tsv'
```

1. Find every copy in the vulnerable range (`pnpm why -r <pkg>`), and compare with `pnpm audit`, which can list copies no alert names.
2. If the consumers' ranges admit the fix, lift the lockfile alone. Otherwise add an override scoped to the consumer under `overrides:` in `pnpm-workspace.yaml`, with the advisory's ID and when to remove it in a comment.
3. When the vulnerable copy reaches applications through `dependencies` of `packages/*`, raise that range too, and add a line under Unreleased in `CHANGELOG.md`. Say in the PR that it needs a release.
4. Name any copy left behind, and why.

Open one PR per run for all alerts, unless one needs a migration. When a fix is under a day old, leave it for the next run. When no fix exists, or it needs a maintainer's decision, file one tracking issue.

## Routine

Minimum age of a routine release: a patch 1 day, a minor 3 days, a major 14 days.

1. List candidates with `pnpm outdated -r`, and compare the action pins in `.github/workflows/` and `.config/tend.yaml` with their latest releases. Delete an override that no longer matches anything.
2. Read the release notes between the two versions for every direct dependency. Projects publish fixes there that raise no alert. When a release fixes a vulnerability that reaches applications, put it in its own PR, opened first, and name the advisory.
3. Open one PR for every patch and minor that belongs to no group below, `pnpm` in `packageManager` included. Drop a package that fails CI from the batch, and give the failure in the PR body.
4. Open a separate PR for each of these with an update:
   - **`better-auth`**: the integration reads its internals, so even a patch can break it. Say in the PR what changed in the parts `@pgstencil/auth` uses and what an application would notice.
   - `kysely` and `kysely-codegen`.
   - `hono` and `@hono/*`.
   - `wrangler` and `miniflare`.
   - GitHub Actions, majors included, pinned to a commit with its version in a comment. Never edit `tend-*.yaml`: change its pins in `.config/tend.yaml` and regenerate with `uvx tend@<version> init`, using the version in their header.
5. Keep `@types/node` on the major in `devEngines.runtime`. Leave Node itself to a maintainer.
6. List pending majors in the run's summary, each with what it would take, and open none. A `stripe` major moves every application's webhook endpoint (`BILLING.md` → Moving to a new Stripe API version).

## Making the change

- **Lockfile only**: `pnpm update -r --lockfile-only --no-save --depth Infinity <pkgs>`, then `pnpm install`. Edit exact pins and raised ranges first. Never edit `pnpm-lock.yaml` by hand.
- **Release age**: pnpm enforces only the one-day floor, so check dates with `npm view <pkg> time --json`. Never pass a flag that skips the cooldown.
- Read the lockfile diff before committing: every changed package must be one you meant to move, or a dependency of one.
- Run `pnpm check`, `pnpm db:verify` and, once committed, `pnpm packages:verify`. All three need Docker; without it, run the parts that don't and read the PR's `check` job.
- **Snapshots**: never edit one by hand. If an update changes one, leave the PR open with the difference explained; a maintainer runs `pnpm snapshot:update`.

The PR body lists each package with its old and new version, and anything in the release notes that affects how we use it.
