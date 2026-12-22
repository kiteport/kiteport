# First build session — 2026-12-22

Kickoff execution on the agent host (`mac-agent-02`, macOS arm64, Node 26.15, real `t3` 0.1.17 on
port 3773 untouched, Claude Code CLI 2.1.354 logged in as a Max account).

## What was done

1. **Repo**: `main` reset onto upstream `v0.1.17` full history (was shallow — unshallowed first),
   standalone repo (no unrelated history), force-pushed; Kiteport commits on top. Historical brief
   and research committed under `docs/research/` with historical headers.
2. **Phase 0 (live protocol research)**:
   - CLI OAuth bearer (`user:sessions:claude_code`) drives `api.anthropic.com` directly.
   - **Headless create solved**: `POST /v1/sessions?beta=true` with `anthropic-beta:
     ccr-byoc-2025-07-29` and `{title, events: [], session_context: {sources, outcomes, model},
     environment_id}` creates an `anthropic_cloud` session. Verified the whole loop: create → send
     user event → poll ascending events → `result`. A Bash tool turn (`echo hello-kiteport`) ran
     end-to-end; a GitHub source (`kiteport/kiteport` branch) cloned in ~2 s and committed in the
     VM (push-back 403 without the Claude GitHub App).
   - **Controls**: `AskUserQuestion` arrives as a worker `control_request` (`subtype: can_use_tool`);
     answering with `control_response` allow + `updatedInput` (tool input + `answers`) resumes the
     turn. `interrupt` control request is acknowledged and produces a `result` in ~1.5 s.
   - `watch` SSE and `events/stream` open and emit frames; `sort_order=asc&cursor=<seq>` pages
     forward (verified); `environments-2025-11-01` lists cloud environments.
   - **Mobile-first verified live with iOS headers** (`anthropic-client-platform: ios`, app
     `com.anthropic.claude`, version `1.261218.19`, random `anthropic-device-id`): full loop works,
     session `origin` = `ios`, no attestation requested.
3. **`packages/claude-cloud`**: gateway (cap 4, spacing, single-flight, TTL cache, Retry-After +
   backoff, pause gate, request log), SQLite append-only event store with transactional gap-free
   cursors, client, transport profiles, SSE parser, fixtures + 29 tests, `kiteport probe` (12–14
   requests for a tiny turn, ~7 s).
4. **Server fork**:
   - Defaults: port 3774, `~/.kiteport`, label `Kiteport`, `KITEPORT_*` env names (renamed across
     `apps/server/src`; `T3CODE_*` no longer hijacks), service names `dev.kiteport.server` /
     `kiteport.service` / `Kiteport` task, binary/archive/asset names `kiteport`.
   - `ClaudeCloudDriver` (the only built-in driver, `claudeAgent`) reuses upstream's
     `ClaudeAdapter` through a `CloudQueryRunner` that speaks to a cloud session
     (`ClaudeAgentSdkQueryRunner` interface).
   - **Protocol-level E2E on a running Kiteport server** (from source, scratch home):
     `kiteport project add` → `thread start … --wait --json` returned
     `{"status":"completed","reply":"pong","error":null}`; `thread show` rendered the transcript;
     a second thread with `--worktree main --branch kiteport/e2e-test` pushed the branch, created a
     cloud session, cloned the repo, ran Bash and committed `hello.txt` in the VM.
   - CLI: `kiteport up | login | logout | status | doctor | probe | cleanup` added; `pair`, `serve`,
     `service`, `update`, `uninstall`, `connect` kept from upstream with Kiteport identity.
5. **Service/up flow**: `kiteport up --yes --no-browser --base-dir <scratch>` installed a real
   launchd service `dev.kiteport.server` (with a source-wrapper runtime in place of a published
   release), started the server on 3774, and `kiteport pair` printed the pairing URL, `t3code://pair`
   app link, token and QR. Scratch service was uninstalled afterwards; real `t3` on 3773 stayed up
   the whole time. `kiteport doctor` and `kiteport status` work.
6. **Release/update plumbing**: GitHub Actions CI (upstream diff policy + tests), release workflow
   (5 platform archives, SHA256SUMS, GitHub Release, npm trusted publishing), launcher source and
   staging script; upstream update code rewired to npm `kiteport` / `kiteport/kiteport` releases,
   version scheme `0.1.17-kiteport.0`; daily compatibility sentinel workflows + probe scripts + agent
   prompt (model `xiurouter/deepseek-v4.1-flash-1214-uncensored` or better, variant high).
7. **Docs**: README, architecture, claude-cloud-protocol, api-etiquette, mobile-transport,
   t3-compatibility, operations, upstream-sync, decisions 0001–0006, DATA, plan; illustrative hero
   SVG (image model unavailable at build time).

## Clean-up

- Test cloud sessions archived (`kiteport cleanup`: 2 of 2; probe and research sessions archived as
  they were created). Test branch `kiteport/e2e-test` deleted from `kiteport/kiteport`.
- Scratch data lives under gitignored `~/kiteport/tmp/` (kp-home, kp-home2, test-repo).

## Not done / next steps

- **Publish the first release** `v0.1.17-kiteport.0` (GitHub tag → release workflow; npm trusted
  publisher must be configured for `kiteport/kiteport` + `kiteport-release.yml`, or publish with a
  user-provided npm token) and verify the T3 app Update button against a staged newer release.
- **Real T3 Code desktop app verification** (app not installed on the agent host): pair via
  `t3code://pair`, confirm the provider snapshot UI, question card, Stop, diff/PR.
- **Local mirror sync**: fast-forward the T3 worktree after cloud pushes; test with a repo where
  the Claude GitHub App is installed (`kiteport/kiteport` lacks app access: push returns 403).
- **Browser-login auth**: exchange the claude.ai browser profile login for an API bearer (today the
  CLI OAuth login is required).
- Wire gateway pause/resume to connected T3 clients; `events/stream` as the default viewed-thread
  transport; usage-limit snapshot; WS RPC census with the real app; Android live verification;
  mobile IPA/APK static analysis (artifacts on NAS `data/kiteport/mobile-apps/`).
- Run the compatibility sentinel once with the OpenCode model secret configured.
