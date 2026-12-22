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

- decrypted iOS IPA: `ios/1.261218.19/Claude-1.261218.19.ipa`
  (`Claude by Anthropic`, App Store id `6473753684`, version `1.261218.19`, build `50433805564`,
  68,518,418 bytes, SHA-256 `2c6406a17fc776d6cc61a47305d4aa864a02b7646512920d5fd4d1155a294131`,
  downloaded 2026-12-22 from `https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us`)
- iOS analysis artifacts kept beside the IPA: `extracted/Payload/Claude.app/`, `strings-main.txt`,
  `strings-n2.txt`, `claude-arm64.dis`, `analysis.json`, `SHA256`
- Android split APKs (`com.anthropic.claude`) — pending
- other decompiler output / extracted bundles / string dumps / raw HARs (kept on the NAS, not in git)
- probe-written metadata and any downloaded binaries

NAS copy of the iOS analysis (2026-12-22):
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261218.19/`; local gitignored copy at
`~/kiteport/tmp/mobile-apps/ios/1.261218.19/`.

The mobile probe (`scripts/kiteport/compat-probe.mjs --check-mobile`) writes refreshed artifacts to
`KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`) and never into the repo: the App
Store lookup JSON, a `manifest.json`, the decrypted IPA (downloaded by default from
`https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us`, override with
`KITEPORT_IOS_IPA_URL`; bytes + SHA-256 recorded), and Android APKs via `apkeep` when
`KITEPORT_DOWNLOAD_ANDROID_APK=1` and `apkeep` is installed. CI uploads that directory as the
`kiteport-mobile-artifacts` workflow artifact.

Fetch/store with rsync over SSH:

```sh
rsync -a tmp/mobile-apps/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/
rsync -a thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ tmp/mobile-apps/
```

Credentials, cookies, session tokens and browser profiles are never stored in git or the NAS data
area; they live in the OS keychain and `~/.kiteport` (0600/0700).
