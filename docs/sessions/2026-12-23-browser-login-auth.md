# Browser login → Claude API auth (issue #4) — 2026-12-23

Goal: `kiteport login` from the persistent claude.ai browser profile must produce a working
Claude API session without the Claude Code CLI login.

## What was implemented

- `kiteport login`/`up` still opens claude.ai/code in `~/.kiteport/browser` and waits for the
  `sessionKey` cookie, then drives Claude Code's OAuth authorization-code + PKCE flow in the same
  browser context: `https://claude.ai/oauth/authorize` (client
  `9d1c250a-e61b-44d9-88ed-5944d1962f5e`, scopes `user:profile user:inference
  user:sessions:claude_code user:mcp_servers user:file_upload`) with a loopback callback
  `http://127.0.0.1:<port>/callback`, exchanges the code at
  `https://platform.claude.com/v1/oauth/token`, fetches `https://api.anthropic.com/api/oauth/profile`
  for e-mail/plan/org, and writes `~/.kiteport/oauth.json` (0600).
- `packages/claude-cloud/src/oauth.ts` reads/persists the browser-derived grant, refreshes it on
  use (`grant_type=refresh_token`, rotating the refresh token), and applies auth precedence:
  env override → valid CLI OAuth (keychain/file) → valid browser-derived OAuth → expired entries
  for status reporting (CLI before browser).
- `client.ts` reports source `browser` with account/plan/org in `status`/`doctor`/provider snapshot
  and refreshes an expired browser access token before the next API request.
- `cli.ts` updates login/up/logout/doctor messages; `logout` removes `oauth.json` too.
- Tests: auth precedence, missing/expired/refreshable browser login, OAuth exchange/refresh/profile
  mapping, `oauth.json` permissions, redacted fixture `oauth-browser-exchange.json`.
- Docs: decision 0002, `claude-cloud-protocol.md`, `operations.md`, `mobile-transport.md`,
  `README.md`, `architecture.md`.

## Verified live (2026-12-23)

- `kiteport status --json` with `CLAUDE_CONFIG_DIR=<empty>` (hidden CLI login) and a browser-shaped
  `oauth.json`: `authenticated: true`, `source: "browser"`, email/plan/org populated.
- `kiteport probe --json` in the same browser-only setup completed a cloud turn (created session,
  assistant `pong`, `result/success`, archived) in ~6.5 s with 14 requests.
- `kiteport doctor --json`: `claude login` ok via `browser`, `claude api` reachable · 3 environments.
- `https://claude.ai/oauth/authorize?...` (PKCE, loopback redirect) in Playwright/Chromium redirects
  cleanly to claude.ai login when logged out; `https://claude.com/cai/oauth/authorize` 307s to it.
  `POST https://platform.claude.com/v1/oauth/token` with the CLI OAuth user agent returns a normal
  `invalid_grant` JSON error for a bad code (bare curl UA got 429).

## Not verified live on this host

- The full interactive consent path (login in claude.ai inside `~/.kiteport/browser` → Authorize →
  token exchange) was not exercised because this host had no claude.ai browser session and no user
  at the browser window. The consent page auto-click matches `/authorize|allow access|approve/i`;
  otherwise the user can click Authorize in the visible window. The live probe above exercised the
  browser-derived credential consumer (`oauth.json`) and API path, not the browser exchange step.
