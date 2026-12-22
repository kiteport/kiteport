# Kiteport implementation plan

> Status: living document. It started as the kickoff plan (2026-12-22) and is updated as phases land.

Kiteport is an independent T3 Code **Environment** that hosts **Claude Code Cloud** sessions: every
T3 thread maps to a cloud session on its own Anthropic VM. The architecture is a pinned fork of
upstream T3 Code (`v0.1.17` at kickoff) with a small, centralized Kiteport layer. See
[architecture.md](./architecture.md) and [decisions/](./decisions/).

## Milestones

### Phase 0 — Empirical protocol research (2026-12-22)

- [x] Repo bootstrapped: `main` reset onto upstream `v0.1.17` + kiteport commits, `upstream` remote.
- [x] `docs/research/` historical artifacts committed.
- [x] CLI OAuth probe: list/get cloud sessions, events, environments via `api.anthropic.com`.
- [ ] Browser profile capture (claude.ai/code HAR, create session, answer card, stop, Changes/PR).
- [ ] Mobile-first transport research: iOS/Android app metadata, IPA/APK download, endpoint/headers.
- [ ] Cheap de-risking: rebase simulation, RPC census, remote-workspace trace, optional CLI shim spike.
- [ ] `docs/claude-cloud-protocol.md` + redacted fixtures.

### Phase 1 — `claude-cloud` client library + `kiteport probe`

- [ ] Typed client: environments, sessions, events (cursor/high-water), send, controls, archive.
- [ ] Gateway: single-flight, TTL caches, concurrency caps, Retry-After/backoff, request log, budgets.
- [ ] SQLite append-only event store with transactional cursors and gap reconciliation.
- [ ] Transport profiles: `auto` (mobile-first), `ios`, `android`, `web`, `cli-oauth`.
- [ ] `kiteport probe` end-to-end smoke flow with request counts; fixture tests.

### Phase 2 — Server fork + Claude Cloud driver, end-to-end in the T3 Code app

- [ ] Defaults: port 3774, `~/.kiteport`, label `Kiteport`, `KITEPORT_*` env vars only.
- [ ] `ClaudeCloudDriver` registered as `claudeAgent` only; snapshot ready + models, honest caps.
- [ ] Adapter: start cloud session, send/steer, event mapping, usage, resume/reattach.
- [ ] Real-client verification: pair, add environment, create project + thread, prompt to completion.
- [ ] Automated protocol-level E2E (Effect RPC client over WS).

### Phase 3 — Feature completeness

- [ ] Approvals/questions, Stop/steer/queue, models/effort/modes, attachments/images.
- [ ] Diffs + checkpoints + changed files + PR via local mirror worktree.
- [ ] Restart/resume/reattach, parallel threads, titles, errors, usage limits.
- [ ] Import existing cloud sessions, "Open in Claude" links, project ↔ repo mapping.
- [ ] Persistence/reconciliation on reconnect, polite-gateway budgets, `kiteport status --api-stats`.

### Phase 4 — Packaging, service, README, auto-update

- [ ] `kiteport up` onboarding, `pair` URLs/QR, background service (launchd, systemd, Windows best-effort).
- [ ] GitHub Actions release pipeline (all platforms), npm trusted publishing, launcher `bin/kiteport.mjs`.
- [ ] Own `NpmRelease` + `ServerSelfUpdate`; Update button tested in the real app.
- [ ] Coexistence test with real `t3` on 3773; final README.

### Phase 5 — Compatibility sentinel + docs

- [ ] Upstream watcher workflow (DeepSeek V4.1 Flash, high effort) → rebase PR/issue.
- [ ] Claude web/mobile probe workflow (same model/effort) → drift report/PR.
- [ ] Docs complete: architecture, protocol, t3-compatibility, api-etiquette, mobile-transport,
      upstream-sync, operations, decisions.
