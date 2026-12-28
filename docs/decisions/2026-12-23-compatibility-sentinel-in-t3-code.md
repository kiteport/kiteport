# The compatibility sentinel runs as a T3 Code scheduled task on the always-on Mac, not in GitHub Actions

Date: 2026-12-23 · Status: accepted (user decision)

## Decision

Retire the scheduled GitHub Actions compatibility workflow
(`.github/workflows/kiteport-compat.yml`) and run the daily sentinel as one T3 Code scheduled task
on the always-on Mac. Each run starts a fresh T3 Code thread/worktree from the latest `origin/main`
and follows `scripts/kiteport/compat-agent-prompt.md`. The task covers both tracks:

- **Upstream T3 Code check**: find the newest stable upstream tag, rebase onto it, update policy/docs,
  run checks, and open a PR (or a conflict issue). Never promote nightlies or auto-merge the PR.
  (Amended 2026-12-28: the sentinel merges the tag instead of rebasing, see
  [the decision](./2026-12-27-landing-upstream-syncs.md).)
- **App reverse engineering + Claude probe**: run one tiny Claude Cloud probe session and archive it,
  check App Store and Google Play versions against the fixtures, download new IPA/APK artifacts
  outside git, statically analyze changed apps, update fixtures/transport/docs/tests, run a live
  transport smoke, and open a PR for changes. (Amended 2026-12-24: the sentinel also merges and
  releases that PR, see [the decision](./2026-12-24-sentinel-merges-and-releases.md).)

The task uses the local Claude Code login (keychain / `~/.kiteport/oauth.json`) and local `gh` auth;
no GitHub repository secrets are configured or needed. Reports and artifacts live under
`~/kiteport/tmp/` and are archived to the NAS `data/kiteport/mobile-apps/`; binaries never enter git.
The task settings and recreation steps are recorded in `docs/operations.md`.

## Why

- The Mac and T3 Code are always running, so the sentinel can use the local login, local tools
  (`jadx`, `plutil`, `strings`, `gh`) and persistent disk instead of ephemeral runner storage.
- A T3 Code agent run can perform real app reverse engineering when a version bumps, not just print
  a drift warning; artifacts can be kept locally/NAS for later analysis.
- The workflow had never run green and no repository secrets were configured. Moving it to T3 Code
  avoids storing a Claude OAuth bearer in GitHub and avoids ephemeral `kiteport-mobile-artifacts`
  uploads.
- The probe already downloads the IPA from the direct `decrypt.stream` mirror (HTTP 200); the
  Turnstile-gated site is `decrypt.day`, so a captcha is not actually in the current path. Running
  locally removes any remaining GitHub-runner network/IP risk and keeps the latest IPA on this Mac.

## Rejected alternatives

- **Full GitHub Actions sentinel with all three secrets**: requires user-managed `OPENCODE_API_KEY`,
  `KITEPORT_CLAUDE_ACCESS_TOKEN` and `KITEPORT_CLAUDE_ORG_UUID`; static OAuth token expiry; ephemeral
  artifacts and no local app RE tooling.
- **Split: GitHub watcher + agent only, T3 Code for the probe**: leaves two schedulers and still
  needs the GitHub agent secret; the upstream check fits naturally in the same T3 task.

## Reopen if

The Mac/T3 Code stops being always available, or the sentinel needs to run when the machine is
offline/asleep (a fixed-time slot missed by more than 10 minutes is skipped).
