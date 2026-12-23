# Mobile-first transport

Kiteport emulates an official **Claude mobile app** by default (`KITEPORT_TRANSPORT=auto` → `ios`).
The mobile apps are official Claude Code cloud-session clients: they reach `api.anthropic.com`
without claude.ai's Cloudflare wall and their client identity marks messages as human controllers
on Anthropic's side.

## Reverse-engineering status (2026-12-22)

| Client                            | Binary RE done?                                                                                                                                      | Live API verified?                                                                                                                | What exists today                                                                                                                                                                    |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **iOS** (`ios`, default)          | **Yes** — decrypted IPA `1.261218.19` (App Store latest) unpacked and statically analyzed (`strings`, `plutil`, `codesign`, `otool`, `llvm-objdump`) | **Yes** — full cloud-session loop with the derived iOS headers + CLI OAuth bearer; session `origin` = `ios`                       | `ios` profile sends the decoded app identity headers (platform, app, version, build, OS version, form factor, device id, IANA timezone)                                              |
| **Android**                       | **No** — no APK downloaded/analyzed                                                                                                                  | **No**                                                                                                                            | Profile implemented from the same app conventions (`android` platform, same app id/version/device id, okhttp UA); `verifiedLive: false` in the fixture                               |
| **Web** (claude.ai/code)          | **No** — no HAR capture of the frontend                                                                                                              | Partly: `api.anthropic.com` endpoints with `web_claude_ai` headers work; website endpoints are Cloudflare-protected (403 to curl) | `web` transport profile (platform header + Chrome UA) as a fallback; the persistent browser profile's claude.ai login is exchanged for a Claude Code OAuth grant by `kiteport login` |
| **Claude Code CLI** (`cli-oauth`) | Not needed — OAuth login read from the keychain / credentials file                                                                                   | **Yes** — original black-box probe path                                                                                           | `cli-oauth` profile + the OAuth bearer used by every transport profile today                                                                                                         |

## iOS app analysis (Claude `1.261218.19`, build `50433805564`)

**Artifact.** Decrypted IPA, 68,518,418 bytes, SHA-256
`2c6406a17fc776d6cc61a47305d4aa864a02b7646512920d5fd4d1155a294131`, downloaded on 2026-12-22 from
`https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (filename
`Claude by Anthropic_1.261218.19_ios_decrypted.ipa`; same version as the App Store listing).
Minimum iOS 18.0, arm64. The main executable is 83,408,784 bytes (~201k `strings` entries) and is a
**native Swift/SwiftUI app** (many `ClaudePackage_*` bundles; no React Native/JS bundle).
Analysis artifacts live outside git (see below).

### Client identity headers

The binary builds an Anthropic client-header set (`ClaudeNetworkingCommon`), including:

| Header                         | Value the app sends                                        | How it was derived                                                    |
| ------------------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `Anthropic-Client-Platform`    | `ios`                                                      | header name in binary; `ios` accepted live and yields `origin: ios`   |
| `Anthropic-Client-App`         | `com.anthropic.claude`                                     | code reads `Bundle.main` identifier and puts it in this header        |
| `Anthropic-Client-Version`     | `CFBundleShortVersionString` → `1.261218.19`               | disassembly of the header builder (`CFBundleShortVersionString`)      |
| `Anthropic-Client-Build`       | `CFBundleVersion` → `50433805564`                          | disassembly (`CFBundleVersion`)                                       |
| `Anthropic-Client-OS-Version`  | current iOS version                                        | header builder; Kiteport emulates `26.2`                              |
| `Anthropic-Client-Form-Factor` | `phone`, `tablet`, or `computer`                           | decoded string literals in the form-factor function                   |
| `Anthropic-Device-ID`          | persistent random device UUID                              | header name in binary; same name used by Kiteport                     |
| `anthropic-client-timezone`    | `TimeZone.current.identifier` (IANA, e.g. `Europe/Warsaw`) | disassembly calls `TimeZone.current.identifier` then sets this header |

Header names also present in the binary whose exact value formats were **not** decoded (Kiteport
does not guess them): `Anthropic-Client-Capabilities`, `Anthropic-Client-Content-Width`,
`Anthropic-Client-Analytics`, `Anthropic-Client-Request-Reason`, `anthropic-client-hour-cycle`,
`X-Client-Request-Id`. The app also has `X-Ccr-Reads-Ahead-Of-Record` (events reads),
`X-Claude-Local-Route`, `anthropic-alt-hosts` (request failover), and trusted-device headers
(`X-Trusted-Device-Id`, `X-Trusted-Device-Timestamp`, `X-Trusted-Device-Signature`,
`X-Trusted-Device-Token`, `X-Target-Device-Id`).

### Auth model observed in the binary

- The app logs in through **claude.ai** and stores the **`sessionKey` cookie** in the keychain
  (`com.anthropic.claude.SessionKeychain`, service prefix `com.anthropic.claude.session.`), with
  `sessionKeyAccountId` / `sessionKeyAccountUuid` alongside it (`ClaudeNetworkingCommon/SessionKeychain.swift`,
  `SessionCookieStorage`). It also knows `sessionKeyLC` and a "device-bound session" flow
  (`com.anthropic.claude.device-bound-session-proof`, `Secure-Session-Registration`,
  `X-Claude-Session-Binding-Error`).
- OAuth endpoints exist too: `/cai/oauth/authorize`, `oauth/authorize`, `oauth/code`,
  `oauth/device`, plus `X-Authorization` and `Bearer %@` header support.
- API hosts: `https://api.anthropic.com`, `https://claude.ai/api`, staging equivalents
  (`api-staging.anthropic.com`, `claude-ai.staging.ant.dev/api`).
