# 0002 — Mobile-first transport; CLI OAuth bearer for API calls

**Status:** accepted (2026-12-22). Browser-login-derived API auth is the remaining gap.

## Decision

- Default transport profile is **`ios`** (`KITEPORT_TRANSPORT=auto` → `ios`, with `android`, `web`,
  and `cli-oauth` selectable). Each profile owns one consistent identity (headers, UA, emulated
  client version) and never mixes cookies from another profile.
- Auth for API requests comes from the **Claude Code CLI OAuth login** (keychain
  `Claude Code-credentials` / `~/.claude/.credentials.json`, org UUID from `~/.claude.json`), read
  per request and never logged. `KITEPORT_CLAUDE_ACCESS_TOKEN` (+ optional
  `KITEPORT_CLAUDE_ORG_UUID`) is an optional env override read before the keychain/file.
- The persistent Playwright profile (`~/.kiteport/browser`) is the claude.ai login window/fallback
  used by `kiteport login`/`up`; today its cookie is not exchanged for an API bearer token.

## Evidence

See `docs/claude-cloud-protocol.md` and `docs/mobile-transport.md`: the iOS header set with the CLI
OAuth bearer completed the full cloud-session loop live (list environments/sessions, create, send,
poll to `result`, archive) and the created session reported `origin: ios`. The iOS identity headers
were confirmed and extended by static analysis of the `1.261218.19` IPA
(`docs/decisions/2026-12-22-ios-client-header-profile.md`). No device attestation was requested on
the routes used. The binary also shows the app itself authenticates with a claude.ai `sessionKey`
stored in the keychain plus a device-bound session proof, which is why browser-only logins still need
the CLI login today.

## Consequences

- Users with only a browser login need `claude` logged in once (or `claude auth login`) until a
  browser→OAuth token exchange is added.
- `KITEPORT_TRANSPORT=cli-oauth` or `web` are quick fallbacks if mobile routes start being gated.
