# 0002 — Mobile-first transport; OAuth bearer for API calls

**Status:** accepted (2026-12-22); amended 2026-12-23 — browser login now yields a working API login;
amended 2026-12-25 — `auto` resolves to `cli-oauth`, not `ios`, and the `web` profile is removed.

## Decision

- Until the 2026-12-25 amendments below, the default transport profile was **`ios`**
  (`KITEPORT_TRANSPORT=auto` → `ios`) and `android`, `web` and `cli-oauth` were selectable. Each
  profile owns one consistent identity (headers, UA, emulated client version) and never mixes
  cookies from another profile.
- API requests authenticate with a **Claude Code OAuth bearer**, never logged. Credential precedence:
  1. `KITEPORT_CLAUDE_ACCESS_TOKEN` (+ optional `KITEPORT_CLAUDE_ORG_UUID`) env override.
  2. A valid **Claude Code CLI OAuth login** (macOS keychain `Claude Code-credentials` /
     `~/.claude/.credentials.json`, org/account from `~/.claude.json`). Kiteport only reads it.
  3. A valid **browser-derived OAuth login** (`~/.kiteport/oauth.json`, 0600) created by
     `kiteport login` / `up`: the persistent Playwright profile (`~/.kiteport/browser`) signs in to
     claude.ai, then Kiteport runs Claude Code's OAuth authorization-code + PKCE flow in that
     browser session (`claude.ai/oauth/authorize` → `platform.claude.com/v1/oauth/token`) and stores
     the access/refresh tokens and account profile locally. Kiteport owns this grant and refreshes
     it on the next API request when the access token expires.
  4. Expired entries are still reported by `status`/`doctor` (CLI before browser), so an old login
     is distinguishable from no login.

## Amendment 2026-12-25: the default profile matches the bearer

`auto` now resolves to **`cli-oauth`**, and that profile sends `anthropic-client-platform:
claude_code_cli` instead of `web_claude_ai`. The server only stamps `client_platform` on a message
when the platform header fits the OAuth client, and Claude treats unstamped messages as coming from
another Claude session. In live probes `ios`, `android` and `web_claude_ai` were never stamped;
`claude_code_cli` was. `ios` and `android` remain selectable.

Rejected: writing `client_platform` into the message payload (it is the server's own provenance
mark), and sending only messages with the CLI platform (it mixes two identities in one thread).

**Reopen if** Kiteport authenticates with the apps' `sessionKey`, which may make a mobile platform
header acceptable.

## Amendment 2026-12-25: the `web` profile is removed

Every request with `KITEPORT_TRANSPORT=web` failed with a 401, because its browser headers made the
API apply its CORS check. Dropping those headers would not have made it useful: `web_claude_ai` is
never stamped as the user with Kiteport's Claude Code bearer. A leftover `KITEPORT_TRANSPORT=web`
falls back to `auto` with a warning on stderr, like any other unsupported value, so an old
`service.env` does not stop the server.

## Evidence

See `docs/claude-cloud-protocol.md` and `docs/mobile-transport.md`: the iOS header set with the CLI
OAuth bearer completed the full cloud-session loop live (list environments/sessions, create, send,
poll to `result`, archive) and the created session reported `origin: ios`. The iOS identity headers
were confirmed and extended by static analysis of the `1.261218.19` IPA
(`docs/decisions/2026-12-22-ios-client-header-profile.md`). No device attestation was requested on
the routes used. The binary also shows the app itself authenticates with a claude.ai `sessionKey`
stored in the keychain plus a device-bound session proof; Kiteport exchanges the browser's
`sessionKey` login for a Claude Code OAuth grant instead of replaying the app's device-bound
proof. The authorize and token endpoints and client ID are the same ones the Claude Code CLI
(`2.1.356`) uses; the authorize endpoint redirects `claude.com/cai/oauth/authorize` to
`claude.ai/oauth/authorize`, which accepts the persistent profile's claude.ai session cookie.

## Consequences

- Browser-only users no longer need `claude` logged in: `kiteport login` + `kiteport probe` works
  with only the persistent browser profile.
- CLI OAuth still works unchanged when present and takes precedence over browser-derived tokens;
  Kiteport never refreshes or rotates the CLI's refresh token.
- `kiteport logout` clears the browser profile, `~/.kiteport/oauth.json` and the environment pick;
  the Claude Code CLI login stays managed by `claude`.
- `KITEPORT_TRANSPORT=ios` or `android` pin a mobile profile, with the limitation above.
