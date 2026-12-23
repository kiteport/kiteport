# Data

Small, redacted fixtures live in git:

| Path                                                             | What                                                                                                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/claude-cloud/test/fixtures/golden-shapes.json`         | Field lists the client relies on (environments, sessions, events, essential event types) and the emulated iOS version                     |
| `packages/claude-cloud/test/fixtures/session-events-sample.json` | Sanitized live event log of one cloud session (prompt, init, Bash tool_use/tool_result, AskUserQuestion control_request/response, result) |
| `packages/claude-cloud/test/fixtures/mobile-app-versions.json`   | Tracked iOS/Android app versions and verification status                                                                                  |

## Clean-room rule

The repo and its **entire git history** contain only our own clean reimplementation, notes, redacted
API-call fixtures and derived facts (endpoint paths, header names, app versions, observed shapes).
No proprietary artifacts or decompiled output in git: no IPA/APK/AAB binaries, no
jadx/smali/IDA/class-dump dumps, no extracted app bundles, no large verbatim string extracts, no raw
HARs. If one ever slips in, strip it from history, rewrite and `git push --force-with-lease`.

Large artifacts live **outside** git on the NAS `thinkbox` under `data/kiteport/mobile-apps/`:

- decrypted iOS IPA: `ios/1.261221.19/Claude-1.261221.19.ipa`
  (`Claude by Anthropic`, App Store id `6473753684`, version `1.261221.19`, build `50957381539`,
  68,374,835 bytes, SHA-256 `9e4357d0035f6488256468b5e94e29597f4a349a39355c38718fcf8a1de2a6b0`,
  downloaded 2026-12-23 from `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us`)
- iOS analysis artifacts kept beside the IPA: `extracted/Payload/Claude.app/`, `strings-main.txt`
  (`strings -a`), `claude-arm64.dis`, `header-builder.dis`, `analysis.json`, `SHA256`
- previous iOS IPA kept for history: `ios/1.261218.19/Claude-1.261218.19.ipa` (version `1.261218.19`,
  build `50433805564`, 68,518,418 bytes, SHA-256
  `2c6406a17fc776d6cc61a47305d4aa864a02b7646512920d5fd4d1155a294131`, downloaded 2026-12-22) with
  its `strings-main.txt`, `strings-n2.txt`, `claude-arm64.dis`, `analysis.json`, `SHA256` (the
  `extracted/Payload/Claude.app/` bundle is kept in the local gitignored copy only)
- Android APK set: `android/1.261221.19/` (`Claude by Anthropic`, `com.anthropic.claude`, version
  `1.261221.19`, versionCode `26122119`, downloaded 2026-12-23 from Google Play via `goopdl` and
  the anonymous Aurora dispenser; base also via `apkeep 1.1.0`):
  - `Claude-1.261221.19-base.apk` — 74,825,452 bytes, SHA-256
    `366a45a54a1c47c79c1d1b9ac8b6d34594f7b5e2a7cec9e899034402667f6be0`
  - `Claude-1.261221.19-config.arm64_v8a.apk` — 7,676,925 bytes, SHA-256
    `aa52821dc98734957927c387395f89de789d0c3ace6879aee5b4d9ade4d8d197`
  - `Claude-1.261221.19-config.xxhdpi.apk` — 57,242 bytes, SHA-256
    `a167f6783f7566e10760826f7245a173718f6f9e0067c48ab32f0506c836ff18`
- Android analysis artifacts kept beside the APKs: `extracted/` (base + both splits), `jadx/`
  (sources + decoded resources), `strings-dex.txt`, `strings-libs.txt`, `analysis.json`, `SHA256`
- other decompiler output / extracted bundles / string dumps / raw HARs (kept on the NAS, not in git)
- probe-written metadata and any downloaded binaries

NAS copies (canonical archives): `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261221.19/`,
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261218.19/` (previous) and
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261221.19/`; local gitignored
copies at `~/kiteport/tmp/mobile-apps/ios/1.261221.19/`,
`~/kiteport/tmp/mobile-apps/ios/1.261218.19/` and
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
