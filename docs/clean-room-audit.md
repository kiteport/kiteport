# Clean-room audit — 2026-12-22

Rule: the repo and its **entire git history** hold only Kiteport's own clean reimplementation, our
own notes, redacted API-call fixtures and derived facts (endpoint paths, header names, app versions,
request/response shapes). No proprietary artifacts or decompiled output: no IPA/APK/AAB binaries,
jadx/smali/IDA/class-dump dumps, extracted bundles, large verbatim string extracts, raw HARs, or
third-party icons/screenshots. Study artifacts go on the NAS `data/kiteport/mobile-apps/` (see
`DATA.md`) or in gitignored `tmp/`.

## What was audited

- Full range `v0.1.17..main` (all Kiteport commits, not just HEAD), including every blob
  reachable from those commits (`git rev-list --objects v0.1.17..main`).
- Added files across the range: only source, docs, workflows, scripts, JSON fixtures and the
  illustrative `docs/assets/hero.svg` (our own SVG) — all UTF-8 text. No binary extensions
  (`.ipa`, `.apk`, `.aab`, `.dex`, `.har`, `.zip`, images, dumps) were added; the largest added blob
  is `pnpm-lock.yaml` (text, ~1.1 MB).
- Mobile app facts committed are derived/redacted only: App Store id, bundle id, version string,
  header names/values we send, and sanitized API response/event shapes.
- Upstream T3 Code history naturally contains upstream's own files (including upstream binary
  assets/tests); those are not mobile-app study artifacts.

Result: **no proprietary artifacts or decompiled output were found in history**, so no artifact
removal was needed. The amended brief was still folded into the rewritten history (below).

## Changes made in this pass

1. **Kickoff prompt amended** (scratch `PROMPT.md` + committed
   `docs/research/2026-12-21-kickoff-prompt.md`, both marked "Amended 2026-12-22"): added §15
   clean-room hygiene and clarified the compatibility-agent model as
   `deepseek-v4.1-flash-1214-uncensored` (or a newer DeepSeek checkpoint) at high effort.
2. **History rewritten** for the Kiteport commits only (`v0.1.17..main`, upstream commits untouched)
   so the amended prompt appears from its introducing commit and the updated docs/scripts from
   theirs; force-pushed with `git push --force-with-lease` (old head `b54a232056`, new head
   `c1220f37cb`). Upstream `v0.1.17` history is unchanged. Trap for any later rewrite: replacing a
   file only in the commit that introduced it is not enough — every later commit's tree still holds
   the old blob and reverts it; copy the final blobs into all later commits before rewriting.
3. **`docs/mobile-transport.md`**: added the clean-room rule and an honest reverse-engineering
   status (at that point no IPA/APK decompilation or HAR capture yet; see the addendum below for
   the later iOS IPA analysis), plus a note that request emulation is consistent at the known
   header level but not yet diffed against real-app captures.
4. **Mobile probe stores artifacts outside the repo**: `scripts/kiteport/compat-probe.mjs
   --check-mobile` writes App Store lookup JSON + `manifest.json` to
   `KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`), downloads the IPA when
   missing by default (`KITEPORT_IOS_IPA_URL` overrides the download URL), downloads Android split
   APKs via `apkeep` when `KITEPORT_DOWNLOAD_ANDROID_APK=1`, and never writes binaries into the
   checkout. CI uploads the directory as the `kiteport-mobile-artifacts` workflow artifact.
5. **Compatibility-agent model wording**: workflows, plan, agent prompt and session report now name
   `deepseek-v4.1-flash-1214-uncensored` (or better) instead of a generic model name; the CI
   workflow accepts `KITEPORT_COMPAT_MODEL` / `KITEPORT_COMPAT_VARIANT` repo variable overrides
   (default `xiurouter/deepseek-v4.1-flash-1214-uncensored`, `high`).

## Addendum (2026-12-22, after iOS IPA analysis)

The iOS IPA (`1.261218.19`) was downloaded and statically analyzed after the audit above. The IPA,
extracted app bundle, strings dumps, disassembly (`claude-arm64.dis`, 420 MB) and analysis JSON were
kept outside git (`~/kiteport/tmp/mobile-apps/ios/1.261218.19/`, mirrored to the NAS). Only derived
facts (header names/values, endpoint paths, app version/build, SHA-256) and the updated fixture were
committed; `git diff --name-only v0.1.17..HEAD` still contains text files only.

## Addendum (2026-12-23, after Android APK analysis)

