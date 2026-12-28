# Decisions

Short architecture decision records. Newest decisions are appended as `YYYY-MM-DD-slug.md`
(`0001`–`0006` are earlier numbered records from the first build session).

| Decision                                                                                                                                                | Status                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| [0001 — Fork upstream T3 Code at a stable tag; standalone repo](./0001-fork-and-standalone-repo.md)                                                     | accepted (amended 2026-12-28)         |
| [0002 — Mobile-first transport; CLI OAuth bearer for API calls](./0002-claude-cloud-transport-and-auth.md)                                              | accepted (browser-login auth pending) |
| [0003 — Headless session creation via `POST /v1/sessions`; reuse ClaudeAdapter through a cloud query runner](./0003-create-session-and-adapter.md)      | accepted                              |
| [0004 — Ascending cursor polling + SQLite append-only log; polite budgets; shared scope only](./0004-polling-event-store-and-budgets.md)                | accepted                              |
| [0005 — GitHub branch as cloud source; push thread branch; local worktree mirror](./0005-repo-source-and-mirror.md)                                     | accepted (amended 2026-12-27)         |
| [0006 — npm `kiteport` launcher + GitHub Releases; own update surface; version scheme](./0006-packaging-updates-and-identity.md)                        | accepted                              |
| [2026-12-22 — iOS client header profile from the 1.261218.19 IPA; refined by the 2026-12-23 runtime capture](./2026-12-22-ios-client-header-profile.md) | accepted (amended 2026-12-24)         |
| [2026-12-22 — Mobile app study artifacts outside git; only derived facts committed](./2026-12-22-clean-room-artifacts-outside-git.md)                   | accepted (user constraint)            |
| [2026-12-23 — Compatibility sentinel runs as a T3 Code scheduled task on the always-on Mac](./2026-12-23-compatibility-sentinel-in-t3-code.md)          | accepted (user decision)              |
| [2026-12-23 — Kiteport icon, hero and web icons: a kite moored to a port light](./2026-12-23-brand-identity.md)                                         | accepted                              |
| [2026-12-24 — The sentinel merges and releases its own compatibility PRs](./2026-12-24-sentinel-merges-and-releases.md)                                 | accepted (user decision)              |
| [2026-12-27 — T3 Code bumps are merges and land without a force-push](./2026-12-27-landing-upstream-syncs.md)                                           | accepted (user decision, 2026-12-28)  |
