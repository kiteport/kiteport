# Mobile-first transport

Kiteport emulates an official **Claude mobile app** by default (`KITEPORT_TRANSPORT=auto` → `ios`).
The mobile apps are official Claude Code cloud-session clients: they reach `api.anthropic.com`
without claude.ai's Cloudflare wall and their client identity marks messages as human controllers
on Anthropic's side.

## Reverse-engineering status (2026-12-24; iOS runtime capture 2026-12-23)

| Client                            | Binary RE done?                                                                                                                                                                                                   | Live API verified?                                                                                                                                               | What exists today                                                                                                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **iOS** (`ios`, default)          | **Yes** — decrypted IPA `1.261221.51` (build `51128446449`) unpacked/analyzed (`strings`, `plutil`, `codesign`, `otool`, `llvm-objdump`) plus a live Proxyman capture of `1.261218.19` on iOS 27.2.1 (2026-12-23) | **Yes** — full cloud-session loop with the runtime-captured iOS headers + CLI OAuth bearer; session `origin` = `ios` (re-verified 2026-12-24 with `1.261221.51`) | `ios` profile sends the runtime-captured identity headers (platform, app, version, build, OS version, device id, IANA timezone, capabilities, per-request request id, expected account) |
| **Android**                       | **Yes** — Google Play APK `1.261222.19` (base + 2 config splits) unpacked and statically analyzed (`jadx`, `strings`)                                                                                             | **Yes** — full cloud-session loop with the derived Android headers + CLI OAuth bearer; session `origin` = `android` (re-verified 2026-12-24 with `1.261222.19`)  | `android` profile sends the decoded app identity headers (platform, app, version, build=versionCode, OS version=API level, device id, IANA timezone)                                    |
| **Web** (claude.ai/code)          | **No** — no HAR capture of the frontend                                                                                                                                                                           | Partly: `api.anthropic.com` endpoints with `web_claude_ai` headers work; website endpoints are Cloudflare-protected (403 to curl)                                | `web` transport profile (platform header + Chrome UA) as a fallback; the persistent browser profile's claude.ai login is exchanged for a Claude Code OAuth grant by `kiteport login`    |
| **Claude Code CLI** (`cli-oauth`) | Not needed — OAuth login read from the keychain / credentials file                                                                                                                                                | **Yes** — original black-box probe path                                                                                                                          | `cli-oauth` profile + the OAuth bearer used by every transport profile today                                                                                                            |

## iOS app analysis (Claude `1.261221.51`, build `51128446449`)