The latest Google Play Android app (`com.anthropic.claude` `1.261221.19`, versionCode `26122119`)
was downloaded after the iOS analysis: base APK plus the `config.arm64_v8a` and `config.xxhdpi`
splits (Goopdl via the anonymous Aurora dispenser; base APK also matched with `apkeep 1.1.0`). The
APK set, extracted files, `jadx` decompilation (470 MB, ~69k source files), `strings` dumps and
`analysis.json` were kept outside git (`~/kiteport/tmp/mobile-apps/android/1.261221.19/`, mirrored
to `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261221.19/`). Only derived
facts (header names/values, user-agent format, auth model, endpoint paths, version/versionCode,
hashes) and the updated fixture (plus a small golden-shapes version field) were committed;
`git diff --name-only v0.1.17..HEAD` remains text files only.

## Addendum (2026-12-23, brand assets)

The Kiteport icon and README hero are our own SVG drawings, and the wordmark is hand-built strokes,
not a font. This adds the first binary files since `v0.1.17`: the PNG/ICO exports in
`docs/assets/brand/` and `apps/web/public/`. `scripts/kiteport/export-brand-assets.mjs` renders all of
them from the two SVGs, so they contain no third-party images.

## Addendum (2026-12-23, iOS 1.261221.19 refresh)

The App Store iOS app was updated to `1.261221.19` (build `50957381539`). The decrypted IPA
(68,374,835 bytes, SHA-256
`9e4357d0035f6488256468b5e94e29597f4a349a39355c38718fcf8a1de2a6b0`) was downloaded by the sentinel
probe, unpacked and re-analyzed (`strings`, `plutil`, `codesign`, `otool`): version/build changed and
there is app-side string/path churn (e.g. `Anthropic-Auto-Stops-Dictation`,
`CCR_SESSION_MESSAGE_REPLY`, `/mobile/whats-new/issue`), but no change was found in the identity
headers Kiteport sends, auth or the cloud-session protocol. The IPA, extracted app bundle, strings
dumps, disassembly and `analysis.json` stay outside git
(`~/kiteport/tmp/mobile-apps/ios/1.261221.19/`, mirrored to
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/ios/1.261221.19/`). Only derived facts and
the updated fixture/golden version were committed.

## Follow-up (Android static analysis)

Completed 2026-12-23: see the addendum above. Future app releases follow the same rule: download
with the probe or manually into `KITEPORT_MOBILE_ARTIFACT_DIR` / `tmp/`, copy to the NAS
`data/kiteport/mobile-apps/`, keep dumps there, and commit only derived facts (headers, version,
endpoint/behavior notes) and redacted fixtures.

## Addendum (2026-12-23, T3 Code sentinel)

The daily compatibility sentinel moved from the scheduled GitHub Actions workflow to a T3 Code
scheduled task on the always-on Mac (superseding the workflow-artifact upload noted above; the
`kiteport-compat.yml` workflow was removed). The probe now writes into
`~/kiteport/tmp/mobile-apps/` in the T3 sentinel run (gitignored in the main checkout, outside the
task worktree), and the sentinel agent archives new versions to the NAS. Downloaded binaries and
dumps remain outside git; the clean-room rule is unchanged.

## Addendum (2026-12-24, iOS 1.261221.51 and Android 1.261222.19 refresh)

The App Store iOS app was updated to `1.261221.51` (build `51128446449`; IPA 68,368,993 bytes,
SHA-256 `7647e00dcbfa7c6cc6fde7465c523842598b6fc159d53f98ecbcfdf594078e02`) and Google Play Android
to `1.261222.19` (versionCode `26122219`; base APK 73,998,652 bytes, SHA-256
`41c49c84f7c222f777f119d442c7fdd76ba420ddc74a9d9cc341226cff08ffeb`, plus `config.arm64_v8a`
7,381,936 bytes and `config.xxhdpi` 57,242 bytes). Both were downloaded by the sentinel probe/manual
`goopdl` into `~/kiteport/tmp/mobile-apps/`, unpacked and re-analyzed outside git with the derived
facts (version/build, header names, identity disassembly, one new Android `anthropic-client-hour-cycle`
header) committed. Artifacts and dumps live in `ios/1.261221.51/` and `android/1.261222.19/` (local
and mirrored to `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/`); no binary content is in
git.

## Addendum (2026-12-25, iOS 1.261223.19 and Android 1.261223.19 refresh)

The App Store iOS app was updated to `1.261223.19` (build `51494958882`; IPA 68,465,877 bytes,
SHA-256 `c2e7ce33d69f93ebb00043f3382e62ce6f69e315ff7687886e686d891ce51607`) and Google Play Android
to `1.261223.19` (versionCode `26122319`; base APK 73,531,650 bytes, SHA-256
`d96552577517c9bd3ca6ac9447f4fdc150349444e6322f060a00e4b1f6a2b0e1`, plus `config.arm64_v8a`
7,414,704 bytes and `config.xxhdpi` 57,242 bytes). Both were downloaded by the sentinel probe/manual
`goopdl` into `~/kiteport/tmp/mobile-apps/`, unpacked and re-analyzed outside git. Derived facts
(version/build, unchanged identity header map and value derivations, iOS header-builder/version-helper
disassembly structural match, Android `i53.w`/`f95.t.X`, descriptor/SDK changes, native library and
dex count changes) and refreshed fixtures/docs were committed. Artifacts and dumps live in
`ios/1.261223.19/` and `android/1.261223.19/` (local and mirrored to
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/`); no binary content is in git.

