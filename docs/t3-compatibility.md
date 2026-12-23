# T3 Code compatibility

Kiteport is a T3 Code Environment built on upstream `v0.1.17`. The T3 wire protocol (HTTP endpoints

- WebSocket RPC with ~280 methods) is the upstream server's, so most capabilities come for free.
  This page records what was verified, what Kiteport maps to Claude Code Cloud, and what is honestly
  limited.

## Observed T3 flows (RPC census, 2026-12-22)

Driven against the Kiteport server from source (`node apps/server/src/bin.ts serve --port 3774
--base-dir <scratch>`) using T3's own CLI and HTTP endpoints:

| Flow                                        | Client calls observed                                                                                      | Result                                                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment discovery                       | `GET /.well-known/t3/environment`                                                                          | `label: "Kiteport"`, `serverVersion: "0.1.17-kiteport.0"`, `orchestrationProtocolVersion: 2`, `databaseMigration: 164`, upstream capability set      |
| Add project                                 | CLI `project add` → HTTP orchestration project mutate                                                      | Project registered                                                                                                                                   |
| New thread + first turn                     | CLI `thread start … --wait --json` (HTTP `/mcp` MCP tools: `t3_thread_launch`, then `t3_thread_wait`/poll) | `{"status":"completed","reply":"pong","error":null}`; provider `claudeAgent/claude-sonnet-5-5`                                                       |
| Transcript read                             | CLI `thread show`                                                                                          | `[user] Reply with exactly one word: pong` / `[assistant] pong`, status `completed`                                                                  |
| Second thread with worktree + GitHub source | `thread start --worktree main --branch kiteport/e2e-test`                                                  | Branch pushed, cloud session cloned `kiteport/kiteport`, Bash tool ran, `hello.txt` committed in the VM (push back failed without Claude GitHub App) |
| Cloud session events ingested               | SQLite store                                                                                               | 19 events for turn 1; 35 events for turn 2 (env_manager_log, system init, assistant tool_use, user tool_result, result)                              |

The core flow is now automated over WS-RPC and CLI by `scripts/kiteport/e2e.ts` (next section); the
real desktop app run and its full UI-path census remain tracked in issue #2.

## Automated WS-RPC/CLI E2E and RPC census (2026-12-23)

`node scripts/kiteport/e2e.ts` starts the server from source on a scratch `--base-dir` outside the
repo, creates a scratch git repository, mints a one-time pairing token with `kiteport pair`, exchanges
it for a bearer token, connects to `/ws` with a short-lived RPC ticket, and drives the normal flow
over WS-RPC: server config snapshot, probe, server lifecycle, shell snapshot, project create,
thread launch with the prompt `Reply with exactly one word: pong`, and thread subscription until the
reply `pong` is committed. It verifies the transcript both from the WS thread events and with
`kiteport thread show --json`, then archives the cloud session with `kiteport cleanup`. It exits
non-zero on failure, kills only the server PID it started, and removes its scratch dir (unless
`--keep`). Output never includes tokens; the server log tail on failure is redacted. Bounded cost:
one tiny cloud turn, a 120 s turn timeout and a 240 s overall deadline. Set `KITEPORT_E2E_MODEL` to
override the model slug (defaults to `claude-sonnet-5-5` when advertised, else the first non-legacy
model).

In Kiteport CI (`.github/workflows/kiteport-ci.yml`) the step runs when
`KITEPORT_CLAUDE_ACCESS_TOKEN` (and optional `KITEPORT_CLAUDE_ORG_UUID`) is configured; without the
secret it prints a clear skipped line and exits 0.

WS-RPC methods/subscriptions actually used by that normal flow (7 distinct):