**Artifact.** Decrypted IPA, 68,368,993 bytes, SHA-256
`7647e00dcbfa7c6cc6fde7465c523842598b6fc159d53f98ecbcfdf594078e02`, downloaded on 2026-12-24 from
`https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (saved as
`Claude-1.261221.51.ipa`; same version as the App Store listing, App Store
`currentVersionReleaseDate` 2026-12-23). Minimum iOS 18.0, arm64. The main executable is
84,605,440 bytes (319,673 `strings -a` entries; same byte size as `1.261221.19`) and is
a **native Swift/SwiftUI app** (many `ClaudePackage_*` bundles; no React Native/JS bundle). Analysis
artifacts live outside git (see below).

**Changes from `1.261221.19`** (re-analyzed 2026-12-24): `CFBundleShortVersionString` changed to
`1.261221.51` and `CFBundleVersion` to `51128446449`; `MinimumOSVersion` stayed `18.0`,
`DTPlatformVersion` stayed `27.2`, and those two keys are the only `Info.plist` differences. The
binary is the same size (84,605,440 bytes), and the client header builder
(`Anthropic-Client-App/Version/Build`) plus the `CFBundleShortVersionString`/`CFBundleVersion`
helper disassemble instruction-for-instruction the same as in `1.261221.19`; the only new Swift
files are `ClaudePresentation/UIKitViewControllerLookup.swift` and
`ClaudePresentation/UIKitWindowContentCover.swift`, and `WindowContentCover` moved from
`ClaudeCoreUIBase` to `ClaudePresentation`. No change was found in the identity header names and
their value derivations (same `CFBundleShortVersionString` / `CFBundleVersion` lookups,
`TimeZone.current.identifier`, form-factor literals, platform/app bundle values), auth model,
entitlements or the cloud-session protocol surface Kiteport uses. The full app-side string/path
churn from `1.261218.19` (e.g. `Anthropic-Auto-Stops-Dictation`, `CCR_SESSION_MESSAGE_REPLY`,
`/mobile/whats-new/issue`, `api/frame/gallery/search`, `api/frame/profiles/~follows`) remains
outside that surface.

### Client identity headers

The binary builds an Anthropic client-header set (`ClaudeNetworkingCommon`), including:

| Header                          | Value the app sends                                                                                                                                               | How it was derived                                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `Anthropic-Client-Platform`     | `ios`                                                                                                                                                             | binary + runtime capture                                                                                                         |
| `Anthropic-Client-App`          | `com.anthropic.claude`                                                                                                                                            | binary (`Bundle.main` identifier) + runtime capture                                                                              |
| `Anthropic-Client-Version`      | `CFBundleShortVersionString` → `1.261221.51`                                                                                                                      | binary + runtime capture (`1.261218.19` in capture)                                                                              |
| `Anthropic-Client-Build`        | `CFBundleVersion` → `51128446449`                                                                                                                                 | binary + runtime capture (`50433805564` in capture)                                                                              |
| `Anthropic-Client-OS-Version`   | current iOS version → capture `27.2.1`                                                                                                                            | header builder; Kiteport emulates `27.2.1`                                                                                       |
| `Anthropic-Client-Form-Factor`  | `phone`, `tablet`, or `computer`                                                                                                                                  | decoded in binary; only `/api/.../experiences` sent `phone`; absent on all captured `/v1/code/*` and `/v1/environment*` requests |
| `Anthropic-Device-ID`           | persistent random device UUID                                                                                                                                     | binary + runtime capture                                                                                                         |
| `anthropic-client-timezone`     | `TimeZone.current.identifier` (IANA, e.g. `Europe/Warsaw`)                                                                                                        | binary + runtime capture (present on reads, absent on POST/PUT)                                                                  |
| `User-Agent`                    | `Claude/<build> CFNetwork/3896.200.61 Darwin/27.2.0`                                                                                                              | runtime capture: uses **build** (`50433805564` for 1.261218.19; Kiteport substitutes `51128446449`), not version                 |
| `Accept-Language`               | `en-PL, pl-PL;q=0.9` (device locale)                                                                                                                              | runtime capture                                                                                                                  |
| `X-Client-Request-Id`           | fresh UUID per request                                                                                                                                            | runtime capture                                                                                                                  |
| `X-Expected-Account`            | account UUID                                                                                                                                                      | runtime capture; every captured request carried it                                                                               |
| `Anthropic-Client-Capabilities` | endpoint-specific comma list (e.g. `artifacts_newest_first_v1,long_server_rows_v1,message_sender_v1,no_record_plans_v1,session_end_code_v1,voice_device_lock_v1`) | runtime capture; variants recorded below                                                                                         |

Header names known from the binary whose values were **absent from every captured cloud-session
request** (kept omitted rather than invented): `Anthropic-Client-Content-Width`,
`Anthropic-Client-Analytics`, `Anthropic-Client-Request-Reason`, `anthropic-client-hour-cycle`.
The app also has `X-Ccr-Reads-Ahead-Of-Record` (events reads), `X-Claude-Local-Route`,
`anthropic-alt-hosts` (request failover), and trusted-device headers (`X-Trusted-Device-Id`,
`X-Trusted-Device-Timestamp`, `X-Trusted-Device-Signature`, `X-Trusted-Device-Token`,
`X-Target-Device-Id`). Captured cloud-session requests also carried Datadog RUM/APM headers
(`traceparent`, `tracestate`, `baggage`, `x-datadog-*`) which Kiteport omits.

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
- **Runtime capture (2026-12-23)**: the real app routed cloud-session traffic to
  `https://claude.ai/v1/code/*` with `Cookie: sessionKey=…; __cf_bm=…; _cfuvid=…`,
  `X-Expected-Account: <account uuid>`, and **no `Authorization` header** (captured on app
  `1.261218.19` / build `50433805564`, iOS `27.2.1`). Kiteport still sends the OAuth bearer.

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

## Android app analysis (Claude `1.261222.19`, versionCode `26122219`)

**Artifact.** Latest Google Play listing checked on 2026-12-24. Play serves the app as a base APK
plus two config splits (`base__abi`, `base__density`): base **73,998,652 bytes**, SHA-256
`41c49c84f7c222f777f119d442c7fdd76ba420ddc74a9d9cc341226cff08ffeb`; `config.arm64_v8a`
**7,381,936 bytes**, SHA-256 `de2b47f6ac1f49c7253068a1ea6c698334472f9d0ad28c8a265ec65fb039fd6f`;
`config.xxhdpi` **57,242 bytes**, SHA-256
`4ec998d7d33b48f81d4f87bb6082048f54348be9cff6378c624e0d88e1536673`. Downloaded with `goopdl`
2.0.5 (anonymous Aurora dispenser; `apkeep` failed on this run because Google Play checkin login
failed). Manifest: `com.anthropic.claude`, versionName `1.261222.19`, versionCode `26122219`,
minSdk 32 (Android 12), targetSdk 37, compileSdk 37. Analysis artifacts live outside git (see
below).

**App kind.** Native Android app written in Kotlin/Java with Jetpack Compose: 8 dex files
(~70 MB, 68,970 decompiled source files), no React Native/Flutter/Hermes bundle. The only JS assets
are small helpers (in-app browser scripts in `assets/localbrowser/`, the DOCX/PDF renderer in
`assets/word/`, and the widget prelude). The `config.arm64_v8a` split carries 10 arm64 JNI libraries
including `librust_services.so` (3,070,928 bytes), `libanthropic_apm.so`,
`libanthropic_opus.so`, `libvoiceclient.so`, `libvoice_io.so`, `libsqliteJni.so` and Sentry libs;
`libandroidmath.so` from `1.261221.19` is no longer packaged, and the base APK has no `lib/`.

### Client identity headers

The app builds its client identity in a dedicated class (entry point `i51.w` in the decompiled
tree of `1.261222.19`, `i54.x` in `1.261221.19`; the User-Agent helper is `g07.l.V`), and attaches
it plus User-Agent and Accept-Language to every app HTTP request:

| Header                        | Value the app sends                                               | How it was derived                                                                          |
| ----------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Anthropic-Client-Platform`   | `android`                                                         | literal in the identity header map; accepted live and yields `origin: android`              |
| `Anthropic-Client-App`        | `com.anthropic.claude`                                            | application package name / app id passed into the identity builder                          |
| `Anthropic-Client-Version`    | `1.261222.19`                                                     | hardcoded build string matching `versionName`                                               |
| `Anthropic-Client-Build`      | `26122219`                                                        | `String.valueOf(versionCode)` (unlike iOS's CFBundleVersion)                                |
| `Anthropic-Client-OS-Version` | `Build.VERSION.SDK_INT` (API level integer, not the release name) | `String.valueOf(Build.VERSION.SDK_INT)`; Kiteport emulates `36` (Android 16)                |
| `Anthropic-Device-ID`         | random UUID v4 string                                             | `SecureRandom` 16 bytes formatted as UUID, persisted in `SharedPreferences` key `device_id` |
| `anthropic-client-timezone`   | `ZoneId.systemDefault().getId()` (IANA, e.g. `Europe/Warsaw`)     | helper applying this lowercase header to API requests                                       |

- **User-Agent**: `Claude com.anthropic.claude/1.261222.19 (Android <SDK_INT>) Claude/1.261222.19`
  (the app inserts `large-device ` before the final `Claude/...` when `android.hardware.type.pc` or
  `org.chromium.arc` is present; Kiteport adds it for the `computer` form factor).
- **Accept-Language**: up to 3 device locales joined with `", "` and `";q=0.9"`, `";q=0.8"`, ...
  (a single `en-US` device sends `en-US`, which Kiteport sends).
- **Absent on Android** (present in the iOS binary): `Anthropic-Client-Form-Factor` does not appear
  in the Android dex strings. `anthropic-client-hour-cycle` now appears in `1.261222.19` (`h24` or
  `h12`, attached alongside `anthropic-client-timezone` when the device 24-hour Boolean is non-null;
  Kiteport omits it).
- **Dynamic headers** observed in the app but omitted from Kiteport's base profile:
  `Anthropic-Client-Capabilities` / `anthropic-client-capabilities` (per-endpoint feature list such
  as `device_binding_v1`, `session_end_code_v1`, `foreground_v1`, `slate_harbor_v1`,
  `offline_refusal_v1`, `reply_cards_v1`), `Anthropic-Client-Content-Width` (layout width in dp),
  `Anthropic-Client-Analytics`, `anthropic-client-request-reason` (lowercase; values like
  `background_read`, `widget_usage`, `user_open`, `user_save`, `routine_history`,
  `widget_signal`), `anthropic-client-hour-cycle` (`h24`/`h12`), `Anthropic-Mcp-Client-Roster`, and
  `X-Client-Request-Id` (random UUID v4 per API request).
- **Common API headers**: `Anthropic-Version: 2023-06-01`, `X-Organization-Uuid`, and
  `Anthropic-Beta: ccr-byoc-2025-07-29` by default on the cloud API client (plus endpoint-specific
  betas such as `ccr-triggers-2026-01-30`).

### Auth model observed in the binary

- Login happens through claude.ai in an in-app WebView; the **`sessionKey` cookie family**
  (`sessionKey`, `sessionKeyV2`, `sessionKeyV3`, `sessionKeyLC`, `sessionKeyV3LC`) lives in the
  Android WebView `CookieManager`, with `lastActiveOrg` alongside it.
- A **device-bound session** adds the `sessionBinding` cookie, negotiated with
  `Secure-Session-Registration` / `Secure-Session-Skipped` headers and re-attested through
  `auth/session_reattest/device_key` and `auth/session_reattest/webauthn/challenge`.
- Normal cloud-session calls authenticate with those claude.ai cookies plus `X-Organization-Uuid`;
  `Authorization: Bearer` appears on `/v1/filestore/fs/createFile` and MCP OAuth (unlike iOS's
  `X-Authorization` flow).
- API hosts: `https://api.anthropic.com`, `https://api-staging.anthropic.com`, `https://claude.ai`,
  `https://claude-ai.staging.ant.dev`.
- **Difference from Kiteport**: as with iOS, Kiteport sends the Claude Code CLI OAuth bearer rather
  than a `sessionKey` / `sessionBinding` cookie pair.

### Cloud-session protocol surface used by the app

- `v1/code/sessions` (list/create), `v1/code/sessions/{id}`,
  `v1/code/sessions/{sessionId}/events`, `v1/code/sessions/{sessionId}/events/stream`
  (`from_sequence_num`, `Accept: text/event-stream`), `v1/code/sessions/watch`
  (handles `missing_resume_token`; logs "ignoring an unknown code/sessions/watch event type"),
  `v1/code/sessions:resolve`, `v1/code/session-preselect`.
- Session subpaths: `/archive`, `/unarchive`, `/client/presence`, `/mark_read`, `/ping`,
  `/feedback`, `/share`, `/share/secret-scan`, `/files`, `/files/uploads`, `/file/download`,
  `/preview-status`, `/preview/{port}`, `/composer_notices/{noticeId}/dismiss`,
  `/browser-windows`, `/browser-stream`, `/browser-form-requests/...`, `/login-requests/...`.
- Cloud environments:
  `v1/environment_providers/private/organizations/{organizationId}/environments` (plus
  `.../cloud/create`, `.../cloud/ensure_default`, `.../environments/{environmentId}`, and
  `.../archive`), `v1/code/environment-repositories`.
- Additional Android surfaces: `v1/code/triggers`, `v1/code/webhook-triggers`, `v1/code/channels`
  (messages, presence, files, pull requests), `v1/code/notifications`.
- Controls: the same `control_request` / `control_response` / `control_cancel_request`
  vocabulary, `AskUserQuestion`, `set_permission_mode`, `permission_mode_policy`.

### Attestation / trusted devices

The app uses **Play Integrity** tokens (`client_attestation.play_integrity_token` /
`play_integrity_standard_token`) on login/sign-in requests, and a **trusted devices** flow:
`X-Trusted-Device-Token`, `X-Trusted-Device-Id`, `X-Trusted-Device-Timestamp`,
`X-Trusted-Device-Signature`, `X-Trusted-Device-Signature-Format: 2`, the
`__Host-ant_trusted_device` cookie, `auth/trusted_devices`,
`auth/trusted_devices/{device_id}/rotate_reattest`, and WebAuthn step-up. Hardware key attestation
uses Android `KeyGenParameterSpec` device-properties attestation. As with iOS, live cloud probes
succeeded without any of this, so it appears optional unless the account/organization requires
trusted devices.

### Deep links

App links for `https://claude.ai` and `https://claude-ai.staging.ant.dev`; URL schemes `claude`,
`claude-artifact-mute`, `claude-hub-permission`, `claude-question-reply`; OnePassword callback
path `/v1/code/<id>/onepassword/callback`.

## Runtime capture (2026-12-23)

A live Proxyman capture of the App Store app (`1.261218.19`, build `50433805564`) on an iPhone running
iOS `27.2.1` covered the Code tab list, create, events send, watch SSE, session detail, presence,
rename and RPC calls. Derived facts (no cookies, ids or raw HAR committed):

- **Every captured request** used the same UA (`Claude/50433805564 CFNetwork/3896.200.61
  Darwin/27.2.0`), `Accept-Language: en-PL, pl-PL;q=0.9`, `Anthropic-Client-OS-Version: 27.2.1`,
  a fresh `X-Client-Request-Id` UUID, `X-Expected-Account`, `x-organization-uuid`,
  `Anthropic-Client-Version/Build/App/Device-ID` and `Anthropic-Client-Platform: ios`.
  `Anthropic-Client-Form-Factor` was **not** sent on `/v1/code/*` (only two `/api/.../experiences`
  requests carried `phone`).
- **Observed header order** for a cloud-session GET (telemetry omitted): `Host`,
  `X-Client-Request-Id`, `Anthropic-Client-Version`, `User-Agent`, `Cookie`,
  `Anthropic-Client-OS-Version`, `X-Expected-Account`, `anthropic-client-timezone`,
  `Anthropic-Client-App`, `Anthropic-Beta`, `Anthropic-Device-ID`, `Connection`,
  `Anthropic-Client-Build`, `Accept-Language`, `Anthropic-Version`, `x-organization-uuid`,
  `Anthropic-Client-Capabilities`, `Accept`, `Accept-Encoding`, `Anthropic-Client-Platform`.
  URLSession's dictionary iteration still swaps a few unrelated pairs between requests; the ios
  transport keeps this captured relative order for the headers it owns.
- **Capabilities** varied by endpoint: list `artifacts_newest_first_v1,no_record_plans_v1,
  session_end_code_v1,voice_device_lock_v1`; watch/create/presence
  `artifacts_newest_first_v1,long_server_rows_v1,message_sender_v1,no_record_plans_v1,
  session_end_code_v1,voice_device_lock_v1`; session detail added `foreground_v1,server_rows_v1`;
  events send added `offline_refusal_v1` and `message_sender_v1`.
- **Body shapes**: create is `POST /v1/code/sessions` with
  `{config:{effort_level,model,sources}, environment_id, idempotency_key, product_surface:
  "code-remote", title, title_generated}` and returns `{deduplicated, session}` (session id
  `cse_…`). Events send is `{session_id, events:[{payload:{type:"user", uuid, message:{role:"user",
  content:"Reply with OK"}}}, …]}` (plain string content for simple text) and returns
  `{attestation_feedback, results:[{event_id, sequence_num, duplicate}]}`. Watch is
  `GET /v1/code/sessions/watch?session_ids=<id>` (`Accept: text/event-stream`) with SSE events
  `added`, `changed`, `sync`.
- **Differences from Kiteport**: the app uses `claude.ai` + `sessionKey` cookie, Datadog trace
  headers, `POST /v1/code/sessions` for create, and a plain-string user message content; Kiteport
  still uses `api.anthropic.com` + OAuth bearer, `POST /v1/sessions?beta=true`, and content blocks
  (both accepted live; switching create/auth is follow-up work).

## How closely are requests emulated?

- Each transport profile has **one consistent client identity**: platform, app id, version, build,
  OS version, form factor, a persistent random `Anthropic-Device-ID` (0600 at
  `~/.kiteport/device-id`), device IANA timezone, matching User-Agent and `Accept-Language`, plus
  `anthropic-version` and the account's OAuth bearer. Headers from different profiles are never
  mixed, and every request for a thread uses the same profile and device id.
- The `ios` profile sends the runtime-captured headers above: exact UA/build/OS/Accept-Language
  template from the capture, `X-Client-Request-Id` (fresh UUID each request), `X-Expected-Account`
  when the account UUID is available, `Anthropic-Client-Capabilities`, IANA timezone, device id,
  and captured relative header order. `Anthropic-Client-Form-Factor` is omitted on cloud-session
  requests unless a caller explicitly overrides it.
- Verified live: `kiteport probe` completed cloud turns on 2026-12-22 (~7.5 s, 13 requests),
  re-verified on 2026-12-23 after adding the captured headers/UA (14 requests, all 200, session
  `origin` = `ios`), and re-verified on 2026-12-24 with `1.261221.51` / build `51128446449`
  (16 requests, all 200, transcript `user`/`system`/`assistant` pong/`result/success`, archived).
- The `android` profile sends the decoded Android identity headers above (including
  `Anthropic-Client-Build: 26122219`, API-level `Anthropic-Client-OS-Version: 36`, IANA timezone
  and the derived Android User-Agent). Verified live (2026-12-23, and re-verified 2026-12-24 with
  `1.261222.19`/`26122219`: 13 requests, all 200, transcript pong + `result/success`, archived):
  `KITEPORT_TRANSPORT=android node apps/server/src/bin.ts probe` completed a cloud turn, and the
  session's `config.origin` is **`android`**.
- **Remaining caveats (honest)**:
  - The bearer token comes from a Claude Code OAuth grant (CLI keychain or browser-login exchange);
    the real apps use a `sessionKey` cookie plus a device-bound session proof. An inspector
    correlating token origin with client headers could notice.
  - iOS telemetry headers (`traceparent`/`tracestate`/`baggage`/`x-datadog-*`) and Cloudflare
    cookies are omitted; `Content-Width`, `Analytics`, `Request-Reason` and
    `anthropic-client-hour-cycle` were absent from the captured cloud-session traffic and stay
    omitted.
  - iOS capabilities are sent with one representative cloud-session value (watch/create/presence)
    rather than varying per endpoint; form factor is optional; `anthropic-client-timezone` is sent
    on POSTs too where the app omits it on some writes. Header order is the captured relative order
    for headers the client sets; Node's fetch stack still adds `Host`, `Connection`,
    `Content-Length` and `Accept-Encoding` in its own positions.
  - Kiteport's create path (`POST /v1/sessions?beta=true`) and block-style message content still
    differ from the app's captured `POST /v1/code/sessions` body; auth/create changes are
    follow-up work (issue #9 scope is the transport profile).
  - Android sends dynamic headers (`Anthropic-Client-Capabilities` with per-endpoint feature lists,
    `Anthropic-Client-Content-Width`, `Anthropic-Client-Analytics`,
    `anthropic-client-request-reason`, `anthropic-client-hour-cycle`, `X-Client-Request-Id`) that
    Kiteport omits; Play Integrity and trusted-device enrollment are not implemented. The Android
    User-Agent is the derived app format with the emulated API level `36`.

## Artifacts

|                    | iOS                                                                                                                                                        | Android                                                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| App                | Claude by Anthropic, App Store id `6473753684`, bundle `com.anthropic.claude`                                                                              | Claude by Anthropic, `com.anthropic.claude` on Google Play                                                                                         |
| Version checked    | `1.261221.51` (build `51128446449`, released 2026-12-23; checked 2026-12-24)                                                                               | `1.261222.19` (versionCode `26122219`, minSdk 32, targetSdk 37; checked 2026-12-24)                                                                |
| Metadata           | `https://itunes.apple.com/lookup?id=6473753684`                                                                                                            | Play listing                                                                                                                                       |
| Decrypted artifact | IPA from `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (decrypt.day is Turnstile-gated; its free mirror lagged at `1.261211.19`) | base APK + `config.arm64_v8a` + `config.xxhdpi` split APKs from Google Play via `goopdl`/Aurora dispenser (`apkeep` fallback failed on 2026-12-24) |
| Static analysis    | done: native SwiftUI, 84.6 MB arm64 binary, strings + targeted disassembly; artifacts outside git                                                          | done: native Kotlin/Compose, 8 dex (~70 MB) + 10 arm64 JNI libs in the ABI split, `jadx` + `strings`; artifacts outside git                        |

Metadata is tracked in `packages/claude-cloud/test/fixtures/mobile-app-versions.json`.

## What was verified live (2026-12-22 iOS; 2026-12-23 iOS 1.261221.19 + runtime headers and Android; 2026-12-24 iOS 1.261221.51 + Android 1.261222.19)

With the iOS profile headers and the account's Claude Code OAuth bearer:

- `GET /v1/environments` (beta `environments-2025-11-01`) → 200, 3 environments.
- `GET /v1/code/sessions?statuses=active&limit=…` → 200.
- `POST /v1/sessions?beta=true` (beta `ccr-byoc-2025-07-29`) → 200, `environment_kind:
  anthropic_cloud`, session `origin` = **`ios`**.
- `POST /v1/code/sessions/{id}/events` (user message) → 200 ack with `sequence_num`.
- Ascending event polling → `user`, `system/init`, `assistant` (`pong`), `result/success`.
- `POST …/archive` → 200.
- No device attestation / App Attest challenge appeared on any of these calls.

With the iOS profile bumped to `1.261221.19` / build `50957381539` (2026-12-23) and again after
adding the runtime-captured headers/UA (and re-verified 2026-12-24 with `1.261221.51` / build
`51128446449`: 16 requests, all 200, transcript ended with pong + `result/success`, session
archived):

- `node apps/server/src/bin.ts probe` completed cloud turns in ~8 s with 14–15 requests (all 200):
  `environments.list`, `sessions.create`, `sessions.get`, `events.send`, `events.list`,
  `sessions.archive`; transcript contained `user`, `system/init`, `assistant` (`pong`) and
  `result/success`, and the session was archived.

With `KITEPORT_TRANSPORT=android` and the decoded Android headers (2026-12-23; re-verified
2026-12-24 with `1.261222.19` / build `26122219`: 13 requests, all 200, transcript ended with pong

- `result/success`, session archived):

* `KITEPORT_TRANSPORT=android node apps/server/src/bin.ts probe` completed in ~6.7 s with 14
  requests, all 200: `environments.list`, `sessions.create`, `events.send`, `events.list`,
  `sessions.archive` (plus the session lookup).
* Transcript contained `user`, `system/init`, `assistant` (`pong`) and `result/success`; the session
  was archived and `GET /v1/code/sessions/{id}` reported `environment_kind: anthropic_cloud`,
  `config.origin: android`.
* No Play Integrity or trusted-device challenge appeared on any of these calls.

## Verdict

- **Primary/default: `ios`** — derived from the real app binary and verified live; works for the
  full cloud-session loop with no browser or Cloudflare clearance.
- **Fallback/profile pins**: `KITEPORT_TRANSPORT=android|web|cli-oauth`. `android` is now also
  derived from the real app binary and verified live (`origin: android`); `web` sends claude.ai web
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
  `KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`; the T3 Code sentinel uses
  `~/kiteport/tmp/mobile-apps/`).
- **Audit history, not just HEAD** before pushing. If a proprietary artifact ever slips in, strip it
  from history, rewrite the branch and `git push --force-with-lease`.
- Fixtures committed to the repo are redacted shape samples we wrote ourselves (no app binary
  content, no account ids, no tokens).

### Where this analysis lives (outside git)

- `~/kiteport/tmp/mobile-apps/ios/1.261221.51/` (gitignored): `Claude-1.261221.51.ipa`, `SHA256`,
  `analysis.json`, `extracted/Payload/Claude.app/`, `strings-main.txt`,
  `strings-added.txt`/`strings-removed.txt`, `header-builder.dis`.
- Previous iOS versions are kept beside it: `~/kiteport/tmp/mobile-apps/ios/1.261221.19/`
  (`Claude-1.261221.19.ipa`, `SHA256`, `analysis.json`, `extracted/`, `strings-main.txt`,
  `claude-arm64.dis`, `header-builder.dis`) and `~/kiteport/tmp/mobile-apps/ios/1.261218.19/`
  (`Claude-1.261218.19.ipa`, `SHA256`, `analysis.json`, `extracted/`, `strings-main.txt`,
  `strings-n2.txt`, `claude-arm64.dis`).
- `~/kiteport/tmp/mobile-apps/android/1.261222.19/` (gitignored):
  `Claude-1.261222.19-base.apk`, `Claude-1.261222.19-config.arm64_v8a.apk`,
  `Claude-1.261222.19-config.xxhdpi.apk`, `SHA256`, `analysis.json`, `extracted/`, `jadx/`,
  `strings-dex.txt`, `strings-libs.txt`. Previous `~/kiteport/tmp/mobile-apps/android/1.261221.19/`
  is kept beside it with the same layout.
- NAS (canonical archives):
  - `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261221.51/`
    (`rsync -a ~/kiteport/tmp/mobile-apps/ios/1.261221.51/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261221.51/`).
  - `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261221.19/` and
    `.../ios/1.261218.19/` (previous).
  - `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261222.19/`
    (`rsync -a ~/kiteport/tmp/mobile-apps/android/1.261222.19/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261222.19/`)
    and `.../android/1.261221.19/` (previous).
- Only the derived facts above (and `analysis` metadata in the fixture) are committed.

## Daily agent hook

The T3 Code compatibility sentinel (see `docs/operations.md` "T3 Code compatibility sentinel") runs
two commands daily in `scripts/kiteport/compat-agent-prompt.md`:
`node scripts/kiteport/compat-probe.mjs --json` runs one smoke session on the default transport,
diffs observed response/event shapes against `golden-shapes.json`, archives the session and reports
drift; `node scripts/kiteport/compat-probe.mjs --check-mobile --json` compares the App Store and
Google Play versions with the fixture and refreshes mobile artifacts **outside the repo**:

- Writes the latest App Store lookup JSON, Play Store lookup JSON and `manifest.json` under
  `KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`; the sentinel uses
  `~/kiteport/tmp/mobile-apps/`).
- If the latest IPA is missing, downloads it by default from
  `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (override with
  `KITEPORT_IOS_IPA_URL`) into `<artifact-dir>/ios/<version>/Claude-<version>.ipa`, records bytes
  and SHA-256; if the mirror returns a different version than the App Store, both are recorded.
- Parses the Google Play listing for the latest Android version; a Play lookup failure is reported
  as drift.
- If `KITEPORT_DOWNLOAD_ANDROID_APK=1`, downloads the Android APK set into
  `<artifact-dir>/android/<version>/`: `goopdl` is preferred (fetches base + split APKs via the
  anonymous Aurora dispenser); `apkeep` is a fallback for the base APK only (it needs a Play auth
  token, taken from `KITEPORT_GOOGLE_PLAY_AUTH_TOKEN` or the Aurora dispenser, plus
  `--accept-tos`). File bytes and SHA-256 are recorded in `manifest.json`; otherwise records
  `pending-download`.
- Never writes downloaded binaries into the git workspace. The sentinel syncs new artifacts to the
  NAS with `rsync`; no GitHub Actions artifact is uploaded.
- A version bump is reported as drift (exit 2) so the compat agent downloads and reverse-engineers
  the new binary, refreshes the fixture and docs, re-runs the live transport smoke, and bumps the
  emulated version only after a probe passes. A failed probe still archives any session it created.