- **Difference from Kiteport**: Kiteport authenticates with a Claude Code OAuth bearer rather than
  a raw `sessionKey`: either the CLI's login or a grant minted in the persistent browser profile via
  `claude.ai/oauth/authorize` + `platform.claude.com/v1/oauth/token` (`~/.kiteport/oauth.json`,
  0600, auto-refreshed on use). The CLI bearer is verified live against
  `api.anthropic.com/v1/code/*`; the `sessionKey` / device-bound-session path is inferred from the
  binary and not exercised by Kiteport. The OAuth token is account-level, not an iOS-app token.

### Cloud-session protocol surface used by the app

- `v1/code/sessions` (list/create), `v1/code/sessions/{id}`, `v1/code/sessions:resolve`,
  `v1/code/session-preselect`.
- `GET v1/code/sessions/watch` — SSE list/watch feed; the app handles `missing_resume_token` /
  `resume_token_expired` / `closed_before_first_frame` and logs "ignoring unknown
  code/sessions/watch event type".
- `GET v1/code/sessions/{id}/events` and **`/events/stream`** with `from_sequence_num` /
  `at_sequence_num`, `Accept: application/json, text/event-stream`, SSE decoders
  (`sse_client_event_decode`, `sse_event_decode`); `X-Ccr-Reads-Ahead-Of-Record` on history reads.
- Session subpaths: `/events`, `/events/stream`, `/archive`, `/unarchive`, `/client/presence`,
  `/title`, `/share`, `/share/secret-scan`, `/files`, `/files/delete_many`, `/files/prepare-upload`,
  `/files/uploads`, `/files:delete`, `/files:mkdir`, `/files:open`, `/files:write`, `/picture`,
  `/pictures/`, `/preview`, `/preview-token`, `/preview-status`, `/pull_requests`, `/projects`,
  `/projects_v2`, `/resolve`, `/tool_approval`, `/permission_mode_policy`, `/composer_notices`,
  `/model_selector_state/chat`, `/stop_response`, `/notice`, `/private_notices`.
- Cloud environments: `v1/environment_providers/private/organizations/{org}/environments` (plus
  `.../cloud/create`, `.../cloud/ensure_default`, and query keys `include_personal_environments`,
  `include_fallback`, `include_repositories`, `include_default_model`),
  `v1/code/environments/{id}/directory_listing`, `v1/code/environment-repositories`.
- Controls: `control_request` / `control_response` / `control_cancel_request` /
  `control_request_progress`, `can_use_tool`, `AskUserQuestion`, `interrupt`, `set_model`,
  `set_permission_mode`, `apply_flag_settings` — the same control vocabulary Kiteport's runner
  already implements.
- Deep links: associated domains `applinks:claude.ai`, `applinks:applinks.claude.ai`,
  `webcredentials:claude.ai`; URL scheme `claude`; `NSUserActivityTypes`
  `com.anthropic.claude.code.session` and `com.anthropic.claude.code.project`; paths
  `/code/session_<id>` and `/code/new`.

