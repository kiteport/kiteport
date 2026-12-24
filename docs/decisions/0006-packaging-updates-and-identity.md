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
