# Upstream sync & owned files

Kiteport is built on [T3 Code](https://github.com/pingdotgg/t3code) (MIT). The public repo is a
**standalone** repository whose `main` history starts from an upstream **stable release tag**
(currently `v0.1.17`) and adds Kiteport commits on top. `upstream` points at `pingdotgg/t3code`.
Nightlies are never merged automatically; each sync is a rebase onto the next stable tag, promoted
only after real-client integration tests.

## Rules

1. **Owned files** are ours: rebases always keep our version. Changing them never creates conflicts.
2. **Touched upstream files** are kept to a short, documented list. Each has a small, marked patch.
3. **New code lives in new files/packages** (`packages/claude-cloud`, `apps/server/src/kiteport/`,
   `apps/cli-kiteport/` …) so upstream edits stay minimal.
4. CI (`scripts/kiteport/check-upstream-diff.ts`) fails when an upstream file outside the allowed
   list differs from the pinned base tag.

## Owned files (ours; rebase keeps ours)

| Path                                              | Purpose                                                   |
| ------------------------------------------------- | --------------------------------------------------------- |
| `README.md`                                       | Kiteport product README                                   |
| `LICENSE`                                         | GPL-3.0 (kiteport)                                        |
| `LICENSE-t3code`                                  | Upstream T3 Code MIT notice                               |
| `SECURITY.md`                                     | Kiteport security policy (`security@kiteport.dev`)        |
| `docs/**` (new docs, decisions, research, assets) | Kiteport documentation                                    |
| `docs/upstream/*` (upstream docs we did not edit) | upstream docs, kept for reference                         |
| `packages/claude-cloud/**`                        | Claude Cloud protocol client, gateway, transport profiles |
| `apps/server/src/kiteport/**`                     | Driver, gateway wiring, update services                   |
| `apps/cli-kiteport/**`                            | Kiteport CLI (`bin/kiteport.mjs` launcher, commands)      |
| `scripts/kiteport/**`                             | CI helpers (upstream diff check, release scripts)         |
| `.github/workflows/kiteport-*.yml`                | Kiteport CI, release, compatibility agents                |
| `docs/upstream-sync.md`                           | this file                                                 |

## Touched upstream files (allowed diff; keep minimal)

| Path                                                            | Why                                                                              |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `package.json`                                                  | add `kiteport` workspace scripts, repo metadata                                  |
| `pnpm-workspace.yaml`                                           | (only if a new workspace pattern is needed)                                      |
| `apps/server/package.json`                                      | package name `kiteport`, bin, repository URL, depend on `@kiteport/claude-cloud` |
| `apps/server/src/config.ts`                                     | default port 3774, home `~/.kiteport`, `KITEPORT_*` env vars                     |
| `apps/server/src/provider/builtInDrivers.ts`                    | register `ClaudeCloudDriver` only                                                |
| `apps/server/src/environment/…` (`EnvironmentDescriptor`/label) | default label `Kiteport`, capabilities overrides                                 |
| `apps/server/src/cloud/npmRelease.ts`                           | look up npm `kiteport`                                                           |
| `apps/server/src/cloud/selfUpdate.ts`                           | Kiteport updater (run via launcher / respawn)                                    |
| `apps/server/src/serviceLauncher.ts` / service install          | service name `dev.kiteport.server`, `kiteport.service`                           |
| `apps/server/src/bin.ts` / bootstrap                            | Kiteport env defaults, CLI entry                                                 |
| `apps/web/...`                                                  | web-client branding ("Kiteport", unofficial notice) — TBD                        |
| `apps/server/vite.config.ts`                                    | embed `packages/claude-cloud` if needed                                          |

> This list is updated whenever a new upstream file is touched (see `git diff --name-only v0.1.17..main`).
> The CI check is intentionally exact: adding a touched file means adding it here in the same commit.
