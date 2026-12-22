# Mobile-first transport

Kiteport emulates an official **Claude mobile app** by default (`KITEPORT_TRANSPORT=auto` → `ios`).
The mobile apps are official Claude Code cloud-session clients: they reach `api.anthropic.com`
without claude.ai's Cloudflare wall and their client identity marks messages as human controllers
on Anthropic's side.

## Reverse-engineering status (honest, 2026-12-22)

| Client                            | Binary RE done?                                                         | Live API verified?                                                                                                                | What exists today                                                                                                                                                                                                                                 |
| --------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **iOS** (`ios`, default)          | **No** — no IPA was downloaded or decompiled in the first build session | **Yes** — full cloud-session loop with iOS header set + CLI OAuth bearer                                                          | Header profile (`anthropic-client-platform: ios`, `anthropic-client-app`, `anthropic-client-version: 1.261218.19`, `anthropic-device-id`, UA) derived from kickoff notes and verified against `api.anthropic.com`; session `origin` becomes `ios` |
| **Android**                       | **No** — no APK downloaded/decompiled                                   | **No**                                                                                                                            | Profile implemented from the same app conventions (`android` platform, same app id/version/device id, okhttp UA); `verifiedLive: false` in the fixture                                                                                            |
| **Web** (claude.ai/code)          | **No** — no HAR capture of the frontend                                 | Partly: `api.anthropic.com` endpoints with `web_claude_ai` headers work; website endpoints are Cloudflare-protected (403 to curl) | `web` transport profile (platform header + Chrome UA) as a fallback; browser persistent profile is used only for the login window today                                                                                                           |
| **Claude Code CLI** (`cli-oauth`) | Not needed — OAuth login read from the keychain / credentials file      | **Yes** — original black-box probe path                                                                                           | `cli-oauth` profile + the OAuth bearer used by every transport profile today                                                                                                                                                                      |

So: the protocol facts in `docs/claude-cloud-protocol.md` come from **live black-box probing** of
`api.anthropic.com` with both `web_claude_ai` and `ios` client headers plus the Claude Code CLI
OAuth login. Static analysis of the mobile binaries (IPA/APK) is still a follow-up; when done, its
artifacts stay outside git (see Clean-room hygiene).

## How closely are requests emulated?

- Each transport profile has **one consistent client identity**: `anthropic-client-platform`,
  `anthropic-client-app`, `anthropic-client-version`, a persistent random `anthropic-device-id`
  (0600 at `~/.kiteport/device-id`), a matching User-Agent and `Accept-Language`, plus
  `anthropic-version` and the account's OAuth bearer. Headers from different profiles are never
  mixed, and every request for a thread uses the same profile and device id.
- The iOS profile was verified end-to-end (list environments/sessions, create session, send, poll,
  archive) and the cloud session reported `origin: ios`, i.e. the server treated it as an iOS-client
  session. No App Attest / device-attestation challenge appeared on those routes.
- **Caveat — not bit-identical yet**: the bearer token comes from the Claude Code CLI OAuth login
  (mobile apps obtain their own OAuth tokens), and headers/body/order have not been diffed against a
  captured request from the real app (no HAR/real-app capture exists yet). Treat the emulation as
  "faithful at the known header level", not "indistinguishable". The follow-up static analysis
  should confirm the exact header set, `anthropic-beta` flags, user agent, and request bodies for
  create/send/stream/control so the profile can be tightened without guessing.

## Artifacts

|                              | iOS                                                                           | Android                                                     |
| ---------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------- |
| App                          | Claude by Anthropic, App Store id `6473753684`, bundle `com.anthropic.claude` | `com.anthropic.claude` on Google Play                       |
| Version checked (2026-12-22) | `1.261218.19` (released 2026-12-20)                                           | `1.261218.19` (Play listing; not yet downloaded)            |
| Metadata                     | `https://itunes.apple.com/lookup?id=6473753684`                               | Play listing                                                |
| Decrypted artifact           | `https://decrypt.day/app/id6473753684` (mirror lagged at 1.261211.19)         | anonymous-token Play downloaders (apkeep/Aurora, goopdl, …) |
| Static analysis              | not yet done                                                                  | not yet done                                                |

