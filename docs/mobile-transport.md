# Mobile transport profiles

Kiteport can emulate an official **Claude mobile app** (`KITEPORT_TRANSPORT=ios` or `android`). The
default is `cli-oauth`: Kiteport's bearer is a Claude Code OAuth grant, and with a mobile platform
header the server leaves messages unstamped, so Claude takes them for another session's (see "Who
Claude thinks sent a message" in `docs/claude-cloud-protocol.md`). The mobile profiles stay
available for pinning and compatibility checks until Kiteport authenticates the way the apps do.

## Reverse-engineering status (2027-01-02; iOS runtime capture 2026-12-23)

| Client                            | Binary RE done?                                                                                                                                                                                                   | Live API verified?                                                                                                                                                                                                 | What exists today                                                                                                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **iOS** (`ios`)                   | **Yes** — decrypted IPA `1.261225.19` (build `51886256829`) unpacked/analyzed (`strings`, `plutil`, `codesign`, `otool`, `llvm-objdump`) plus a live Proxyman capture of `1.261218.19` on iOS 27.2.1 (2026-12-23) | **Yes** — full cloud-session loop with the runtime-captured iOS headers + CLI OAuth bearer; session `origin` = `ios` (re-verified 2026-12-31 with `1.261225.19`)                                                   | `ios` profile sends the runtime-captured identity headers (platform, app, version, build, OS version, device id, IANA timezone, capabilities, per-request request id, expected account) |
| **Android**                       | **Yes** — Google Play APK set `1.261231.19` (base + `config.arm64_v8a` + `config.xxhdpi` splits, 2027-01-02) unpacked and statically analyzed (`jadx`, `strings`)                                                 | **Yes** — full cloud-session loop with the derived Android headers + CLI OAuth bearer; session `origin` = `android` (re-verified 2027-01-02 with `1.261231.19`)                                                    | `android` profile sends the decoded app identity headers (platform, app, version, build=versionCode, OS version=API level, device id, IANA timezone)                                    |
| **Web** (claude.ai/code)          | **No** — no HAR capture of the frontend                                                                                                                                                                           | Partly: `api.anthropic.com` accepts the `web_claude_ai` platform header but leaves messages unstamped, and answers 401 when browser headers come with it; website endpoints are Cloudflare-protected (403 to curl) | No transport profile (removed 2026-12-25, see ADR 0002); the persistent browser profile's claude.ai login is exchanged for a Claude Code OAuth grant by `kiteport login`                |
| **Claude Code CLI** (`cli-oauth`) | Not needed — OAuth login read from the keychain / credentials file                                                                                                                                                | **Yes** — original black-box probe path                                                                                                                                                                            | `cli-oauth` profile + the OAuth bearer used by every transport profile today                                                                                                            |

## iOS app analysis (Claude `1.261225.19`, build `51886256829`)