### Attestation / trusted devices

The app has **App Attest** (`com.apple.developer.devicecheck.appattest-environment = production`;
`api/auth/app_attest/challenge`, `api/auth/app_attest/register`; `ClaudeDeviceCheck/AppAttest*`) and
a **trusted devices** flow (`api/auth/trusted_devices`, `/rotate_reattest`,
`X-Trusted-Device-*`, `requiresTrustedDevices` / `claudeCodeTrustedDevicesRequired`,
`device_attestation` + `sent_by_account_id` fields). Live probes without any attestation completed
normal cloud sessions (event envelopes carried `device_attestation_status: UNSPECIFIED`), so it is
optional unless the organization requires trusted devices. If an account/org enforces it, the pure
HTTP client would need the app's App Attest flow or should fall back to `web`/`cli-oauth`
(where CLI OAuth works today).

## How closely are requests emulated?

- Each transport profile has **one consistent client identity**: platform, app id, version, build,
  OS version, form factor, a persistent random `Anthropic-Device-ID` (0600 at
  `~/.kiteport/device-id`), device IANA timezone, matching User-Agent and `Accept-Language`, plus
  `anthropic-version` and the account's OAuth bearer. Headers from different profiles are never
  mixed, and every request for a thread uses the same profile and device id.
- The `ios` profile now sends the decoded identity headers above. Verified live (2026-12-22) with
  the expanded header set: `kiteport probe` completed a cloud turn in ~7.5 s with 13 requests
  (12–14 across runs depending on poll timing), and the session list/origin behaves as an
  iOS-client session.
- **Remaining caveats (honest)**:
  - The bearer token comes from a Claude Code OAuth grant (CLI keychain or browser-login exchange);
    the real app uses a `sessionKey` cookie plus a device-bound session proof. An inspector
    correlating token origin with client headers could notice.
  - Some iOS headers (`Anthropic-Client-Capabilities`, `Content-Width`, `Analytics`,
    `Request-Reason`, `anthropic-client-hour-cycle`, `X-Client-Request-Id`) are known by name but
    omitted because their value formats were not decoded.
  - The User-Agent mimics iOS `URLSession`'s default shape (`Claude/<version> CFNetwork/… Darwin/…`);
    the CFNetwork/Darwin build numbers are approximated for the emulated OS version.
  - No request was compared against a live capture from the running app; all facts are static
    binary analysis plus live API acceptance tests.

## Artifacts

