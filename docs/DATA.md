# Data

Small, redacted fixtures live in git:

| Path                                                             | What                                                                                                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/claude-cloud/test/fixtures/golden-shapes.json`         | Field lists the client relies on (environments, sessions, events, essential event types) and the emulated mobile app versions             |
| `packages/claude-cloud/test/fixtures/session-events-sample.json` | Sanitized live event log of one cloud session (prompt, init, Bash tool_use/tool_result, AskUserQuestion control_request/response, result) |
| `packages/claude-cloud/test/fixtures/mobile-app-versions.json`   | Tracked iOS/Android app versions and verification status                                                                                  |

## Clean-room rule

The repo and its **entire git history** contain only our own clean reimplementation, notes, redacted
API-call fixtures and derived facts (endpoint paths, header names, app versions, observed shapes).
No proprietary artifacts or decompiled output in git: no IPA/APK/AAB binaries, no
jadx/smali/IDA/class-dump dumps, no extracted app bundles, no large verbatim string extracts, no raw
HARs. If one ever slips in, strip it from history, rewrite and `git push --force-with-lease`.

Large artifacts live **outside** git on the NAS `thinkbox` under `data/kiteport/mobile-apps/`:

- decrypted iOS IPA: `ios/1.261225.19/Claude-1.261225.19.ipa`
  (`Claude by Anthropic`, App Store id `6473753684`, version `1.261225.19`, build `51886256829`,
  70,752,146 bytes, SHA-256 `c53e3ab4b8c5c48391b234e2c25c5032c61f3f36d93f0e4d7066e29b93f9b419`,
  downloaded 2026-12-31 from `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us`)
- iOS analysis artifacts kept beside the IPA: `extracted/Payload/Claude.app/`, `strings-main.txt`
  (`strings -a`), `strings-added.txt`, `strings-removed.txt`, `header-builder.dis`,
  `version-helper.dis`, `info-plist.txt`, `entitlements.plist`, `analysis.json`, `SHA256`
- previous iOS IPAs kept for history:
  - `ios/1.261223.19/Claude-1.261223.19.ipa` (version `1.261223.19`, build `51494958882`,
    68,465,877 bytes, SHA-256
    `c2e7ce33d69f93ebb00043f3382e62ce6f69e315ff7687886e686d891ce51607`, downloaded 2026-12-25)
    with its `extracted/Payload/Claude.app/`, `strings-main.txt`, `strings-added.txt`,
    `strings-removed.txt`, `header-builder.dis`, `version-helper.dis`, `analysis.json`, `SHA256`
  - `ios/1.261221.51/Claude-1.261221.51.ipa` (version `1.261221.51`, build `51128446449`,
    68,368,993 bytes, SHA-256
    `7647e00dcbfa7c6cc6fde7465c523842598b6fc159d53f98ecbcfdf594078e02`, downloaded 2026-12-24)
    with its `extracted/Payload/Claude.app/`, `strings-main.txt`, `strings-added.txt`,
    `strings-removed.txt`, `header-builder.dis`, `analysis.json`, `SHA256`
  - `ios/1.261221.19/Claude-1.261221.19.ipa` (version `1.261221.19`, build `50957381539`,
    68,374,835 bytes, SHA-256
    `9e4357d0035f6488256468b5e94e29597f4a349a39355c38718fcf8a1de2a6b0`, downloaded 2026-12-23)
    with its `extracted/Payload/Claude.app/`, `strings-main.txt`, `claude-arm64.dis`,
    `header-builder.dis`, `analysis.json`, `SHA256`
  - `ios/1.261218.19/Claude-1.261218.19.ipa` (version `1.261218.19`, build `50433805564`,
    68,518,418 bytes, SHA-256
    `2c6406a17fc776d6cc61a47305d4aa864a02b7646512920d5fd4d1155a294131`, downloaded 2026-12-22)
    with its `strings-main.txt`, `strings-n2.txt`, `claude-arm64.dis`, `analysis.json`, `SHA256`
    (the `extracted/Payload/Claude.app/` bundle is kept in the local gitignored copy only)
- Android APK set: `android/1.261231.19/` (`Claude by Anthropic`, `com.anthropic.claude`, version
  `1.261231.19`, versionCode `26123119`, checked 2027-01-02): the full base + split set was
  downloaded from Google Play via `goopdl` 2.0.5 (anonymous Aurora dispenser).
  - `com.anthropic.claude-26123119.apk` (base) — 74,502,493 bytes, SHA-256
    `589d3e449f478164d5c0470e08d97df4e6260974fdc4d0c3962e5cc83fabed1b`
  - `com.anthropic.claude-26123119-config.arm64_v8a.apk` — 10,167,216 bytes, SHA-256
    `61b9a8671bb4570fc13eb1ea5f95e23a1d443ac9f11bb4abceeff411a2ca7acc`
  - `com.anthropic.claude-26123119-config.xxhdpi.apk` — 24,979 bytes, SHA-256
    `2675a0f4c745d6354f3c42bcb8a6ebd70065fd45ca63cbe26971ef1c2ffcc5db`
- Android analysis artifacts kept beside the APKs: `extracted/` (base + both splits), `jadx/`
  (sources + decoded resources), `jadx-res/`, `AndroidManifest.xml`, `strings-dex.txt`,
  `strings-added.txt`/`strings-removed.txt`, `strings-libs.txt` (10 arm64-v8a libs), `analysis.json`,
  `SHA256`
- previous Android APK set for history: `android/1.261230.19/` (version `1.261230.19`,
  versionCode `26123019`, checked 2027-01-01): full base + split set,
  `com.anthropic.claude-26123019.apk` — 74,350,941 bytes, SHA-256
  `6d9ee4e90fa10675055c9bfcea9b2362cfd4a2a97deee17697e180f6f11a987f`,
  splits 10,150,832 and 24,979 bytes, plus same analysis artifacts
- older Android APK sets for history: `android/1.261229.19/` (version `1.261229.19`,
  versionCode `26122919`, checked 2026-12-31): full base + split set,
  `com.anthropic.claude-26122919.apk` — 74,436,878 bytes, SHA-256
  `0d0e3bfd38797b27b860bfc722b6ae6ffe28fa24c240c9b3d9510dee8dc86f2d`,
  splits 10,150,832 and 57,242 bytes, plus same analysis artifacts; `android/1.261228.19/`
  (version `1.261228.19`, versionCode `26122819`, checked 2026-12-30): base APK only,
  `Claude-1.261228.19-base.apk` — 74,641,678 bytes, SHA-256
  `b64a2e36e3bdda1116f54ff5b7b0f30c9bbcbf4d8a88f4af76ee70caf5f29fcc` (md5
  `aa8f060e132b168bdf1635cefb7a231a`), from the Aptoide `aptoide-web` mirror because the anonymous
  Aurora dispenser returned HTTP 502; the two config splits were not downloaded, plus same analysis
  artifacts (`strings-libs.txt` empty); `android/1.261225.19/` (version `1.261225.19`,
  versionCode `26122519`, downloaded 2026-12-27 from Google Play via `goopdl` 2.0.5, base
  74,580,226 bytes, splits 10,118,064 / 57,242 bytes), `android/1.261224.19/` (version
  `1.261224.19`, versionCode `26122419`, base 74,232,066 bytes, splits 10,003,376 / 57,242
  bytes), `android/1.261223.19/` (version `1.261223.19`, versionCode `26122319`, base 73,531,650
  bytes, splits 7,414,704 / 57,242 bytes), `android/1.261222.19/` (version `1.261222.19`,
  versionCode `26122219`, base 73,998,652 bytes, splits 7,381,936 / 57,242 bytes) and
  `android/1.261221.19/` (version `1.261221.19`, versionCode `26122119`, base 74,825,452 bytes,
  splits 7,676,925 / 57,242 bytes), same analysis artifacts
- other decompiler output / extracted bundles / string dumps / raw HARs (kept on the NAS, not in git)
- probe-written metadata and any downloaded binaries

NAS copies (canonical archives): `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261225.19/`,
`.../ios/1.261223.19/`, `.../ios/1.261221.51/`, `.../ios/1.261221.19/` and
`.../ios/1.261218.19/` (previous), and `.../android/1.261231.19/` plus `.../android/1.261230.19/`,
`.../android/1.261229.19/`, `.../android/1.261228.19/`, `.../android/1.261225.19/`,
`.../android/1.261224.19/`, `.../android/1.261223.19/`, `.../android/1.261222.19/` and
`.../android/1.261221.19/` (previous);
local gitignored copies at `~/kiteport/tmp/mobile-apps/ios/1.261225.19/`,
`~/kiteport/tmp/mobile-apps/ios/1.261223.19/`, `~/kiteport/tmp/mobile-apps/ios/1.261221.51/`,
`~/kiteport/tmp/mobile-apps/ios/1.261221.19/`, `~/kiteport/tmp/mobile-apps/ios/1.261218.19/`,
`~/kiteport/tmp/mobile-apps/android/1.261231.19/`, `~/kiteport/tmp/mobile-apps/android/1.261230.19/`,
`~/kiteport/tmp/mobile-apps/android/1.261229.19/`, `~/kiteport/tmp/mobile-apps/android/1.261228.19/`,
`~/kiteport/tmp/mobile-apps/android/1.261225.19/`, `~/kiteport/tmp/mobile-apps/android/1.261224.19/`,
`~/kiteport/tmp/mobile-apps/android/1.261223.19/`, `~/kiteport/tmp/mobile-apps/android/1.261222.19/` and
`~/kiteport/tmp/mobile-apps/android/1.261221.19/`.

The mobile probe (`scripts/kiteport/compat-probe.mjs --check-mobile`) writes refreshed artifacts to
`KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`; the T3 Code sentinel sets
`~/kiteport/tmp/mobile-apps/`) and never into the repo: the App Store and Play Store lookup JSON, a
`manifest.json`, the decrypted IPA (downloaded by default from
`https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us`, override with
`KITEPORT_IOS_IPA_URL`; bytes + SHA-256 recorded), and Android APKs when
`KITEPORT_DOWNLOAD_ANDROID_APK=1` — `goopdl` preferred for the base + split APK set, `apkeep`
fallback for the base APK only (with an Aurora/Google Play auth token and `--accept-tos`); file
bytes + SHA-256 are recorded in `manifest.json`. The T3 Code sentinel archives new artifact
directories to the NAS; no GitHub Actions artifact is uploaded.

Fetch/store with rsync over SSH:

```sh
rsync -a tmp/mobile-apps/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/
rsync -a thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ tmp/mobile-apps/
```

Credentials, cookies, session tokens and browser profiles are never stored in git or the NAS data
area; they live in the OS keychain and `~/.kiteport` (0600/0700).