| Kind         | Method / subscription           | Purpose                                                                |
| ------------ | ------------------------------- | ---------------------------------------------------------------------- |
| Subscription | `subscribeServerConfig`         | Server config snapshot: environment, auth, providers and model catalog |
| Request      | `server.probe`                  | Connection liveness/clock probe                                        |
| Subscription | `subscribeServerLifecycle`      | Welcome/ready lifecycle                                                |
| Subscription | `orchestration.subscribeShell`  | Project/thread shell snapshot and live project update                  |
| Request      | `projects.mutate`               | Add the scratch project (`project.create`)                             |
| Request      | `orchestration.launchThread`    | Create the thread and send the initial prompt                          |
| Subscription | `orchestration.subscribeThread` | Thread snapshot and run/message events until completion                |

CLI/HTTP path in the same harness (not WS-RPC): `GET /.well-known/t3/environment`, `pair` mint,
`POST /oauth/token`, `POST /api/auth/websocket-ticket/rpc`, `thread show --json` (MCP read) and
`cleanup` (cloud archive).

**Count vs from-scratch reopen trigger:** 7 distinct WS-RPC methods/subscriptions (3 requests, 4
subscriptions) are used by the core normal flow (environment discovery, project add, new thread,
prompt, transcript). That is well below the `≤ ~25–35` RPC reopen threshold in
[decisions/0001-fork-and-standalone-repo.md](./decisions/0001-fork-and-standalone-repo.md). The count
is scoped to these recorded flows and does not include optional panels/features (terminal, preview,
Git/PR/diff, approvals, mobile, settings), so the reopen trigger is not met on this evidence.

## Protocol-level E2E without the app

Automated:

```sh
node scripts/kiteport/e2e.ts            # WS-RPC + CLI flow; skips clearly without Claude credentials
node scripts/kiteport/e2e.ts --keep     # keep the scratch base dir and server log for debugging
```

Run live runs under the `claude-live` claim
(`node scripts/kiteport/claim.mjs claude-live -- node scripts/kiteport/e2e.ts`).

Manual fallback: run the server from source against a scratch home **outside this git repo** (a home
inside the repo logs `Threads without a project are off...` and disables no-project/scratch threads
with `ScratchUnavailableError`), then drive it with T3's own CLI (Node 26 runs the `.ts` entry
directly; `vp i` must have been run once):

```sh
mkdir -p /tmp/kp-scratch/project && cd /tmp/kp-scratch/project && git init -q -b main && echo "# test" > README.md && git add . && git -c user.email=a@b.c -c user.name=t commit -qm init
node ~/kiteport/apps/server/src/bin.ts serve --port 3774 --base-dir /tmp/kp-scratch/home --no-browser &   # capture this PID; do not kill by pattern
node ~/kiteport/apps/server/src/bin.ts project add /tmp/kp-scratch/project --base-dir /tmp/kp-scratch/home
node ~/kiteport/apps/server/src/bin.ts thread start /tmp/kp-scratch/project "Reply with exactly one word: pong" \
  --provider claudeAgent --model claude-sonnet-5-5 --wait --json --base-dir /tmp/kp-scratch/home
# -> {"threadId":"…","status":"completed","reply":"pong","error":null}
node ~/kiteport/apps/server/src/bin.ts thread show <threadId> --base-dir /tmp/kp-scratch/home
node ~/kiteport/apps/server/src/bin.ts cleanup --base-dir /tmp/kp-scratch/home   # archives Kiteport-created cloud sessions
```

`kiteport probe` (`node ~/kiteport/apps/server/src/bin.ts probe`) is the faster live API smoke. The
environment descriptor is at `http://127.0.0.1:3774/.well-known/t3/environment`.

## Capability matrix