## Addendum (2026-12-26, Android 1.261224.19 refresh)

Google Play Android updated to `1.261224.19` (versionCode `26122419`; base APK 74,232,066 bytes,
SHA-256 `0536602532753f74cfbbc7f831edf413d9379bf93ca2749f4462f6bda47a6289`, plus
`config.arm64_v8a` 10,003,376 bytes SHA-256
`6e45cd883940b952206392bc66905267273e0fd785751de7729169348adddfbc` and `config.xxhdpi` 57,242
bytes SHA-256 `e1cd3696972bdc7b6194e830323da71d3788b16bd2accfec189e65ea14af2bef`). The iOS app
stayed at `1.261223.19`. Downloaded by the sentinel probe with `goopdl` 2.0.5 into
`~/kiteport/tmp/mobile-apps/`, unpacked and re-analyzed outside git. Derived facts (version/build,
unchanged identity header names and value derivations, moved builder/UA/timezone helper classes,
dex/source counts and `librust_services.so` growth) and refreshed fixtures/docs were committed.
Artifacts and dumps live in `android/1.261224.19/` (local and mirrored to
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261224.19/`); no binary content is
in git.

## Addendum (2026-12-27, Android 1.261225.19 refresh)

Google Play Android updated to `1.261225.19` (versionCode `26122519`; base APK 74,580,226 bytes,
SHA-256 `93dc21c5c5c0d602cb066989fc3d101b722c794286a9c0a7a090f50bde80202e`, plus
`config.arm64_v8a` 10,118,064 bytes SHA-256
`d7723c9619e833e82999933bb680b46ea36b2fb2d5b092325bc3f4e1ab120b27` and `config.xxhdpi` 57,242
bytes SHA-256 `ebbcf6f4d6bb416f8deb585326b1952004a0b5e73b0921d1183fe164450a1bc9`). The iOS app
stayed at `1.261223.19`. Downloaded by the sentinel probe with `goopdl` 2.0.5 into
`~/kiteport/tmp/mobile-apps/`, unpacked and re-analyzed outside git. Derived facts (version/build,
unchanged identity header names and value derivations, moved builder/UA/timezone helper classes,
the new default-off `android_trusted_device_enroll_chain` flag, dex/source counts and
`librust_services.so` growth) and refreshed fixtures/docs were committed. Artifacts and dumps live
in `android/1.261225.19/` (local and mirrored to
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261225.19/`); no binary content is
in git.

## Addendum (2026-12-30, Android 1.261228.19 refresh)

