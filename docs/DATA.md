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

- decrypted iOS IPA (`Claude by Anthropic`, App Store id `6473753684`, ~173 MB)
- Android split APKs (`com.anthropic.claude`)
- decompiler output / extracted bundles / string dumps / raw HARs (kept on the NAS, not in git)
- probe-written metadata and any downloaded binaries

The mobile probe (`scripts/kiteport/compat-probe.mjs --check-mobile`) writes refreshed artifacts to
`KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`) and never into the repo: the App
Store lookup JSON, a `manifest.json`, an IPA when `KITEPORT_IOS_IPA_URL` is provided (or already
present), and Android APKs via `apkeep` when `KITEPORT_DOWNLOAD_ANDROID_APK=1` and `apkeep` is
installed. CI uploads that directory as the `kiteport-mobile-artifacts` workflow artifact.

Fetch/store with rsync over SSH:

```sh
rsync -a tmp/mobile-apps/ thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/
rsync -a thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ tmp/mobile-apps/
```

Credentials, cookies, session tokens and browser profiles are never stored in git or the NAS data
area; they live in the OS keychain and `~/.kiteport` (0600/0700).