Metadata is tracked in `packages/claude-cloud/test/fixtures/mobile-app-versions.json`; the daily
compatibility workflow re-checks it. Downloaded app binaries, HARs and analysis dumps live outside
the repo (see below).

## What was verified live (2026-12-22)

Using the **iOS profile headers** with the account's Claude Code OAuth bearer:

```
anthropic-client-platform: ios
anthropic-client-app: com.anthropic.claude
anthropic-client-version: 1.261218.19
anthropic-device-id: <random UUID, persisted at ~/.kiteport/device-id>
user-agent: Claude/1.261218.19 CFNetwork/3826.500.141 Darwin/25.1.0
```

- `GET /v1/environments` (beta `environments-2025-11-01`) → 200, 3 environments.
- `GET /v1/code/sessions?statuses=active&limit=…` → 200.
- `POST /v1/sessions?beta=true` (beta `ccr-byoc-2025-07-29`) → 200, `environment_kind:
  anthropic_cloud`, session `origin` = **`ios`**.
- `POST /v1/code/sessions/{id}/events` (user message) → 200 ack with `sequence_num`.
- Ascending event polling → `user`, `system/init`, `assistant` (`pong`), `result/success`; turn
  settled in ~7 s.
- `POST …/archive` → 200.
- No device attestation / App Attest challenge appeared on any of these calls (events carry
  `device_attestation_status: UNSPECIFIED`). No extra device headers besides `anthropic-device-id`
  were needed.

Android profile headers are implemented with the same conventions (`anthropic-client-platform:
android`, same app id/version/device id, okhttp UA) but have not been verified live.

## Verdict

- **Primary/default: `ios`**. The profile works for the full cloud-session loop (list, create, send,
  stream, controls, archive) and needs no browser or Cloudflare clearance.
- **Fallback/profile pins**: `KITEPORT_TRANSPORT=android|web|cli-oauth` are selectable. `web` sends
  claude.ai web headers; `cli-oauth` is the original verified CLI-platform profile.
- **Attestation**: none observed on the routes used. If Anthropic starts requiring App
  Attest/Play Integrity, fall back to `web`/`cli-oauth` (no code architecture change).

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

## Daily agent hook

`.github/workflows/kiteport-compat.yml` (`claude-probe` job) runs
`node scripts/kiteport/compat-probe.mjs --check-mobile` daily (and the compatibility agent runs
`compat-probe.mjs` for the API): it compares the App Store version with the fixture, runs one smoke
session on the default transport, diffs observed response/event shapes against `golden-shapes.json`,
archives the session and reports drift.

`--check-mobile` also refreshes mobile artifacts **outside the repo**:

- Writes the latest App Store lookup JSON and `manifest.json` under
  `KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`).
- If `KITEPORT_IOS_IPA_URL` is set, downloads that IPA into
  `<artifact-dir>/ios/<version>/Claude-<version>.ipa`; if `KITEPORT_IOS_IPA_URL` is unset or the file
  already exists, it records the artifact status (`present` / `pending-download` with the
  decrypt.day source URL) in the manifest.
- If `apkeep` is installed and `KITEPORT_DOWNLOAD_ANDROID_APK=1`, downloads the Android split APKs
  into `<artifact-dir>/android/<version>/`; otherwise records `pending-download`.
- Never writes downloaded binaries into the git workspace. The workflow uploads the artifact
  directory as a GitHub Actions artifact; sync it to the NAS with `rsync` when it should be kept.

The compat agent prompt asks the agent to refresh fixtures, bump the emulated client version only
after the probe passes, and update this document.