Google Play Android updated to `1.261228.19` (versionCode `26122819`; base APK 74,641,678 bytes,
SHA-256 `b64a2e36e3bdda1116f54ff5b7b0f30c9bbcbf4d8a88f4af76ee70caf5f29fcc`). The iOS app stayed at
`1.261223.19`. Only the base APK was downloaded: the anonymous Aurora token dispenser returned HTTP
502 to `goopdl` 2.0.5 on 2026-12-30, so the base APK came from the Aptoide `aptoide-web` mirror
(md5 `aa8f060e132b168bdf1635cefb7a231a` matches Aptoide metadata) and the two config splits were
not downloaded or analyzed. Unpacked and re-analyzed outside git: identity header builder moved to
`i54.t` (constructor call still `i54.bt`) with the same 6-header map and version/build values, UA
helper `f96.w.M`, timezone/hour-cycle helpers `i22.g`/request interceptor `j89.c`, unchanged v1
endpoint-path and auth marker sets, seven new capability token strings, the `1.261225.19`
`android_trusted_device_enroll_chain` flag/reattest-key error labels gone, 7 dex files (70,739,216
bytes; 70,195 jadx sources), 31 changed asset files. Derived facts and refreshed fixtures/docs were
committed. Artifacts and dumps live in `android/1.261228.19/` (local and mirrored to
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261228.19/`); no binary content is
in git.

## Addendum (2026-12-31, iOS 1.261225.19 and Android 1.261229.19 refresh)

The App Store iOS app updated to `1.261225.19` (build `51886256829`; IPA 70,752,146 bytes, SHA-256
`c53e3ab4b8c5c48391b234e2c25c5032c61f3f36d93f0e4d7066e29b93f9b419`) and Google Play Android to
`1.261229.19` (versionCode `26122919`; full base APK 74,436,878 bytes, SHA-256
`0d0e3bfd38797b27b860bfc722b6ae6ffe28fa24c240c9b3d9510dee8dc86f2d`, plus `config.arm64_v8a`
10,150,832 bytes SHA-256 `12e90565a387bfbcfe009212cee706a74b72ba6587e101e9fcd3e881ce8d2046` and
`config.xxhdpi` 57,242 bytes SHA-256
`6ad70c7b8abdd788d54b1dcc6372015a7ece818a1897ec35a685719e8c014433`). Both were downloaded by the
sentinel probe into `~/kiteport/tmp/mobile-apps/` on 2026-12-31, unpacked and re-analyzed outside
git. Derived facts (version/build, unchanged 141-instruction iOS header builder and version helper,
iOS Info.plist only version/build, entitlements unchanged, 160 Swift source paths added / 20
removed and new channel/memory/github/notification/privacy-consent endpoint surface; Android
identity builder moved to `i55.t` / `i55.bt`, UA helper `f97.w.M`, timezone helpers `i26.f8` and
interceptor `j88.s`, one login-request endpoint removed, manifest unchanged beyond version/resource
ids, 7 dex files 70,534,232 bytes, 69,945 jadx sources, 10 arm64-v8a native libs totaling
10,025,424 bytes with `librust_services.so` +28,480 bytes) and refreshed fixtures/docs were
committed. Artifacts and dumps live in `ios/1.261225.19/` and `android/1.261229.19/` (local and
mirrored to `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/`); no binary content is in git.

## Addendum (2027-01-01, Android 1.261230.19 refresh)

Google Play Android updated to `1.261230.19` (versionCode `26123019`; base APK 74,350,941 bytes,
SHA-256 `6d9ee4e90fa10675055c9bfcea9b2362cfd4a2a97deee17697e180f6f11a987f`, plus
`config.arm64_v8a` 10,150,832 bytes SHA-256
`48ff6dce3d5e55d2fd7c52346d2ce42c1a2569b9ebb80e77af6d2b919d042f5d` and `config.xxhdpi` 24,979
bytes SHA-256 `eed9a4c2d4f7cbe199e29c4e50e2e769e979668d27d9e938137ec222daa154c7`). The iOS app
stayed at `1.261225.19`. Downloaded by the sentinel probe with `goopdl` into
`~/kiteport/tmp/mobile-apps/`, unpacked and re-analyzed outside git. Derived facts (version/build,
unchanged identity header names and value derivations, moved builder/UA/timezone helper classes,
one login-request endpoint re-added, manifest unchanged beyond version/resource ids, 7 dex files
70,586,436 bytes, 69,732 jadx sources, 10 arm64-v8a native libs totaling 10,025,864 bytes with
`librust_services.so` +440 bytes) and refreshed fixtures/docs were committed. Artifacts and dumps
live in `android/1.261230.19/` (local and mirrored to
`thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261230.19/`); no binary content is
in git.

## Addendum (2027-01-02, Android 1.261231.19 refresh)

Google Play Android updated to `1.261231.19` (versionCode `26123119`; base APK 74,502,493 bytes,
SHA-256 `589d3e449f478164d5c0470e08d97df4e6260974fdc4d0c3962e5cc83fabed1b`, plus
`config.arm64_v8a` 10,167,216 bytes SHA-256
`61b9a8671bb4570fc13eb1ea5f95e23a1d443ac9f11bb4abceeff411a2ca7acc` and `config.xxhdpi` 24,979
bytes SHA-256 `2675a0f4c745d6354f3c42bcb8a6ebd70065fd45ca63cbe26971ef1c2ffcc5db`). The iOS app
stayed at `1.261225.19`. Downloaded by the sentinel probe with `goopdl` into
`~/kiteport/tmp/mobile-apps/`, unpacked and re-analyzed outside git. Derived facts (version/build,
unchanged identity header names and value derivations, builder stays `i47.v` with constructor call
moved to `i47.bs` case 16, UA helper `f94.j.C8`, timezone helpers `i15.br` and interceptor `j65.m`,
nine v1 endpoints added, two capability tokens added and auth marker paths added, manifest
unchanged beyond version/resource ids, 7 dex files 70,735,608 bytes, 69,854 jadx sources, 10
arm64-v8a native libs totaling 10,041,800 bytes with `librust_services.so` +15,936 bytes) and
refreshed fixtures/docs were committed. Artifacts and dumps live in `android/1.261231.19/` (local
and mirrored to `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/android/1.261231.19/`); no
binary content is in git.
