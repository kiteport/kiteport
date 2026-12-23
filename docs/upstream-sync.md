# Upstream sync & owned files

Kiteport is built on [T3 Code](https://github.com/pingdotgg/t3code) (MIT). The public repo is a
**standalone** repository whose `main` history starts from an upstream **stable release tag**
(currently `v0.1.17`) and adds Kiteport commits on top. `upstream` points at `pingdotgg/t3code`.
Nightlies are never merged automatically; each sync is a rebase onto the next stable tag, promoted
only after real-client integration tests.

`scripts/kiteport/check-upstream-diff.mjs` enforces this page via
`scripts/kiteport/upstream-policy.json` on every CI run: an upstream file that is not owned or listed
as touched fails the check.

## Rules

1. **Owned files** are ours: rebases always keep our version.
2. **Touched upstream files** are kept to a documented list. Each has a small, marked patch.
3. **New code lives in new files/packages** so upstream edits stay minimal.
4. When the server package name (`apps/server/package.json`: `t3` → `kiteport`) changes, Effect
   `Context.Service` deterministic keys must follow (`"t3/..."` → `"kiteport/..."`). That one-line
   rename is allowed across `apps/server/src/**` and `apps/server/testkit/**` by the policy
   (`contextKeyRenameRoots`); every other change to those files still needs the file in the touched
   list below. After a rebase, new upstream `"t3/..."` service tags are renamed the same way (`vp
   check` prints the expected `"kiteport/..."` key). Only `Context.Service` tags and the
   `apps/server/src/cli/config.ts` default env names were renamed; `Context.Reference` tags, some
   service middleware tags (e.g. `RpcMiddleware.Service`, `GraphQLMiddleware.Service`) and other
   `T3CODE_*` reads (e.g. `T3CODE_PROVIDER_COMMIT_BATCHING`) remain upstream. The policy regex
   `contextKeyRenameLine` is broader than the prose: under the rename roots it accepts any changed
   line containing `"t3/`, `"kiteport/`, `T3CODE_` or `KITEPORT_`, so keep rename-only lines clean.
5. **Add any newly touched upstream file to `docs/upstream-sync.md` and
   `scripts/kiteport/upstream-policy.json` in the same change**, or Kiteport CI's diff check fails.
6. `apps/server/src/provider/builtInDrivers.ts` keeps the upstream driver env-type union even though
   only `ClaudeCloudDriver` is registered; narrowing it breaks the registry hydration and CLI test
   types, and knip then flags the unregistered drivers' exports (see `knip.jsonc` ignores).
7. The upstream repo has ~8.5k branches. Fetch tags/branches sparingly
   (`git fetch upstream --no-tags tag <new-tag>`); a `--tags`/default fetch pulls ~2 GB. If the clone
   is shallow (`.git/shallow`), pushing fails with `remote: fatal: did not receive expected object
   …`; run `git fetch upstream --unshallow --no-tags` first.

## Owned files (ours; rebase keeps ours)

| Path                           | Purpose                                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`                    | Kiteport product README                                                                                                                            |
| `AGENTS.md`, `CLAUDE.md`       | Kiteport agent rules (`CLAUDE.md` is `@AGENTS.md`); replaces upstream AGENTS.md                                                                    |
| `LICENSE`                      | GPL-3.0 (Kiteport)                                                                                                                                 |
| `LICENSE-t3code`               | Upstream T3 Code MIT notice                                                                                                                        |
| `SECURITY.md`                  | Kiteport security policy (`security@kiteport.dev`)                                                                                                 |
| `docs/**`                      | Kiteport docs, decisions, research, fixtures; inherited `docs/user/*`, `docs/operations/*`, `docs/internals/*` still describe stock `t3`/port 3773 |
| `packages/claude-cloud/**`     | Claude Cloud protocol client, gateway, transport profiles, store                                                                                   |
| `apps/server/src/kiteport/**`  | Driver, query runner, runtime, browser login, CLI commands                                                                                         |
| `apps/web/src/kiteport/**`     | Web-client unofficial attribution component and branding tests                                                                                     |
| `scripts/kiteport/**`          | Sentinel/CI helpers: upstream diff check, compat probe, agent prompt, policy                                                                       |
| `scripts/kiteport-launcher/**` | npm launcher source and staging script                                                                                                             |
| `.github/workflows/**`         | Kiteport CI/release workflows plus inherited upstream workflows neutralised to manual `workflow_dispatch` only                                     |
| `.gitignore`                   | adds `tmp/`                                                                                                                                        |

## Touched upstream files (allowed; keep each patch minimal)

| Path                                                                                                | Why                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/package.json`                                                                          | name `kiteport`, bin `kiteport`, version `0.1.17-kiteport.0`, repository URL, GPL license, description, dep on `@kiteport/claude-cloud`                          |
| `apps/server/vite.config.ts`                                                                        | SEA executable file name `kiteport`                                                                                                                              |
| `apps/server/scripts/cli.ts`                                                                        | build-exe log message says `dist-exe/kiteport`                                                                                                                   |
| `apps/server/src/config.ts`                                                                         | default port 3774                                                                                                                                                |
| `apps/server/src/os-jank.ts`                                                                        | default home `~/.kiteport`                                                                                                                                       |
| `apps/server/src/orchestration-v2/ThreadImportService.ts`                                           | adds `writeImportedHistory` for cloud session imported history                                                                                                   |
| `apps/server/src/mcp/toolkits/project/tools.ts`, `apps/server/src/mcp/toolkits/project/handlers.ts` | registers the `t3_cloud_session_import` MCP tool                                                                                                                 |
| `packages/shared/src/t3McpToolPresentation.ts`                                                      | presentation entry for `t3_cloud_session_import`                                                                                                                 |
| `apps/server/src/cli/config.ts`                                                                     | env vars read `KITEPORT_*` instead of `T3CODE_*`                                                                                                                 |
| `apps/server/src/cli/up.ts`                                                                         | exports `readSetup`/`setUp` for `kiteport up`; KITEPORT_* service env                                                                                            |
| `apps/server/src/cli/service.ts`                                                                    | `KITEPORT_*` + `kiteport@version` output wording                                                                                                                 |
| `apps/server/src/cli/update.ts`                                                                     | Kiteport repo/binary/shim names and copy                                                                                                                         |
| `apps/server/src/cli/invocation.ts`                                                                 | launcher detection for the `kiteport` npm package/binary                                                                                                         |
| `apps/server/src/cli/browser.ts`, `apps/server/src/cli/uninstall.ts`                                | `KITEPORT_*` wording/env                                                                                                                                         |
| `apps/server/src/cli/browser.test.ts`                                                               | browser setup tests use `~/.kiteport` under sudo                                                                                                                 |
| `apps/server/src/bin.ts`                                                                            | process title `kiteport`                                                                                                                                         |
| `apps/server/src/binCli.ts`                                                                         | command name `kiteport`; adds `/up/login/logout/status/doctor/probe/cleanup` from Kiteport; removes upstream `up/status/doctor` entries from the tree            |
| `apps/server/src/cliVersion.ts`                                                                     | `kiteport v…` + unofficial disclaimer                                                                                                                            |
| `apps/server/src/cloud/bootService.ts`                                                              | service names: `kiteport.service`, `dev.kiteport.server`, `Kiteport` task dir, description, `KITEPORT_HOME` in units                                             |
| `apps/server/src/cloud/bootService.test.ts`                                                         | fixtures use `kiteport.service`, `dev.kiteport.server` and `kiteport-task.xml`                                                                                   |
| `apps/server/src/cloud/serviceLauncherClient.ts`                                                    | launcher/shim names use `kiteport`, `KITEPORT_INSTALL_BIN_DIR`                                                                                                   |
| `apps/server/src/cloud/serviceLauncherClient.test.ts`                                               | fixtures use `kiteport` runtime/launcher/shim names                                                                                                              |
| `apps/server/src/cloud/npmRelease.ts`                                                               | registry lookups use npm package `kiteport`, migration field `kiteport` (accepts `t3code`)                                                                       |
| `apps/server/src/cloud/pinnedRuntime.ts`                                                            | runtime executable `kiteport(.exe)`, launcher names, `KITEPORT_INSTALL_BIN_DIR`, Kiteport update wording                                                         |
| `apps/server/src/cloud/pinnedRuntime.test.ts`                                                       | fixtures use `kiteport` archive/executable/launcher names and `KITEPORT_INSTALL_BIN_DIR`                                                                         |
| `apps/server/src/cloud/selfUpdate.ts`                                                               | Kiteport update messages                                                                                                                                         |
| `apps/server/src/cloud/selfUpdate.test.ts`                                                          | fixtures use `kiteport` release/executable names and Kiteport update expectations                                                                                |
| `apps/server/src/usage/UsageService.test.ts`                                                        | Muse sessions path compared through its real path (macOS `/var` symlink)                                                                                         |
| `apps/server/src/cli/app.test.ts`                                                                   | unknown-command list avoids the added `kiteport login` command                                                                                                   |
| `apps/server/src/cli/update.test.ts`                                                                | fixtures use `kiteport` release/launcher names and `KITEPORT_RELEASE_BASE_URL`                                                                                   |
| `apps/server/src/cli/config.test.ts`                                                                | automatic port fixture uses Kiteport's 3774 default                                                                                                              |
| `apps/server/src/cloud/npmRelease.test.ts`                                                          | npm fixtures use `kiteport` package and migration manifest field                                                                                                 |
| `apps/server/src/environment/ServerEnvironment.test.ts`                                             | fixture uses the `kiteport` npm package/bin names                                                                                                                |
| `apps/server/src/environment/ServerEnvironmentLabel.test.ts`                                        | default label is Kiteport; hostname parsing uses `KITEPORT_LABEL=hostname`                                                                                       |
| `apps/server/src/cli/invocation.test.ts`                                                            | fixtures use the `kiteport` npm launcher/runtime names and env vars                                                                                              |
| `apps/server/src/cli/install.test.ts`                                                               | fixtures use `kiteport` runtime/package names and `KITEPORT_NPM_LAUNCHER_PATH`                                                                                   |
| `apps/server/src/binCli.test.ts`                                                                    | help assertion names the Kiteport command                                                                                                                        |
| `apps/server/src/provider/ProviderRegistry.test.ts`                                                 | skips the codex binaryPath probe because only ClaudeCloudDriver is registered                                                                                    |
| `apps/server/src/terminal/Manager.ts`                                                               | filters `KITEPORT_*` runtime env names from terminal sessions as well as `T3CODE_*`                                                                              |
| `apps/server/src/orchestration-v2/ProjectionStore.test.ts`                                          | accepts SQLite `COVERING INDEX` query plans in plan assertions                                                                                                   |
| `apps/server/src/serviceLauncher.ts`                                                                | runtime executable name `kiteport(.exe)`, unit program/launcher paths, `KITEPORT_HOME`                                                                           |
| `apps/server/src/serviceLauncher.test.ts`                                                           | fixtures use `kiteport` runtime/launcher paths and `kiteport_home`                                                                                               |
| `apps/server/src/environment/ServerEnvironmentLabel.ts`                                             | default label `Kiteport`; `KITEPORT_LABEL` (`hostname` opts into host label)                                                                                     |
| `apps/server/src/environment/ServerEnvironmentMachine.ts`                                           | `KITEPORT_MACHINE_KIND` override env name                                                                                                                        |
| `apps/server/src/provider/builtInDrivers.ts`                                                        | registers only `ClaudeCloudDriver`; keeps upstream env union types and UsageService readers                                                                      |
| `apps/web/index.html`                                                                               | title, splash screen and static note say Kiteport                                                                                                                |
| `apps/web/public/manifest.webmanifest`                                                              | web app manifest name is `Kiteport (Unofficial)`                                                                                                                 |
| `apps/web/src/branding.ts`                                                                          | default web name `Kiteport`; `APP_UNOFFICIAL_NOTE`                                                                                                               |
| `apps/web/src/branding.logic.ts`                                                                    | production web stage label is `Unofficial` instead of `Beta`                                                                                                     |
| `apps/web/src/components/sidebar/SidebarChrome.tsx`                                                 | Kiteport brand mark and unofficial note                                                                                                                          |
| `apps/web/src/components/ui/standalone-page.tsx`                                                    | Kiteport brand and unofficial note on standalone pages (pairing, errors, sign-in)                                                                                |
| `apps/web/src/components/onboarding/WelcomePage.tsx`                                                | unofficial note on the welcome page                                                                                                                              |
| `apps/web/src/components/chat/McpAppFrame.browser.test.tsx`                                         | expects the `Kiteport` server name from `APP_BASE_NAME`                                                                                                          |
| `apps/web/vite.config.ts`                                                                           | bootstrap title base name `Kiteport`                                                                                                                             |
| `packages/shared/src/cliRelease.ts`                                                                 | release repo `kiteport/kiteport`, `KITEPORT_RELEASE_BASE_URL`, archive name `kiteport-<version>-<platform>`, npm migration field `kiteport` (accepts `t3code`)   |
| `packages/shared/src/otelEnvironment.ts`, `packages/shared/src/otelEnvironment.test.ts`             | `KITEPORT_OTLP_*` env names                                                                                                                                      |
| `packages/shared/src/devHome.ts`                                                                    | comment mentions `KITEPORT_HOME`                                                                                                                                 |
| `scripts/build-cli-archive.ts`                                                                      | archive stem/executable name `kiteport`                                                                                                                          |
| `scripts/smoke-cli-archive.ts`                                                                      | executable name `kiteport`; `KITEPORT_HOME` and unofficial-disclaimer smoke checks                                                                               |
| `vite.config.ts`                                                                                    | exclude gitignored `tmp/` scratch trees from root test discovery                                                                                                 |
| `apps/server/src/cli/up.test.ts`, `apps/server/src/cli/uninstall.test.ts`                           | follow the renamed env vars/service strings                                                                                                                      |
| `apps/server/src/cli/**` (context keys only), `apps/server/src/**`, `apps/server/testkit/**`        | Effect `Context.Service` key rename `t3/...` → `kiteport/...` (allowed by policy; no other change)                                                               |
| `knip.jsonc`                                                                                        | knip ignores for unregistered drivers, `packages/claude-cloud` entry and `scripts/kiteport/{claim,compat-probe,export-brand-assets,upstream-status}.mjs` entries |
| `t3.json`                                                                                           | `iconPath` points at `docs/assets/brand/icon.svg`, the icon T3 Code shows for this project                                                                       |
| `apps/web/public/*.png`, `apps/web/public/favicon.ico`                                              | Kiteport icons from `scripts/kiteport/export-brand-assets.mjs`; upstream `icons:export` would undo them                                                          |
| `scripts/lib/brand-assets.ts`                                                                       | the server build bundles the `apps/web/public` icons, not the T3 Code blueprint set                                                                              |
| `pnpm-lock.yaml`                                                                                    | workspace dependency `@kiteport/claude-cloud`                                                                                                                    |

## Rebase checklist (next stable tag)

1. `git fetch upstream --no-tags tag <new-tag> && git rebase <new-tag>`
2. Resolve conflicts in the touched files above; re-run the Context key rename if upstream adds new
   `t3/...` keys (`node scripts/kiteport/check-upstream-diff.mjs v0.1.17` plus `vp check` point at
   the expected `kiteport/...` keys).
3. Update `baseTag` in `scripts/kiteport/upstream-policy.json`, this page, and the base version in
   `apps/server/package.json` (`<new-base>-kiteport.0`).
4. `vp i && vp check && vp run check:changed <new-tag>`, run `kiteport probe` and a real T3 thread
   smoke test (see `docs/t3-compatibility.md`).
5. Tag the release only after the real-client test passes.
6. `.github/workflows/**` is owned, so rebases keep our workflow files. New upstream workflows land
   active unless reduced to `workflow_dispatch` only (upstream jobs target Blacksmith runners, `t3`
   package filters and upstream secrets). Only Kiteport's `kiteport-*.yml` workflows run on push/PR
   by default; port an upstream workflow deliberately before giving it automatic triggers.
