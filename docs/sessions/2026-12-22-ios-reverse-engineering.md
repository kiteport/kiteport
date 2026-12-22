# iOS app reverse engineering — 2026-12-22

Goal: actually download the iOS IPA and statically analyze it, to replace guessed iOS emulation
details with facts from the real app. Clean-room rule applies: artifacts outside git, derived facts
in docs/code.

## Artifact

- **Claude by Anthropic** iOS `1.261218.19` (build `50433805564`, min iOS 18.0, arm64), decrypted
  IPA, **68,518,418 bytes**, SHA-256 `2c6406a17fc776d6cc61a47305d4aa864a02b7646512920d5fd4d1155a294131`.
- Source: `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us` (direct GET,
  filename `Claude by Anthropic_1.261218.19_ios_decrypted.ipa`). `decrypt.day` was Turnstile-gated
  (error 600010 for automated browsers) and its free mirror lagged at `1.261211.19`.
- Stored at `~/kiteport/tmp/mobile-apps/ios/1.261218.19/` and mirrored to
  `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261218.19/` (IPA, `SHA256`,
  `analysis.json`, `extracted/Payload/Claude.app/`, `strings-main.txt`, `strings-n2.txt`,
  `claude-arm64.dis`).

## Method

`unzip`, `plutil -p Info.plist`, `codesign -d --entitlements`, `strings` (n=6 and n=2), `otool -l`,
`xcrun llvm-objdump --macho --disassemble` on the arm64 main binary (83,408,784 bytes, ~201k
strings), plus targeted disassembly of the functions that build the Anthropic client headers
(decoding Swift small-string immediates and CFBundle lookups). No runtime instrumentation of the
app was performed; every derived header was then exercised against the live API with `kiteport probe`.

## Key derived facts (full detail in `docs/mobile-transport.md`)

- **Native SwiftUI app** (many `ClaudePackage_*` bundles; no React Native/JS bundle).
- **Client headers** (names from `ClaudeNetworkingCommon`; values partially decoded):
  - `Anthropic-Client-Platform`: `ios`
  - `Anthropic-Client-App`: `com.anthropic.claude` (from `Bundle.main` identifier)
  - `Anthropic-Client-Version`: `CFBundleShortVersionString` (`1.261218.19`)
  - `Anthropic-Client-Build`: `CFBundleVersion` (`50433805564`)
  - `Anthropic-Client-OS-Version`: current iOS version
  - `Anthropic-Client-Form-Factor`: `phone` | `tablet` | `computer` (decoded literals)
  - `Anthropic-Device-ID`: persistent device UUID
  - `anthropic-client-timezone`: `TimeZone.current.identifier` (decoded call sequence)
  - Names only (values not decoded, omitted from requests): `Anthropic-Client-Capabilities`,
    `Anthropic-Client-Content-Width`, `Anthropic-Client-Analytics`,
    `Anthropic-Client-Request-Reason`, `anthropic-client-hour-cycle`, `X-Client-Request-Id`,
    `X-Ccr-Reads-Ahead-Of-Record`, `X-Trusted-Device-*`.
- **Auth**: claude.ai login with `sessionKey` stored in keychain
  (`com.anthropic.claude.SessionKeychain`) + device-bound session proof; OAuth paths
  `/cai/oauth/authorize`, `oauth/authorize|code|device`, `X-Authorization`/`Bearer`; API hosts
  `api.anthropic.com` and `claude.ai/api`.
- **Cloud-session surface**: `v1/code/sessions`, `v1/code/sessions/watch`,
  `v1/code/sessions/{id}/events`, `/events/stream` (`from_sequence_num`, `at_sequence_num`,
  `Accept: application/json, text/event-stream`), `v1/code/sessions:resolve`,
  `v1/code/session-preselect`, environment-provider endpoints
  (`v1/environment_providers/private/organizations/{org}/environments` + query keys, `/cloud/create`,
  `/cloud/ensure_default`), and session subpaths (`/archive`, `/unarchive`, `/client/presence`,
  `/title`, `/share`, `/files*`, `/preview*`, `/pull_requests`, `/projects*`, `/tool_approval`,
  `/permission_mode_policy`, `/composer_notices`, `/model_selector_state/chat`, `/stop_response`,
  `/notice`, `/private_notices`, `/picture`, …).
- **Controls**: `control_request` / `control_response` / `control_cancel_request` /
  `control_request_progress`, `can_use_tool`, `AskUserQuestion`, `interrupt`, `set_model`,
  `set_permission_mode`, `apply_flag_settings`.
- **Attestation / trusted devices**: App Attest entitlement in production;
  `api/auth/app_attest/challenge|register`, `api/auth/trusted_devices`, `/rotate_reattest`,
  `X-Trusted-Device-Id|Timestamp|Signature|Token`. Live probes with no attestation still work
  (optional unless the org requires trusted devices).
- **Deep links / handoff**: associated domains `applinks:claude.ai`, `applinks:applinks.claude.ai`,
  `webcredentials:claude.ai`; URL scheme `claude`; activity types
  `com.anthropic.claude.code.session` / `.project`; `/code/session_<id>`, `/code/new`.

## Changes landed from this

- `packages/claude-cloud/src/transport.ts` iOS profile now sends client build, OS version, form
  factor, timezone, alongside platform/app/version/device id (constant `IOS_CLIENT_BUILD =
  50433805564`, `IOS_EMULATED_OS_VERSION = 26.2`). Unit tests updated; live `kiteport probe` passed
  with the expanded header set (13 requests, ~7.5 s, session archived).
- `scripts/kiteport/compat-probe.mjs --check-mobile` now downloads the iOS IPA by default from
  decrypt.stream into `KITEPORT_MOBILE_ARTIFACT_DIR` (never the repo), verifies the filename version,
  and records bytes + SHA-256 in its manifest; verified with both a present and a fresh download.
- Fixture `mobile-app-versions.json`, `docs/mobile-transport.md`, `docs/claude-cloud-protocol.md`,
  `docs/DATA.md`, `docs/plan.md`, `docs/clean-room-audit.md` updated with derived facts only.

## Not done yet / next

- Android APK download + static analysis (Play split APKs; probe already supports `apkeep`).
- Capture real runtime traffic from the app (e.g. simulator + proxy) to confirm the omitted header
  value formats and request details; and a browser-login → API token exchange so `sessionKey`-only
  users work without the CLI login.
- App Attest / trusted-device support if an org requires it.
