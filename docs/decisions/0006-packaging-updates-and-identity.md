# 0006 — Packaging, updates and identity

**Status:** accepted (2026-12-22).

## Decision

- **Identity**: npm package `kiteport` (unscoped launcher, `bin: { kiteport }`), CLI `kiteport`,
  GitHub `kiteport/kiteport`, website `https://kiteport.dev`, default environment label
  `Kiteport`, tagline "Every thread gets its own machine in the cloud." Always unofficial, not
  affiliated with T3 Tools, Inc. or Anthropic.
- **Launcher**: `scripts/kiteport-launcher/kiteport.mjs` mirrors T3's launcher: downloads
  `kiteport-<version>-<platform>.tar.gz` from GitHub Releases (`kiteport/kiteport`), caches under
  `~/.kiteport/runtime/versions/<version>/`, verifies `SHA256SUMS`, runs `<version>/kiteport` with
  `KITEPORT_NPM_LAUNCHER_PATH`. The runtime executable is named `kiteport`.
- **Release**: `.github/workflows/kiteport-release.yml` on `v*` tags builds all five platform
  archives (`apps/server/scripts/cli.ts build-exe` + `scripts/build-cli-archive.ts`, patched to
  Kiteport asset/binary names), writes `SHA256SUMS`, creates the GitHub Release, stages the npm
  launcher (`scripts/kiteport-launcher/build.mjs`) and publishes with trusted publishing
  (`id-token: write`, provenance).
- **Self-update**: upstream pinned-runtime/launcher update kept. `NpmRelease` looks up npm
  `kiteport`; release repo/env/asset names patched in `packages/shared/src/cliRelease.ts`,
  `apps/server/src/cloud/{npmRelease,pinnedRuntime,selfUpdate}.ts`, `cli/update.ts`,
  `serviceLauncher.ts`. The server advertises `npmReleaseLookup`; `serverSelfUpdate` appears when
  launched by the Kiteport service launcher (upstream logic).
- **Versioning**: `<upstream-base>-kiteport.<build>` (current `0.1.17-kiteport.0`). The app strips
  the prerelease and compares `0.1.17` with its own version; later Kiteport builds increment the
  build number, and a rebase onto a newer T3 base publishes a new base version. Because of that
  core-semver comparison, the T3 Code 0.1.17 app's Update button does not offer same-base builds
  (`.0` → `.1`); `kiteport update` or a newer-base release moves them (issue #48).
- **Independence**: own port 3774, home `~/.kiteport`, service units (`dev.kiteport.server`,
  `kiteport.service`, `Kiteport` task), `KITEPORT_*` env vars, runtime cache, environment id. Never
  shells out to `t3`, never reads/writes `~/.t3`.

## Follow-ups

- Done (2026-12-23): `v0.1.17-kiteport.0` is published (GitHub Release + npm `latest` with
  provenance), and the real T3 Code (Beta) 0.1.17 app's Update button moved a running Kiteport
  service from `0.1.17-kiteport.0` to a staged local `0.1.18-kiteport.0` release and reconnected
  (issue #1). npm trusted publishing is configured for `kiteport/kiteport` + workflow
  `kiteport-release.yml`.
- Same-base Kiteport builds (`.0` → `.1`) are not offered by the T3 Code 0.1.17 Update button
  because the app compares core semver; see issue #48.
- Web-client branding inside `apps/web` is minimal: Kiteport naming and the unofficial note, while
  upstream T3 Code copy and icons remain (issue #16).

## Open: version numbering for app updates (issue #48, not decided)

Checked 2026-12-24 by running candidate version strings through the T3 Code `v0.1.17` update
functions (`resolveVersionMismatch`, `resolveFleetTargetVersion`, `collectServerUpdateTargets`,
`newestCliReleaseVersion`). This was a function-level check, not an end-to-end app run.

- **The app asks for upstream's version, not ours.** The environment row's Update button always
  requests the app's own version. Update everything requests the app's new version unless our npm
  version sorts higher, and `0.1.18-kiteport.0` sorts below `0.1.18`. After a real T3 0.1.18 release
  the app would therefore request `kiteport@0.1.18`, which we do not publish (404). The 2026-12-23
  verification did not show this because its mock desktop feed also offered `0.1.18-kiteport.0`.
- **Mobile has this today.** It compares with upstream's GitHub releases, so it offers a
  `0.1.17-kiteport.N` server `0.1.17`.
- **No static number shows the button for a same-base build while the app itself is current.** In
  that state the app compares only the installed core version with its own and never asks npm.
- **`servedAppReleaseAtom` will not fix the desktop app.** It is on an unmerged upstream branch
  (`factory/issue-58811-a1797533265`, `0815b8b56e4`) and returns nothing in Electron.

| Candidate                                  | Result in the 0.1.17 app                                                                                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep `X.Y.Z-kiteport.N`, remap on server   | Recommended. The server answers a bare `X.Y.Z` request with the newest Kiteport release; the client adopts the `targetVersion` in the reply. Not implemented or tested yet.                                                                                               |
| Packed patch `0.1.1700`, `0.1.1701`        | Requests a real Kiteport version only when the app has its own update and its Local environment is off. Never flags a server on an old base within the same minor, and can send `0.1.1701` to ordinary T3 servers. Base patch 0 is ambiguous (`0.2.0` build 1 = `0.2.1`). |
| Own semver `1.x`                           | Same as packed patch, and the base is no longer visible.                                                                                                                                                                                                                  |
| Below upstream, `0.0.x`                    | Permanent update prompt that requests an unpublished version; sorts below the published `0.1.17-kiteport.0`.                                                                                                                                                              |
| Nightly-shaped `0.1.17-nightly.<date>.<n>` | Skipped by stable apps as a different channel, and mislabels the build.                                                                                                                                                                                                   |
| Build metadata `0.1.17+kiteport.N`         | Builds compare as equal, so the service launcher rejects the update.                                                                                                                                                                                                      |
