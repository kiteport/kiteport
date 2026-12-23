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
  build number, and a rebase onto a newer T3 base publishes a new base version.
- **Independence**: own port 3774, home `~/.kiteport`, service units (`dev.kiteport.server`,
  `kiteport.service`, `Kiteport` task), `KITEPORT_*` env vars, runtime cache, environment id. Never
  shells out to `t3`, never reads/writes `~/.t3` (open exception: `kiteport browser setup` under
  sudo, issue #19).

## Open follow-ups

- The first release must be published (tag `v0.1.17-kiteport.0`) before `service install` can
  download a runtime or the app Update button can be tested end-to-end against a published release.
- npm trusted publishing must be configured for `kiteport/kiteport` + workflow
  `kiteport-release.yml` (or a user-provided token).
- Web-client branding inside `apps/web` is minimal (environment label comes from the server).