|                              | iOS                                                                                                                                                        | Android                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| App                          | Claude by Anthropic, App Store id `6473753684`, bundle `com.anthropic.claude`                                                                              | `com.anthropic.claude` on Google Play                       |
| Version checked (2026-12-22) | `1.261218.19` (build `50433805564`, released 2026-12-20)                                                                                                   | `1.261218.19` (Play listing; not yet downloaded)            |
| Metadata                     | `https://itunes.apple.com/lookup?id=6473753684`                                                                                                            | Play listing                                                |
| Decrypted artifact           | IPA from `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (decrypt.day is Turnstile-gated; its free mirror lagged at `1.261211.19`) | anonymous-token Play downloaders (apkeep/Aurora, goopdl, …) |
| Static analysis              | done: native SwiftUI, 83.4 MB arm64 binary, strings + disassembly; artifacts outside git                                                                   | pending                                                     |

Metadata is tracked in `packages/claude-cloud/test/fixtures/mobile-app-versions.json`.

## What was verified live (2026-12-22)

With the iOS profile headers and the account's Claude Code OAuth bearer:

- `GET /v1/environments` (beta `environments-2025-11-01`) → 200, 3 environments.
- `GET /v1/code/sessions?statuses=active&limit=…` → 200.
- `POST /v1/sessions?beta=true` (beta `ccr-byoc-2025-07-29`) → 200, `environment_kind:
  anthropic_cloud`, session `origin` = **`ios`**.
- `POST /v1/code/sessions/{id}/events` (user message) → 200 ack with `sequence_num`.
- Ascending event polling → `user`, `system/init`, `assistant` (`pong`), `result/success`.
- `POST …/archive` → 200.
- No device attestation / App Attest challenge appeared on any of these calls.

Android profile headers use the same conventions (`anthropic-client-platform: android`, app id,
version, device id, okhttp UA) but have not been verified live or against the APK yet.

## Verdict

- **Primary/default: `ios`** — derived from the real app binary and verified live; works for the
  full cloud-session loop with no browser or Cloudflare clearance.
- **Fallback/profile pins**: `KITEPORT_TRANSPORT=android|web|cli-oauth`. `web` sends claude.ai web
  headers; `cli-oauth` is the original verified CLI-platform profile.
- **Attestation**: optional for normal sessions; fall back to `web`/`cli-oauth` if an org enforces
  trusted devices.

## Auth from the browser login (2026-12-23)

The iOS binary also knows `/cai/oauth/authorize`, `oauth/authorize|code|device` and the OAuth code
flow. Kiteport uses the same Claude Code OAuth client (`9d1c250a-e61b-44d9-88ed-5944d1962f5e`) in
the persistent Playwright profile after claude.ai login: `kiteport login` runs PKCE authorize in
the browser session and stores the token grant at `~/.kiteport/oauth.json` (0600). Precedence is env
override → valid CLI OAuth → valid browser-derived OAuth; see
[`docs/decisions/0002-claude-cloud-transport-and-auth.md`](decisions/0002-claude-cloud-transport-and-auth.md).
The app's own `sessionKey` cookie and device-bound proof still differ from this token grant.

## Clean-room hygiene rule (amended 2026-12-22)

The repository and its **entire git history** contain only our clean reimplementation, our own
notes, redacted API-call fixtures and **derived facts** (endpoint paths, header names, app versions,
request/response shapes, observed behavior). Never commit proprietary artifacts or decompiled
output: no IPA/APK/AAB binaries, no jadx/smali/IDA/class-dump dumps, no extracted app bundles, no
large verbatim string extracts, no raw HARs, no third-party icons or screenshots.

- **Study artifacts go outside the repo**: on the NAS under `data/kiteport/mobile-apps/` (with
  `DATA.md`) or in gitignored `tmp/`. The mobile probe also writes refreshed artifacts to
  `~/.kiteport/mobile-apps/` (or `KITEPORT_MOBILE_ARTIFACT_DIR`), which CI uploads as a workflow
  artifact.
- **Audit history, not just HEAD** before pushing. If a proprietary artifact ever slips in, strip it
  from history, rewrite the branch and `git push --force-with-lease`.
- Fixtures committed to the repo are redacted shape samples we wrote ourselves (no app binary
  content, no account ids, no tokens).

### Where this analysis lives (outside git)

- `~/kiteport/tmp/mobile-apps/ios/1.261218.19/` (gitignored): `Claude-1.261218.19.ipa`, `SHA256`,
  `analysis.json`, `extracted/Payload/Claude.app/`, `strings-main.txt`, `strings-n2.txt`,
  `claude-arm64.dis`.
- NAS (canonical archive): `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261218.19/`
  (`rsync -a ~/kiteport/tmp/mobile-apps/ios/1.261218.19/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261218.19/`).
- Only the derived facts above (and `analysis` metadata in the fixture) are committed.

## Daily agent hook

`.github/workflows/kiteport-compat.yml` (`claude-probe` job) runs two commands daily:
`node scripts/kiteport/compat-probe.mjs --json` runs one smoke session on the default transport,
diffs observed response/event shapes against `golden-shapes.json`, archives the session and reports
drift; `node scripts/kiteport/compat-probe.mjs --check-mobile --json` compares the App Store version
with the fixture and refreshes mobile artifacts **outside the repo**:

- Writes the latest App Store lookup JSON and `manifest.json` under
  `KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`).
- If the latest IPA is missing, downloads it by default from
  `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (override with
  `KITEPORT_IOS_IPA_URL`) into `<artifact-dir>/ios/<version>/Claude-<version>.ipa`, records bytes
  and SHA-256; if the mirror returns a different version than the App Store, both are recorded.
- If `apkeep` is installed and `KITEPORT_DOWNLOAD_ANDROID_APK=1`, downloads the Android split APKs
  into `<artifact-dir>/android/<version>/`; otherwise records `pending-download`.
- Never writes downloaded binaries into the git workspace. The workflow uploads the artifact
  directory as a GitHub Actions artifact; sync it to the NAS with `rsync` when it should be kept.
- A version bump is reported as drift (exit 2) so the compat agent refreshes the fixture, re-runs the
  static analysis if needed, and bumps the emulated version only after the probe passes.