**Artifact.** Decrypted IPA, 70,752,146 bytes, SHA-256
`c53e3ab4b8c5c48391b234e2c25c5032c61f3f36d93f0e4d7066e29b93f9b419`, downloaded on 2026-12-31 from
`https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (saved as
`Claude-1.261225.19.ipa`; same version as the App Store listing, App Store
`currentVersionReleaseDate` 2026-12-29). Minimum iOS 18.0, arm64. The main executable is
89,492,000 bytes (SHA-256 `a065a6d0960232cd845d35f64f1c2cbfda384a0c4ea8646a8b69190c028b941c`,
335,611 `strings -a` entries) and is a **native Swift/SwiftUI app** (many `ClaudePackage_*` bundles;
no React Native/JS bundle). Analysis artifacts live outside git (see below).

**Changes from `1.261223.19`** (re-analyzed 2026-12-31): `CFBundleShortVersionString` changed to
`1.261225.19` and `CFBundleVersion` to `51886256829`; `Info.plist` differs in only those two keys
(`MinimumOSVersion` stays `18.0`, SDK/Xcode stay `27.3`/`27C47`) and entitlements are unchanged
(same associated domains including `preview.claude.ai` and `click.email.claude.com`, App Attest
environment and keychain groups). The binary grew by 4,816,688 bytes to 89,492,000 bytes (160 Swift
source-path strings added, 20 removed; biggest additions are `ClaudeStoresRust`,
`ClaudeDeviceScreenFeature`, `ClaudePageHost`, `ClaudeCode`). The client header builder
(`Anthropic-Client-App/Version/Build`, 141 instructions) and the
`CFBundleShortVersionString`/`CFBundleVersion` helper disassemble instruction-for-instruction the
same structure as in `1.261223.19`; no change was found in the identity header names and their
value derivations (same `CFBundleShortVersionString` / `CFBundleVersion` lookups,
`TimeZone.current.identifier`, form-factor literals, platform/app bundle values), auth/attestation
markers or control vocabulary. All 70 previously documented `v1/...` endpoint paths remain; the
release adds a large app-side surface (channels with members/messages/files/pull requests/usage/
private notices/remote-control decisions, memory notes, GitHub helpers, notifications, privacy
consents, device screens/pairing, repository trust, browser-allowed-sites/chrome-use, trigger
`api-token`/`run`, session `ping`), mostly outside Kiteport's current cloud-session loop. The
2026-12-23 runtime capture remains the value source for UA/Accept-Language/Capabilities; no newer
iOS runtime capture exists, so Kiteport keeps emulating `27.2.1` while using the new app
version/build.

### Client identity headers

The binary builds an Anthropic client-header set (`ClaudeNetworkingCommon`), including:

| Header                          | Value the app sends                                                                                                                                               | How it was derived                                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `Anthropic-Client-Platform`     | `ios`                                                                                                                                                             | binary + runtime capture                                                                                                         |
| `Anthropic-Client-App`          | `com.anthropic.claude`                                                                                                                                            | binary (`Bundle.main` identifier) + runtime capture                                                                              |
| `Anthropic-Client-Version`      | `CFBundleShortVersionString` → `1.261225.19`                                                                                                                      | binary + runtime capture (`1.261218.19` in capture)                                                                              |
| `Anthropic-Client-Build`        | `CFBundleVersion` → `51886256829`                                                                                                                                 | binary + runtime capture (`50433805564` in capture)                                                                              |
| `Anthropic-Client-OS-Version`   | current iOS version → capture `27.2.1`                                                                                                                            | header builder; Kiteport emulates `27.2.1`                                                                                       |
| `Anthropic-Client-Form-Factor`  | `phone`, `tablet`, or `computer`                                                                                                                                  | decoded in binary; only `/api/.../experiences` sent `phone`; absent on all captured `/v1/code/*` and `/v1/environment*` requests |
| `Anthropic-Device-ID`           | persistent random device UUID                                                                                                                                     | binary + runtime capture                                                                                                         |
| `anthropic-client-timezone`     | `TimeZone.current.identifier` (IANA, e.g. `Europe/Warsaw`)                                                                                                        | binary + runtime capture (present on reads, absent on POST/PUT)                                                                  |
| `User-Agent`                    | `Claude/<build> CFNetwork/3896.200.61 Darwin/27.2.0`                                                                                                              | runtime capture: uses **build** (`50433805564` for 1.261218.19; Kiteport substitutes `51886256829`), not version                 |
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
- Added in `1.261225.19` (outside Kiteport's current loop): channels
  (`v1/code/channels`, `/{channel_id}` config, members/membership, messages, files, pull requests,
  usage, private notices, mention suggestions, thread import, remote-control session decisions),
  `v1/code/device-screens`, `v1/code/chrome-use`, `v1/code/browser-allowed-sites`, memory
  (`v1/code/memory/channel/{channel_id}/changes/{message_id}`, `v1/code/hosted-memory/*`),
  `v1/code/notifications` (summary/mark_seen), `v1/code/project-conversions`,
  `v1/code/project-templates`, `v1/code/repository-trust`, GitHub helpers
  (`v1/code/github/*`), `v1/code/agent-proxy/environment-credentials`,
  `v1/code/triggers/{triggerId}/api-token|run`, `v1/code/sessions/{id}/ping`,
  `v1/privacy-consents` (and `/check`).

### Attestation / trusted devices

The app has **App Attest** (`com.apple.developer.devicecheck.appattest-environment = production`;
`api/auth/app_attest/challenge`, `api/auth/app_attest/register`; `ClaudeDeviceCheck/AppAttest*`) and
a **trusted devices** flow (`api/auth/trusted_devices`, `/rotate_reattest`,
`X-Trusted-Device-*`, `requiresTrustedDevices` / `claudeCodeTrustedDevicesRequired`,
`device_attestation` + `sent_by_account_id` fields). Live probes without any attestation completed
normal cloud sessions (event envelopes carried `device_attestation_status: UNSPECIFIED`), so it is
optional unless the organization requires trusted devices. If an account/org enforces it, the pure
HTTP client would need the app's App Attest flow or should fall back to `cli-oauth`
(where CLI OAuth works today).

## Android app analysis (Claude `1.261231.19`, versionCode `26123119`)

**Artifact.** Latest Google Play listing checked on 2027-01-02. Play serves the app as a base APK
plus two config splits (`base__abi`, `base__density`); the probe downloaded all three via `goopdl`
(anonymous Aurora dispenser) on 2027-01-02: base `com.anthropic.claude-26123119.apk` **74,502,493
bytes**, SHA-256 `589d3e449f478164d5c0470e08d97df4e6260974fdc4d0c3962e5cc83fabed1b`;
`config.arm64_v8a` 10,167,216 bytes, SHA-256
`61b9a8671bb4570fc13eb1ea5f95e23a1d443ac9f11bb4abceeff411a2ca7acc`; `config.xxhdpi` 24,979
bytes, SHA-256 `2675a0f4c745d6354f3c42bcb8a6ebd70065fd45ca63cbe26971ef1c2ffcc5db`. Manifest:
`com.anthropic.claude`, versionName `1.261231.19`, versionCode `26123119`, minSdk 32 (Android 12),
targetSdk 37, compileSdk 37. The manifest differs from `1.261230.19` only in versionName/versionCode
and obfuscated resource ids; deep-link hosts/schemes, launcher activities, required split types,
permissions/features and SDK levels are unchanged. Analysis artifacts live outside git (see below).

**App kind.** Native Android app written in Kotlin/Java with Jetpack Compose: 7 dex files
(70,735,608 bytes; 69,854 decompiled source files; up from 70,586,436 bytes / 69,732 sources), no
React Native/Flutter/Hermes bundle. The only JS assets are small helpers (in-app browser scripts in
`assets/localbrowser/`, the DOCX/PDF renderer in `assets/word/`, and the widget prelude); the asset
file set is unchanged from `1.261230.19` (103 files) with 4 changed contents (`datadog.buildId`,
`dexopt/baseline.prof/.profm`, `sentry-debug-meta.properties`). With the `config.arm64_v8a` split
downloaded this run, the 10 arm64-v8a native libraries total 10,041,800 bytes
(`librust_services.so` is 5,822,424 bytes, +15,936 vs `1.261230.19`; the other 9 match their
`1.261230.19` sizes and hashes).

### Client identity headers

The app builds its client identity in a dedicated class (entry point `i47.v` in the decompiled
tree of `1.261231.19` and `1.261230.19`, `i55.t` in `1.261229.19`, `i54.t` in `1.261228.19`,
`i54.v` in `1.261225.19`, `i54.t` in `1.261224.19`, `i53.w` in `1.261223.19`, `i51.w` in
`1.261222.19`, `i54.x` in `1.261221.19`; the User-Agent helper is `f94.j.C8` in `1.261231.19`,
previously `g03.bl.C3`, `f97.w.M`, `f96.w.M`, `f95.v.X`, `f95.v.Z`, `f95.t.X` and `g07.l.V`), and
attaches it plus User-Agent and Accept-Language to every app HTTP request. The constructor call
(`i47.bs` case 16 in `1.261231.19`, `i47.cb` case 3 in `1.261230.19`, `i55.bt` case 19 in
`1.261229.19`, `i54.bt` in `1.261228.19` and `1.261225.19`, previously `i54.br` and `i53.bt`) still
passes the package id, `String.valueOf(Build.VERSION.SDK_INT)`, the stored device id and the
PC/ARC flag; the map structure is otherwise identical:

| Header                        | Value the app sends                                               | How it was derived                                                                          |
| ----------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Anthropic-Client-Platform`   | `android`                                                         | literal in the identity header map; accepted live and yields `origin: android`              |
| `Anthropic-Client-App`        | `com.anthropic.claude`                                            | application package name / app id passed into the identity builder                          |
| `Anthropic-Client-Version`    | `1.261231.19`                                                     | hardcoded build string matching `versionName`                                               |
| `Anthropic-Client-Build`      | `26123119`                                                        | `String.valueOf(versionCode)` (unlike iOS's CFBundleVersion)                                |
| `Anthropic-Client-OS-Version` | `Build.VERSION.SDK_INT` (API level integer, not the release name) | `String.valueOf(Build.VERSION.SDK_INT)`; Kiteport emulates `36` (Android 16)                |
| `Anthropic-Device-ID`         | random UUID v4 string                                             | `SecureRandom` 16 bytes formatted as UUID, persisted in `SharedPreferences` key `device_id` |
| `anthropic-client-timezone`   | `ZoneId.systemDefault().getId()` (IANA, e.g. `Europe/Warsaw`)     | helper applying this lowercase header to API requests                                       |

- **User-Agent**: `Claude com.anthropic.claude/1.261231.19 (Android <SDK_INT>) Claude/1.261231.19`
  (the app inserts `large-device ` before the final `Claude/...` when `android.hardware.type.pc` or
  `org.chromium.arc` is present; Kiteport adds it for the `computer` form factor).
- **Accept-Language**: up to 3 device locales joined with `", "` and `";q=0.9"`, `";q=0.8"`, ...
  (a single `en-US` device sends `en-US`, which Kiteport sends).
- **Absent on Android** (present in the iOS binary): `Anthropic-Client-Form-Factor` does not appear
  in the Android dex strings. `anthropic-client-hour-cycle` appears from `1.261222.19` onward
  (`h24` or `h12`, attached alongside `anthropic-client-timezone` when the device 24-hour Boolean
  is non-null; Kiteport omits it). In `1.261225.19` the timezone/hour-cycle helpers moved from
  `i09.bz`/`i1.c0` to `i09.bt`/`j99.bk`; in `1.261228.19` they are in `i22.g` (`B4`/`BV`) and the
  request interceptor in `j89.c`; in `1.261229.19` they are in `i26.f8` (`B2`/`BT`) and the request
  interceptor in `j88.s`; in `1.261230.19` they are in `i18.gg` (`C2`/`R`) and the request
  interceptor in `j71.d7` (cases 17/18); in `1.261231.19` they are in `i15.br` (`BT`/`Q`) and the
  request interceptor in `j65.m` (cases 21/22), with the same logic.
- **Dynamic headers** observed in the app but omitted from Kiteport's base profile:
  `Anthropic-Client-Capabilities` / `anthropic-client-capabilities` (per-endpoint feature list such
  as `device_binding_v1`, `session_end_code_v1`, `foreground_v1`, `slate_harbor_v1`,
  `offline_refusal_v1`, `reply_cards_v1`, `linked_artifacts_v1`; `1.261228.19` added capability
  strings `alarm_delete_v0`, `alarm_search_v0`, `computer_key_statement_v1`, `folder_change_v0`,
  `folder_list_v0`, `folder_read_v0`, `folder_request_v0`, unchanged in `1.261229.19` and
  `1.261230.19`; `1.261231.19` adds `logged_ask_requests_v1` and `picker_v2`, taking the
  capability `_vN` token set from 131 to 133), `Anthropic-Client-Content-Width`
  (layout width in dp),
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
  (messages, presence, files, pull requests), `v1/code/notifications`. Compared with
  `1.261230.19`, the `1.261231.19` jadx literal set (156 paths) keeps all of these and adds nine:
  `v1/code/channels/{channel_id}/files:download`,
  `v1/code/channels/{channel_id}/messages/{message_id}/actions/{action_id}/press`,
  `v1/code/channels/{channel_id}/setup-proposals/{message_id}/items:apply`, `v1/code/chrome-use`,
  `v1/code/github/mark-pull-request-ready-for-review`,
  `v1/code/github/set-pull-request-auto-merge`, `v1/code/sessions/{sessionId}/app_messages`,
  `v1/code/shared-sessions/{shareId}` and `v1/code/shared-sessions:resolve`.
- Controls: the same `control_request` / `control_response` / `control_cancel_request`
  vocabulary, `AskUserQuestion`, `set_permission_mode`, `permission_mode_policy`.

### Attestation / trusted devices

The app uses **Play Integrity** tokens (`client_attestation.play_integrity_token` /
`play_integrity_standard_token`) on login/sign-in requests, and a **trusted devices** flow:
`X-Trusted-Device-Token`, `X-Trusted-Device-Id`, `X-Trusted-Device-Timestamp`,
`X-Trusted-Device-Signature`, `X-Trusted-Device-Signature-Format: 2`, the
`__Host-ant_trusted_device` cookie, `auth/trusted_devices`,
`auth/trusted_devices/{device_id}/rotate_reattest`, and WebAuthn step-up. Hardware key attestation
uses Android `KeyGenParameterSpec` device-properties attestation. `1.261225.19` added a default-off
`android_trusted_device_enroll_chain` feature flag and reattest-key error strings
(`reattest_key_not_attested`, `reattest_chain_unreadable`, `attestation_mint_error`); those strings
are gone in `1.261228.19`, which instead carries `TRUSTED_DEVICES_REQUIRED` /
`claude_code_trusted_devices_required` and `opening_device_key_sha256` with no new auth marker or
endpoint; those markers are unchanged in `1.261229.19` and `1.261230.19`. `1.261231.19` keeps the
trusted-device, Play Integrity and `sessionKey` marker sets unchanged and adds auth marker paths
`auth/session_reattest/device_key/challenge`, `auth/mfa/challenge/send`,
`auth/mfa/challenge/verify_key`, `auth/mfa/sms/enroll/send`,
`auth/account_phone/new_number/send`, `auth/account_phone/new_number/verify`,
`auth/verify_google`, `auth/verify_google_mobile`, `auth/verify_magic_link`, `auth/watch_session`
and `auth/watch_session/challenge` (plus an `invalid_client_attestation` error string and a
purchase-fallback Play Integrity message). As with iOS, live cloud probes succeeded without any of
this, so it appears optional unless the account/organization requires trusted devices.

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
  `origin` = `ios`), on 2026-12-25 with `1.261223.19` / build `51494958882`
  (14 requests, all 200, transcript `user`/`system`/`assistant` pong/`result/success`, archived,
  `config.origin: ios`) and on 2026-12-31 with `1.261225.19` / build `51886256829` (11 requests,
  all 200, transcript pong/`result/success`, archived, `config.origin: ios`).
- The `android` profile sends the decoded Android identity headers above (including
  `Anthropic-Client-Build: 26123119`, API-level `Anthropic-Client-OS-Version: 36`, IANA timezone
  and the derived Android User-Agent). Verified live: 2026-12-23 and re-verified with each
  refreshed identity, latest on 2027-01-02 with `1.261231.19`/`26123119` (12 requests, all 200,
  transcript pong + `result/success`, session archived, `config.origin: android`; run log below):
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

|                    | iOS                                                                                                                                                        | Android                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| App                | Claude by Anthropic, App Store id `6473753684`, bundle `com.anthropic.claude`                                                                              | Claude by Anthropic, `com.anthropic.claude` on Google Play                                                                             |
| Version checked    | `1.261225.19` (build `51886256829`, released 2026-12-29; checked 2026-12-31)                                                                               | `1.261231.19` (versionCode `26123119`, minSdk 32, targetSdk 37; checked 2027-01-02)                                                    |
| Metadata           | `https://itunes.apple.com/lookup?id=6473753684`                                                                                                            | Play listing                                                                                                                           |
| Decrypted artifact | IPA from `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (decrypt.day is Turnstile-gated; its free mirror lagged at `1.261211.19`) | base APK + `config.arm64_v8a` + `config.xxhdpi` splits via `goopdl` (anonymous Aurora dispenser) on 2027-01-02                         |
| Static analysis    | done: native SwiftUI, 89.5 MB arm64 binary, strings + targeted disassembly; artifacts outside git                                                          | done on the full APK set: native Kotlin/Compose, 7 dex (~70.7 MB), 10 arm64-v8a native libs (10.0 MB), `jadx` + `strings`; outside git |

Metadata is tracked in `packages/claude-cloud/test/fixtures/mobile-app-versions.json`.

## What was verified live (2026-12-22 iOS; 2026-12-23 iOS 1.261221.19 + runtime headers and Android; 2026-12-24 iOS 1.261221.51 + Android 1.261222.19; 2026-12-25 iOS/Android 1.261223.19; 2026-12-26 Android 1.261224.19; 2026-12-27 Android 1.261225.19; 2026-12-30 Android 1.261228.19; 2026-12-31 iOS 1.261225.19 + Android 1.261229.19; 2027-01-01 Android 1.261230.19; 2027-01-02 Android 1.261231.19)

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
adding the runtime-captured headers/UA (re-verified 2026-12-25 with `1.261223.19` / build
`51494958882`: 14 requests, all 200, transcript ended with pong + `result/success`, session
archived, `config.origin: ios`; re-verified 2026-12-31 with `1.261225.19` / build `51886256829`:
11 requests, all 200, `environments.list=1`, `sessions.create=1`, `events.send=1`,
`events.list=7`, `sessions.archive=1`, transcript ended with pong + `result/success`, session
archived, `config.origin: ios`):

- `node apps/server/src/bin.ts probe` completed cloud turns in ~6–8 s with 11–15 requests (all
  200): `environments.list`, `sessions.create`, `sessions.get`, `events.send`, `events.list`,
  `sessions.archive`; transcript contained `user`, `system/init`, `assistant` (`pong`) and
  `result/success`, and the session was archived.

With `KITEPORT_TRANSPORT=android` and the decoded Android headers (2026-12-23; re-verified
2026-12-25 with `1.261223.19` / build `26122319`: 14 requests, all 200, transcript ended with pong
`result/success`, session archived; re-verified 2026-12-26 with `1.261224.19` / build `26122419`:
11 requests, transcript ended with pong `result/success`, session archived; re-verified 2026-12-27
with `1.261225.19` / build `26122519`: 13 requests, transcript ended with pong `result/success`,
session archived; re-verified 2026-12-30 with `1.261228.19` / build `26122819`: 12 requests,
transcript ended with pong `result/success`, session archived; re-verified 2026-12-31 with
`1.261229.19` / build `26122919`: 12 requests, all 200, `environments.list=1`,
`sessions.create=1`, `events.send=1`, `events.list=8`, `sessions.archive=1`, transcript ended with
pong `result/success`, session archived, `config.origin: android`; re-verified 2027-01-01 with
`1.261230.19` / build `26123019`: 12 requests, all 200, `environments.list=1`,
`sessions.create=1`, `events.send=1`, `events.list=8`, `sessions.archive=1`, transcript ended with
pong `result/success`, session archived, `config.origin: android`; re-verified 2027-01-02 with
`1.261231.19` / build `26123119`: 12 requests, all 200, `environments.list=1`,
`sessions.create=1`, `events.send=1`, `events.list=8`, `sessions.archive=1`, transcript ended with
pong `result/success`, session archived in ~6.5 s, `config.origin: android`):

- `KITEPORT_TRANSPORT=android node apps/server/src/bin.ts probe` completed in ~6.4–7.9 s with 11–14
  requests, all 200: `environments.list`, `sessions.create`, `sessions.get`, `events.send`,
  `events.list`, `sessions.archive`; the 2026-12-26 run used 11 requests (`environments.list=1`,
  `sessions.create=1`, `events.send=1`, `events.list=7`, `sessions.archive=1`) in ~6.7 s; the
  2026-12-27 run used 13 requests (`environments.list=1`, `sessions.create=1`, `events.send=1`,
  `events.list=9`, `sessions.archive=1`) in ~7.8 s; the 2026-12-30 run used 12 requests
  (`environments.list=1`, `sessions.create=1`, `events.send=1`, `events.list=8`,
  `sessions.archive=1`) in ~7.9 s; the 2026-12-31 run used 12 requests (`environments.list=1`,
  `sessions.create=1`, `events.send=1`, `events.list=8`, `sessions.archive=1`) in ~6.4 s; the
  2027-01-01 run used 12 requests (`environments.list=1`, `sessions.create=1`, `events.send=1`,
  `events.list=8`, `sessions.archive=1`) in ~6.5 s; the 2027-01-02 run used 12 requests
  (`environments.list=1`, `sessions.create=1`, `events.send=1`, `events.list=8`,
  `sessions.archive=1`) in ~6.5 s.
- Transcript contained `user`, `system/init`, `assistant` (`pong`) and `result/success`; the session
  was archived and `GET /v1/code/sessions/{id}` reported `environment_kind: anthropic_cloud`,
  `config.origin: android`.
- No Play Integrity or trusted-device challenge appeared on any of these calls.

## Verdict

- **Default: `cli-oauth`**: the only profile whose messages reach Claude as the user's own
  (verified 2026-12-25).
- **Profile pins**: `KITEPORT_TRANSPORT=ios|android`. Both are derived from the real app binaries and
  complete the full cloud-session loop, but Claude treats their messages as another session's while
  Kiteport authenticates with a Claude Code bearer.
- **Attestation**: optional for normal sessions; use `cli-oauth` if an org enforces trusted devices.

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

- `~/kiteport/tmp/mobile-apps/ios/1.261225.19/` (gitignored): `Claude-1.261225.19.ipa`, `SHA256`,
  `analysis.json`, `extracted/Payload/Claude.app/`, `strings-main.txt`,
  `strings-added.txt`/`strings-removed.txt`, `header-builder.dis`, `version-helper.dis`,
  `info-plist.txt`, `entitlements.plist`.
- Previous iOS versions are kept beside it: `~/kiteport/tmp/mobile-apps/ios/1.261223.19/`
  (`Claude-1.261223.19.ipa`, `SHA256`, `analysis.json`, `extracted/`, `strings-main.txt`,
  `strings-added.txt`, `strings-removed.txt`, `header-builder.dis`, `version-helper.dis`),
  `~/kiteport/tmp/mobile-apps/ios/1.261221.51/` (`Claude-1.261221.51.ipa`, `SHA256`,
  `analysis.json`, `extracted/`, `strings-main.txt`, `strings-added.txt`, `strings-removed.txt`,
  `header-builder.dis`), `~/kiteport/tmp/mobile-apps/ios/1.261221.19/`
  (`Claude-1.261221.19.ipa`, `SHA256`, `analysis.json`, `extracted/`, `strings-main.txt`,
  `claude-arm64.dis`, `header-builder.dis`) and `~/kiteport/tmp/mobile-apps/ios/1.261218.19/`
  (`Claude-1.261218.19.ipa`, `SHA256`, `analysis.json`, `extracted/`, `strings-main.txt`,
  `strings-n2.txt`, `claude-arm64.dis`).
- `~/kiteport/tmp/mobile-apps/android/1.261231.19/` (gitignored):
  `com.anthropic.claude-26123119.apk` + `config.arm64_v8a` + `config.xxhdpi` splits (full APK set),
  `SHA256`, `analysis.json`, `AndroidManifest.xml`, `extracted/`, `jadx/`, `jadx-res/`,
  `strings-dex.txt`, `strings-libs.txt`, `strings-added.txt`, `strings-removed.txt`. Previous
  `~/kiteport/tmp/mobile-apps/android/1.261230.19/` (base + `config.arm64_v8a` + `config.xxhdpi`
  splits), `.../1.261229.19/` (base + `config.arm64_v8a` + `config.xxhdpi` splits),
  `.../1.261228.19/` (base APK only; no split APKs), `.../1.261225.19/` (base +
  `config.arm64_v8a` + `config.xxhdpi` splits), `.../1.261224.19/`, `.../1.261223.19/`,
  `.../1.261222.19/` and `.../1.261221.19/` are kept beside it with the same layout.
- NAS (canonical archives):
  - `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261225.19/`
    (`rsync -a ~/kiteport/tmp/mobile-apps/ios/1.261225.19/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261225.19/`).
  - `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261223.19/`,
    `.../ios/1.261221.51/`, `.../ios/1.261221.19/` and `.../ios/1.261218.19/` (previous).
  - `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261231.19/`
    (`rsync -a ~/kiteport/tmp/mobile-apps/android/1.261231.19/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261231.19/`)
    plus `.../android/1.261230.19/`, `.../android/1.261229.19/`, `.../android/1.261228.19/`,
    `.../android/1.261225.19/`, `.../android/1.261224.19/`, `.../android/1.261223.19/`,
    `.../android/1.261222.19/` and `.../android/1.261221.19/` (previous).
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
