# Decisions

Short architecture decision records. Newest decisions are appended as `NNNN-title.md`.

| #                                                 | Decision                                                                                              | Status                                |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------- |
| [0001](./0001-fork-and-standalone-repo.md)        | Fork upstream T3 Code at a stable tag; standalone repo history                                        | accepted                              |
| [0002](./0002-claude-cloud-transport-and-auth.md) | Mobile-first transport (iOS default); CLI OAuth bearer for API calls                                  | accepted (browser-login auth pending) |
| [0003](./0003-create-session-and-adapter.md)      | Headless session creation via `POST /v1/sessions`; reuse ClaudeAdapter through a cloud query runner   | accepted                              |
| [0004](./0004-polling-event-store-and-budgets.md) | Ascending cursor polling + SQLite append-only log; polite budgets; shared scope only                  | accepted                              |
| [0005](./0005-repo-source-and-mirror.md)          | GitHub branch as cloud source; push thread branch; local worktree mirror (push-back needs GitHub App) | accepted, mirror sync partial         |
| [0006](./0006-packaging-updates-and-identity.md)  | npm `kiteport` launcher + GitHub Releases; own update surface; version scheme `<base>-kiteport.<n>`   | accepted                              |
