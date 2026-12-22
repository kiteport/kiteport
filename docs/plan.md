# Kiteport implementation plan

> Status: living document. Started as the kickoff plan (2026-12-22); updated at the end of the first
> build session.

Kiteport is an independent T3 Code **Environment** that hosts **Claude Code Cloud** sessions: every
T3 thread maps to a cloud session on its own Anthropic VM. See [architecture.md](./architecture.md)
and [decisions/](./decisions/).

## Milestones

### Phase 0 — Empirical protocol research (mostly done)

- [x] Repo bootstrapped: `main` reset onto upstream `v0.1.17` (full history) + kiteport commits, `upstream` remote, pushed.
- [x] `docs/research/` historical artifacts committed.
- [x] CLI OAuth probe: list/get cloud sessions, environments (`environments-2025-11-01`), ascending events cursor.
- [x] **Headless create solved**: `POST /v1/sessions?beta=true` (`ccr-byoc-2025-07-29`) creates an `anthropic_cloud` session; send via `/v1/code/sessions/{id}/events`; `result` arrives.
- [x] **Controls solved live**: AskUserQuestion `control_request` → `control_response` allow with `updatedInput.answers`; `interrupt` control request stops the turn (~1.5 s); `watch` SSE and `events/stream` open; archiving works.
- [x] **Mobile-first verified live (iOS headers)**: full loop (re-verified with the headers derived from the 1.261218.19 IPA); session origin `ios`; no attestation.
- [x] GitHub source clone works (`sources: [{type:"git_repository", url, revision:"refs/heads/<branch>"}]`); VM push-back needs the Claude GitHub App (observed 403).
- [x] **iOS IPA static analysis** (1.261218.19): derived client headers, endpoints, streaming, auth, attestation, deep links → `docs/mobile-transport.md`; artifacts on NAS/tmp; profile tightened.
- [ ] Browser-profile HAR of website endpoints (login-only today), Android live verification + APK static analysis (→ NAS), iOS live traffic capture comparison.
- [ ] RPC census with a WS logger + the real desktop app; optional `claude` CLI shim spike.

### Phase 1 — `claude-cloud` client library + `kiteport probe`

- [x] Typed client: environments, sessions, events (cursor/high-water), send, controls, archive, rename, tags, presence, SSE watch/stream.
- [x] Gateway: single-flight, TTL caches, concurrency cap, spacing, Retry-After/backoff, pause gate, request log, stats.
- [x] SQLite append-only event store with transactional gap-free cursors and reconciliation.
- [x] Transport profiles: `auto` (→ `ios`), `ios`, `android`, `web`, `cli-oauth`.
- [x] `kiteport probe`: live smoke run (12–14 requests, ~7 s) + request counts; 33 unit/fixture tests; golden shape fixtures.
- [ ] Wire the gateway pause gate to connected T3 clients in the server (coordinator).

### Phase 2 — Server fork + Claude Cloud driver, end-to-end in the T3 Code app

- [x] Defaults: port 3774, `~/.kiteport`, label `Kiteport`, `KITEPORT_*` env vars only.
- [x] `ClaudeCloudDriver` registered as `claudeAgent` only; snapshot ready/authenticated + bundled models.
- [x] `CloudQueryRunner` over upstream `ClaudeAdapter`: start/resume cloud session, stream events as SDK messages, send/steer, approvals/questions, interrupt, model/mode/effort controls.
- [x] Protocol-level E2E on a live server: `kiteport project add` + `thread start … --wait --json` → `{"status":"completed","reply":"pong"}`; transcript via `thread show`; second turn with worktree/GitHub source cloned the repo and ran Bash.
- [x] Coexistence check: real `t3` on 3773 stays healthy while Kiteport runs on 3774 with its own home.
- [ ] Real T3 Code **desktop app** verification (the app is not installed on the agent host): add via pairing, provider UI, full workflow.
- [ ] Automated WS-RPC E2E harness in CI.

### Phase 3 — Feature completeness

- [x] Approvals/questions & stop at API level, wired through `canUseTool`/`onUserDialog`.
- [x] Parallel threads (each native thread → own cloud session), thread titles, model choice at session start.
- [ ] Diff/checkpoint/PR flow end-to-end: local mirror fast-forward after cloud push (needs Claude GitHub App on the repo), verify in T3 diff.
- [ ] Import existing cloud sessions UI, usage-limit snapshot, attachments/images, subagent child threads polish, web-client branding.
- [ ] `KITEPORT_SESSION_SCOPE=owned` policy (reserved seam only).

### Phase 4 — Packaging, service, README, auto-update

- [x] `kiteport up` (login check, environment picker, service install, waits for server, prints pairing URL + app link + QR) — verified against a scratch home with a source-wrapper runtime.
- [x] `kiteport pair/login/logout/status/doctor/probe/cleanup` + upstream `serve/service/update/uninstall/connect`.
- [x] Service identity: `dev.kiteport.server` (launchd verified), `kiteport.service`, `Kiteport` task.
- [x] GitHub Actions: CI (upstream diff policy + tests), release (5 platform archives, SHA256SUMS, release, npm trusted publishing), compatibility sentinel.
- [x] Launcher source + staging script; upstream pinned-runtime/update code rebranded to `kiteport`.
- [ ] **Publish the first release** `v0.1.17-kiteport.0` (needs `vp pack` exe build in CI + npm trusted publisher/token) and test the real Update button.
- [x] Final README with disclaimer, quickstart, commands, compatibility matrix, coexistence, config, FAQ.

### Phase 5 — Compatibility sentinel + docs

- [x] Daily workflow: upstream stable-tag watcher (+ rebase PR / conflict issue / compat agent step) and Claude probe (+ mobile version check).
- [x] Docs: architecture, claude-cloud-protocol, t3-compatibility, api-etiquette, mobile-transport, upstream-sync, operations, decisions, DATA.
- [ ] Run the sentinel once with a `deepseek-v4.1-flash-1214-uncensored` or better model at high effort (needs the OpenCode secret; override with repo variable `KITEPORT_COMPAT_MODEL`).
