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
- **Versioning** (changed 2026-12-24, user decision on issue #48): Kiteport has its own semver,
  starting at `1.0.0`. The T3 Code base is a separate fact, `t3codeBase` in
  `apps/server/package.json`. See "Version numbering" below. The first release,
  `0.1.17-kiteport.0`, used the old `<upstream-base>-kiteport.<build>` scheme.
- **Independence**: own port 3774, home `~/.kiteport`, service units (`dev.kiteport.server`,
  `kiteport.service`, `Kiteport` task), `KITEPORT_*` env vars, runtime cache, environment id. Never
  shells out to `t3`, never reads/writes `~/.t3`.

## Follow-ups

- Done (2026-12-23): `v0.1.17-kiteport.0` is published (GitHub Release + npm `latest` with
  provenance), and the real T3 Code (Beta) 0.1.17 app's Update button moved a running Kiteport
  service from `0.1.17-kiteport.0` to a staged local `0.1.18-kiteport.0` release and reconnected
  (issue #1). npm trusted publishing is configured for `kiteport/kiteport` + workflow
  `kiteport-release.yml`.
- Web-client branding inside `apps/web` is minimal: Kiteport naming and the unofficial note, while
  upstream T3 Code copy and icons remain (issue #16).

## Version numbering

Kiteport and T3 Code version independently, like Flutter and Dart: a Kiteport release may or may not
move the T3 base. A new T3 base is normally a minor bump; Kiteport-only features and fixes get normal
minor and patch bumps. Whether an app can talk to a server is decided by
`orchestrationProtocolVersion`, not by these versions.

`t3codeBase` must equal `baseTag` in `scripts/kiteport/upstream-policy.json`
(`check-upstream-diff.mjs` fails otherwise). It is what `--version`, `status`, `doctor` and the
release notes show, and it replaces the package version wherever upstream code means "the T3 Code
version": provider compatibility ranges, the triage source tag, telemetry's `t3CodeVersion`, and the
bundled web client's `APP_VERSION`. The web client must not carry the Kiteport version: it asks every
older T3 server it is connected to to install its own version.

Checked 2026-12-24 by running candidate version strings through the T3 Code `v0.1.17` update
functions (`resolveVersionMismatch`, `resolveFleetTargetVersion`, `collectServerUpdateTargets`,
`newestCliReleaseVersion`), not in an end-to-end app run:

- **The app asks for upstream's version, not ours.** The environment row's Update button requests the
  app's own version, and mobile requests upstream's newest release. With `0.1.17-kiteport.N` that
  meant requests for `kiteport@0.1.17` or `kiteport@0.1.18`, which are never published (404).
  `1.0.0` sorts above T3's versions, so neither prompts.
- **The app's Update button is not a dependable update path.** While the app itself is current it
  never asks npm, so no version string can show a new Kiteport build. It offers one only when the app
  has its own update and its Local environment is off, and then also sends the Kiteport version to
  ordinary T3 servers in the same run, where it fails. `kiteport update` is the supported path.
- **Once T3 passes `1.0.0`**, apps newer than the installed Kiteport version will prompt again and
  request T3's version. Before then, have the server answer a T3 version with the newest Kiteport
  release; the client adopts the `targetVersion` in the reply.
- **Upstream's `servedAppReleaseAtom` does not help the desktop app.** It is on an unmerged branch
  (`0815b8b56e4`) and returns nothing in Electron.

| Rejected                                   | Why                                                                                                 |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Keep `X.Y.Z-kiteport.N`                    | False update prompts that request unpublished versions, even when Kiteport has nothing newer.       |
| Packed patch `0.1.1700`, `0.1.1701`        | Behaves like own semver, but harder to read; base patch 0 is ambiguous (`0.2.0` build 1 = `0.2.1`). |
| Own semver from `0.2.0`                    | Overtaken as soon as T3 reaches `0.2.1`.                                                            |
| Below upstream, `0.0.x`                    | Permanent update prompt; sorts below the published `0.1.17-kiteport.0`.                             |
| Nightly-shaped `0.1.17-nightly.<date>.<n>` | Skipped by stable apps as a different channel, and mislabels the build.                             |
| Build metadata `0.1.17+kiteport.N`         | Builds compare as equal, so the service launcher rejects the update.                                |