| Capability                                   | Status             | Notes                                                                                                                                                                                                        |
| -------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Environment descriptor / protocol v2         | works              | Stable `environmentId` in `<home>/userdata/environment-id`, label `Kiteport`                                                                                                                                 |
| Pairing URL + code + `t3code://pair` + QR    | works              | `kiteport pair`; localhost and LAN; T3 Connect via `--connect` (upstream cloud link)                                                                                                                         |
| Provider snapshot: Claude Code ready         | works              | `claudeAgent` driver; authenticated e-mail/plan from the Claude login; only provider registered                                                                                                              |
| Models                                       | works              | Bundled Claude model catalog (opus/sonnet/haiku/fable slugs) served to the picker; cloud sessions create with the selected model                                                                             |
| New thread → cloud VM                        | works              | `POST /v1/sessions` per thread (or resumed mapping)                                                                                                                                                          |
| Streaming transcript (text, thinking, tools) | works              | Cloud `stream-json` events → upstream `ClaudeAdapter`; no token-level deltas (events are message-complete)                                                                                                   |
| Tool calls & results                         | works              | Verified Bash tool_use/tool_result                                                                                                                                                                           |
| Approvals / AskUserQuestion                  | works              | Worker `control_request` → T3 runtime request → `control_response` (verified live at the API level; T3 wiring uses `canUseTool`/`onUserDialog`)                                                              |
| Stop                                         | works              | `control_request interrupt` verified; adapter `interrupt` calls it                                                                                                                                           |
| Steer / queued messages                      | works              | User events posted while running queue into the turn                                                                                                                                                         |
| Model switch in session                      | partial            | `set_model` control request sent; effort via `apply_flag_settings` (best effort; cloud behavior may vary)                                                                                                    |
| Permission / interaction modes               | partial            | New sessions get `set_permission_mode`; cloud auto-approval of ordinary tools means T3 "supervised" prompts mainly appear for `AskUserQuestion`                                                              |
| Subagents                                    | partial            | Cloud events with `parent_tool_use_id`/`agent_id` flow through `ClaudeAdapter`; local transcript lookups return null                                                                                         |
| Diffs / changed files / checkpoints          | partial            | Checkpoints are local git refs in the thread worktree. Local mirror sync after a turn (fast-forward from origin) is not yet implemented; cloud commits only reach GitHub when the Claude GitHub App can push |
| Conversation rollback / fork                 | partial            | Declared limited: `canRollbackThread: false`, provider rollback off; fork opens a fresh cloud session                                                                                                        |
| Pull request from T3                         | partial            | Works from the local mirror branch when local git has the commits; depends on cloud→local sync above                                                                                                         |
| Terminal                                     | partial            | Upstream terminal runs on the host machine, not in the cloud VM                                                                                                                                              |
| Preview / browser                            | partial            | Host-local preview; cloud VM dev servers are not reachable                                                                                                                                                   |
| Import existing cloud sessions               | partial            | Any cloud session can be linked by mapping its id in SQLite; no UI importer yet                                                                                                                              |
| Open in Claude                               | works              | Session URL `https://claude.ai/code/session_<id>` / returned `session_url` printed by `kiteport probe` and stored in session metadata                                                                        |
| Usage limits                                 | partial            | `rate_limit_event` and session `rate_limit_info` reach events/metadata; provider usage-limits snapshot is not populated yet                                                                                  |
| T3 Connect                                   | unverified         | Upstream cloud code kept; public relay identifiers from `.env.example`; `--connect` path reused but never exercised end-to-end (#18)                                                                         |
| Self-update (app Update button)              | works in code path | Own npm `kiteport` lookup + upstream launcher self-update with Kiteport release repo/asset names; needs a published release to test end-to-end                                                               |

## Settings / persisted design

- Documented config env vars are `KITEPORT_*`; the defaults in `apps/server/src/cli/config.ts` read
  `KITEPORT_*` (some upstream feature flags, e.g. `T3CODE_PROVIDER_COMMIT_BATCHING`, keep their
  `T3CODE_*` names).
- Provider config uses the upstream `ClaudeSettings` schema (existing settings stay valid).
- Service unit names: `dev.kiteport.server` (launchd), `kiteport.service` (systemd), `Kiteport`
  task family (Windows), with `KITEPORT_HOME` and `KITEPORT_*` in `service.env`.

## Not supported / declared off

- Local Claude Code CLI, Codex and other upstream providers (catalog entries exist in code but only
  `ClaudeCloudDriver` is registered; the provider picker shows Claude only).
- Cloud-session conversation rollback/fork from the provider side.
- Reading/writing `~/.t3` or requiring the `t3` CLI/package (one upstream exception under sudo in
  `kiteport browser setup`, issue #19).
