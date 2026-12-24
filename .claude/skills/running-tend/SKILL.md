---
name: running-tend
description: Project-specific instructions for tend workflows running on this repo.
---

# Running tend on pgstencil

## Keep vulnerabilities private

This repository is public, and so are its run logs. **Never describe a vulnerability in these packages in an issue, a PR, a review or a comment here**, and don't open a public PR that fixes one. Report it through the private form in `SECURITY.md` → Reporting a vulnerability, and write nothing about it anywhere else. A published advisory in a dependency is already public: handle it as below.

## What the sandbox cannot run

It has no Docker, so `pnpm db:verify`, `pnpm packages:verify` and the integration tests fail there. Run `pnpm format:check`, `pnpm typecheck`, `pnpm test:scripts` and `pnpm test:unit`, and read the `check` job on the PR for the rest. Never skip or weaken a test because it needs Docker.

## Nightly

- **Skip Step 4 (recent commits) and Step 6 (rolling survey).** `security-audit` reads the code and reports privately.
- **Step 5: load `.claude/skills/dependency-update/SKILL.md` and run its Security section** for every open Dependabot alert, on the first night it is open. This replaces the upstream step's "open for more than a few days".

## Weekly

- **Step 5: run the Routine section of the same skill.** Leave every PR for a maintainer to merge.
