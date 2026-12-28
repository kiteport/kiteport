# The daily sentinel merges and releases its own compatibility PRs

Date: 2026-12-24 · Status: accepted (user decision)

## Decision

When the daily sentinel changes something in its Claude Cloud and mobile app track, it bumps the
Kiteport `version` by one patch in the same PR, squash-merges the PR once the live checks and CI
pass, tags the merge commit and follows the release to GitHub and npm. No human step. The steps are
in `scripts/kiteport/compat-agent-prompt.md` ("Merge and release").

A release contains everything on `main` at that merge commit, including other work that was merged
but not yet released.

## Not covered: the upstream T3 Code rebase

A rebase PR still waits for a human. It is a minor bump, not a patch; it needs a smoke test in the
real T3 Code app, which the sentinel does not run; and promoting it replaces the base of `main`
rather than adding a commit (`docs/upstream-sync.md`).

> **Amended 2026-12-28 (user decision):** the bump is now a merge of the tag instead of a rebase, so it
> adds to `main` and replaces nothing. It still waits for a human and the smoke test. See
> [the decision](./2026-12-27-landing-upstream-syncs.md).

## Why

- The Claude apps ship new versions almost daily, and a refresh only helps users once it is released.
- The checks for these changes are already automated: a live probe, a live transport smoke per
  changed platform, the unit tests and CI.

## Reopen if

An automatic release breaks users, or the rebase gains an automated real-client test.
