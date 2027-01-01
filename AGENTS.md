# Kiteport

Kiteport is an independent T3 Code Environment (built on T3 Code `v0.1.18`) that runs every T3 thread in its own Claude Code cloud VM on Anthropic's infrastructure. It is unofficial, not affiliated with T3 Tools, Inc. or Anthropic.

## Commands

- Install: `curl -fsSL https://vite.plus | bash`, then `export PATH="$HOME/.local/share/vite-plus/bin:$PATH"` and `vp i`.
- Claude Cloud client tests: `cd packages/claude-cloud && vp test run --config ../../vite.config.ts --dir .`
- Lint/format/type check changed files: `node scripts/lint-staged.ts <paths>` (plain `vp check`/`vp lint` can fail with `Unknown plugin: effecttsgo`). Before pushing run `vp env exec --node 26.15.1 vp run check:changed v0.1.18 --compact` (the Node version `package.json` pins; with another one, query plan tests fail). `--compact` cuts a failing step to 40 lines, so drop it to see every failure. Pre-commit runs `vp fmt` + lint-staged on **staged** content; `oxlint-disable` directives must be used and combined on one line; no em dashes in product copy.
- Upstream policy check: `node scripts/kiteport/check-upstream-diff.mjs v0.1.18` (also Kiteport CI).
- Live Claude smoke: `node apps/server/src/bin.ts probe [--json]` (creates, streams and archives one tiny cloud session; needs a Claude login).
- Protocol-level E2E without the desktop app: see "Protocol-level E2E without the app" in `docs/t3-compatibility.md`.
- Run the server from source: `node apps/server/src/bin.ts serve --port 3774 --base-dir <scratch dir outside this repo> --no-browser`.

## Rules

- Port 3774, home `~/.kiteport`, label `Kiteport · a VM per thread`, prefix `KITEPORT_*`; never read/write `~/.t3` (only exception: what 1.1.2 left on SSH device hosts, `docs/operations.md`) and never require the `t3` CLI/package. Coexistence with a real t3 on 3773 is required.
- Keep the Claude API polite: every request goes through `ClaudeCloudGateway`; respect the budgets and `polite` poll profile in `docs/api-etiquette.md`.
- **Clean-room:** the repo and its entire git history hold only our code, notes, redacted API fixtures and derived facts — never IPA/APK binaries, decompiler dumps, extracted bundles, large string extracts, raw HARs or third-party images. Study artifacts go to gitignored `tmp/` or NAS `data/kiteport/mobile-apps/` (see `docs/clean-room-audit.md`, `docs/DATA.md`). Audit history before pushing; if an artifact slips in, strip it, rewrite history and force-push with lease.
- Never log or commit tokens, cookies, pairing codes or browser-profile contents. Credentials live in the OS keychain and `~/.kiteport` (see `docs/operations.md`).
- Compatibility agents run `deepseek-v4.1-flash-1214-uncensored` or a newer DeepSeek checkpoint at high effort (T3 Code scheduled task model/variant); never write just "DeepSeek V4.1 Flash".
- Keep upstream diffs small: Kiteport code lives in owned files; any upstream file you touch must be added to `docs/upstream-sync.md` and `scripts/kiteport/upstream-policy.json` in the same change.
- Kiteport has its own semver (`version` in `apps/server/package.json`), independent of T3 Code's; `t3codeBase` beside it is the T3 base. Use `t3codeBase` wherever upstream code means the T3 Code version.
- `apps/server/package.json` name `kiteport` sets Effect Context key namespaces (`"kiteport/..."`, not `"t3/..."`); upstream `t3/...` keys arriving in a T3 Code bump must be renamed (rename-only lines are allowed by policy).
- Conventional commit titles (`feat(ios): ...`). Do not edit `docs/research/*` historical artifacts except to add marked amendments.
- Never kill processes by name/pattern; kill only a PID you captured or own.

## Read when relevant

- Before changing the Claude client, gateway, polling, budgets or auth: read `docs/claude-cloud-protocol.md`, `docs/api-etiquette.md`, `docs/mobile-transport.md`, `docs/decisions/0002-claude-cloud-transport-and-auth.md`.
- Before changing the server driver, query runner, thread lifecycle or upstream files: read `docs/architecture.md`, `docs/t3-compatibility.md`, `docs/upstream-sync.md`, `docs/decisions/0001-fork-and-standalone-repo.md`, `docs/decisions/0003-create-session-and-adapter.md`.
- Before working on mobile app facts, emulation headers or study artifacts: read `docs/mobile-transport.md`, `docs/clean-room-audit.md`, `docs/DATA.md`, `docs/decisions/2026-12-22-ios-client-header-profile.md`.
- Before release, service, update or GitHub Actions work: read `docs/operations.md`, `docs/decisions/0006-packaging-updates-and-identity.md`.
- Before touching the compatibility sentinel: read `docs/operations.md` ("T3 Code compatibility sentinel"), `scripts/kiteport/compat-agent-prompt.md`, `scripts/kiteport/compat-probe.mjs`, `scripts/kiteport/upstream-status.mjs`.

## Working in parallel

- Run `vp i` in each fresh worktree. Unit tests need no dev server, ports or `~/.kiteport` state; if you run a server or stateful CLI (`probe`, `cleanup`, `status`) pass a scratch `--base-dir` outside the repo so parallel agents do not share `~/.kiteport/cloud/state.sqlite`, and use an unused port.
- Take turns with `node scripts/kiteport/claim.mjs <name> -- <command>` (locks live in `~/.kiteport/locks`, shared across worktrees; waits, records its owner and clears stale locks). Wrap anything that sends live requests to the Claude account (`probe`, live E2E, mobile transport checks) as `claude-live` (1 slot), the full `vp env exec --node 26.15.1 vp run check:changed v0.1.18 --compact` as `check-changed` (2 slots), and anything using the single desktop app as `desktop-app` (1 slot). `node scripts/kiteport/claim.mjs status` lists holders.
- Leave issues labelled `needs-decision` or `needs-user` until the user clears them. New work you find becomes an issue, not a TODO in a doc.
- When you learn something that would save the next agent real time and the code does not show it, add it to the doc for that area in the same change.
