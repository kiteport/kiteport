# T3 Code compatibility

Kiteport is a T3 Code Environment built on upstream `v0.1.18`. The T3 wire protocol (HTTP endpoints

- WebSocket RPC with ~280 methods) is the upstream server's, so most capabilities come for free.
  This page records what was verified, what Kiteport maps to Claude Code Cloud, and what is honestly
  limited.

## Observed T3 flows (RPC census, 2026-12-22)

Driven against the Kiteport server from source (`node apps/server/src/bin.ts serve --port 3774
--base-dir <scratch>`) using T3's own CLI and HTTP endpoints:

| Flow                                        | Client calls observed                                                                                      | Result                                                                                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment discovery                       | `GET /.well-known/t3/environment`                                                                          | `label: "Kiteport"`, `serverVersion: "0.1.17-kiteport.0"`, `orchestrationProtocolVersion: 2`, `databaseMigration: 164`, upstream capability set            |
| Add project                                 | CLI `project add` → HTTP orchestration project mutate                                                      | Project registered                                                                                                                                         |
| New thread + first turn                     | CLI `thread start … --wait --json` (HTTP `/mcp` MCP tools: `t3_thread_launch`, then `t3_thread_wait`/poll) | `{"status":"completed","reply":"pong","error":null}`; provider `claudeAgent/claude-sonnet-5-5`                                                             |
| Transcript read                             | CLI `thread show`                                                                                          | `[user] Reply with exactly one word: pong` / `[assistant] pong`, status `completed`                                                                        |
| Second thread with worktree + GitHub source | `thread start --worktree main --branch kiteport/e2e-test`                                                  | Branch pushed, cloud session cloned `kiteport/kiteport`, Bash tool ran, `hello.txt` committed in the VM (push back failed without Claude GitHub App)       |
| Cloud session events ingested               | SQLite store                                                                                               | 19 events for turn 1; 35 events for turn 2 (env_manager_log, system init, assistant tool_use, user tool_result, result)                                    |
| Cloud subagent child thread                 | `thread start` prompt spawning a `general-purpose` Agent subagent that ran Bash                            | Child thread created with prompt, child Bash call/result and result `child-pong`; parent reply `done`                                                      |
| Attachments sent live                       | MCP `t3_thread_send_attachments` with a PNG image and `notes.txt`                                          | 2026-12-23: image became a base64 image block and the text file was inlined; the cloud assistant identified both the blue image and the file's secret word |

The core flow is now automated over WS-RPC and CLI by `scripts/kiteport/e2e.ts` (next section). The
real desktop app baseline was verified separately on 2026-12-23 (below); the full UI-path census is
tracked in issue #10.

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

## Real T3 Code desktop app verification (2026-12-23)

Driven in the official upstream `T3 Code (Beta)` 0.1.17 macOS arm64 desktop app on the agent host
against Kiteport from source (`node apps/server/src/bin.ts serve --port 3774 --base-dir <scratch>`,
`0.1.17-kiteport.0`), next to the existing background-service `t3` 0.1.17 server on 3773 (`~/.t3`).
The app ran in its documented remote-client mode (scratch `T3CODE_HOME`, Local environment off) so it
did not contend for `~/.t3`; both environments were added by pairing.

| Flow                           | How driven                                                                                                                                                                                                   | Result                                                                                                                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pairing via `t3code://pair`    | `kiteport pair` → `open "t3code://pair?pairingUrl=…"` → Confirm "Add the backend at http://127.0.0.1:3774?"                                                                                                  | Added; toast "Backend added"; environment labeled `Kiteport`, active/In use                                                                                                                                                                            |
| Pairing URL + code             | Settings → Environments → Add environment → Remote link, pasted a full pairing URL into Host (auto-filled host + code), Add environment                                                                      | Added the real `t3` environment separately as `Mac Agent 02`; same dialog accepts Kiteport's pairing URL + token                                                                                                                                       |
| Environment and provider state | Settings → Environments; Settings → Providers; new-thread model picker                                                                                                                                       | Label `Kiteport`; `claudeAgent` (`Claude`, `0.1.17-kiteport.0`) ready, authenticated as Claude Max, 14 bundled models; model picker provider toolbar lists only Claude. Settings → Providers also shows upstream's unconfigured Codex card             |
| New thread: text + tool stream | New thread in a GitHub-backed `kiteport/kiteport` clone: "First reply with exactly one short sentence: STARTED. Then use the Bash tool to run `sleep 8`. After it finishes reply with exactly: STREAM_DONE." | `STARTED.` appeared while the turn was still Working, then tool activity `Running · Wait 8 seconds`, then `STREAM_DONE.` before completion; expanded activity shows the Bash command/output. No token-level deltas (cloud events are message-complete) |
| `AskUserQuestion` card         | Follow-up asked the agent to `AskUserQuestion` "Which color do you prefer?" (Red / Blue); clicked Blue                                                                                                       | Question card under Input requested rendered the question and options; choosing Blue sent the answer and resumed the turn to `CHOSE_Blue` without another message                                                                                      |
| Stop                           | Follow-up ran `sleep 60` via Bash; clicked Stop generation after ~4 s                                                                                                                                        | Stopped in ~1 s: "You stopped after 6.7s", "Run interrupted", "Stopped by user"; no reply                                                                                                                                                              |
| Follow-up message              | Sent follow-ups in the same thread (after the answer, after Stop, and after a server restart)                                                                                                                | Worked and stayed in the same cloud session (one session per thread; no context handoff after the shadow-transcript fix below)                                                                                                                         |
| Kiteport server restart        | SIGTERM to the captured Kiteport PID, restarted with the same base dir and port 3774                                                                                                                         | App reconnected `Kiteport`, kept the open thread transcript, and a follow-up resumed the same cloud session. Real `t3` on 3773 stayed up with the same PID/start time and environment descriptor, shown separately as `Mac Agent 02`                   |

Bug found and fixed during verification: upstream's `ClaudeAdapter.resumeThread` preflight requires a
local Claude transcript file, so follow-ups and post-restart turns were opening a fresh cloud session
with a "Context handoff" notice and a `resume_failed` server warning. `CloudQueryRunner` now keeps a
minimal marker transcript per linked native session in `<home>/cloud/claude-config/projects/kiteport-cloud/`
and `ClaudeCloudDriver` points the adapter's `CLAUDE_CONFIG_DIR` there, so turns resume the linked
cloud session in place.

Amended 2026-12-25 (#72): the marker alone did not cover a restart, because the adapter had moved the
thread to the VM's own `session_id`. Since that fix the first message after a restart resumes in
place too. A thread last used by an older Kiteport hands off once more, then resumes.

Settings → Providers renders an unconfigured Codex card from the client's static provider catalog; that
is an accepted limit of the upstream client.

## Upgrade from 1.1.2 to 1.2.0 (T3 Code 0.1.18, 2026-12-27)

On macOS arm64, without the desktop app: the released 1.1.2 ran under its own service launcher on a
scratch home, and a WS-RPC client added a project, started a thread and got a reply. Then
`server.updateServer` moved it to a locally built 1.2.0 archive, as the app's Update button does.

- The update took about 7 seconds, 3.5 of them for the switch. The new server ran database migrations
  165 to 185, and `PRAGMA quick_check` was ok.
- Environment id, pairing token, project and thread stayed. The next message continued the same cloud
  session: Claude knew a word from before the update, and no second session was created.
- Telemetry was off after the update.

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

`thread start --wait` does not count as a connected T3 client, so with no app open Claude traffic
stays paused and the command waits forever. Keep an app connected to the scratch server, or use
`e2e.ts`, which holds its own WebSocket.

`kiteport probe` (`node ~/kiteport/apps/server/src/bin.ts probe`) is the faster live API smoke. The
environment descriptor is at `http://127.0.0.1:3774/.well-known/t3/environment`.

## Capability matrix

| Capability                                         | Status  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment descriptor / protocol v2               | works   | Stable `environmentId` in `<home>/userdata/environment-id`, label `Kiteport`; shown as `Kiteport` in the real T3 Code desktop app (2026-12-23)                                                                                                                                                                                                                                                                                                                                                                       |
| Pairing URL + code + `t3code://pair` + QR          | works   | `kiteport pair`; localhost and LAN. Desktop app verified with the `t3code://pair` link and with pasted pairing URL + code; QR printed but not scanned                                                                                                                                                                                                                                                                                                                                                                |
| Provider snapshot: Claude Code ready               | works   | `claudeAgent` driver; authenticated e-mail/plan from the Claude login; only provider registered. Desktop app shows Claude ready/authenticated with 14 models; the model picker lists only Claude. Settings → Providers also shows an unconfigured Codex card, an accepted limit of the upstream client                                                                                                                                                                                                               |
| Models                                             | works   | Claude model catalog from T3 Code's live manifest (bundled copy when offline) served to the picker; cloud sessions create with the selected model; 14 models listed in the desktop app picker                                                                                                                                                                                                                                                                                                                        |
| New thread → cloud VM                              | works   | `POST /v1/sessions` per thread (or resumed mapping); verified end-to-end in the desktop app                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Settle ↔ archive in Claude                         | works   | Verified live 2026-12-25 over WS-RPC against `GET /v1/code/sessions/{id}`: settle (by hand or automatic) archives the cloud session; un-settle, pin or a new message unarchives it, and the message continues the same conversation. T3 archive/delete leave the cloud session alone                                                                                                                                                                                                                                 |
| Streaming transcript (text, thinking, tools)       | works   | Cloud `stream-json` events → upstream `ClaudeAdapter`; no token-level deltas (events are message-complete). Desktop app verified assistant text while Working, then tool activity, then a second text block                                                                                                                                                                                                                                                                                                          |
| Attachments & images                               | partial | Images gif/jpeg/png/webp sent as base64 image blocks; text/source files and large pasted text inlined as text blocks (512 KiB/file, 1 MiB/message, truncated with notice); office docs use their extracted-text sidecar. PDFs (`document` blocks are ignored by the cloud worker), binary/unknown files degrade to an explicit prompt note. Host-local attachment paths are not readable in the VM. Live-verified 2026-12-23 (PNG image + `notes.txt` in one turn)                                                   |
| Secrets (`/secret`, pasted keys, `request_secret`) | off     | Kiteport does not offer them, in no app and to no agent: T3 Code keeps such a value on the host, where the cloud VM cannot read it. A pasted key is ordinary message text. Give Claude a secret through the variables of its cloud environment                                                                                                                                                                                                                                                                       |
| Tool calls & results                               | works   | Verified Bash tool_use/tool_result at the API level and expanded Bash command/output in the desktop app                                                                                                                                                                                                                                                                                                                                                                                                              |
| MCP tools / callbacks                              | partial | Cloud sessions run cloud-provided MCP tools (e.g. `claude-artifacts`, `claude-code-remote`) in model turns; `mcp_status`, `mcp_reconnect`, `mcp_read_resource`, `list_permission_rules` and best-effort `mcp_call` go through control requests. The cloud events API rejects `mcp_call` for cloud-provided tools (`400 direct_execution_not_accepted`), so dynamic tool callbacks / MCP Apps actions are declared off (`supportsDynamicToolCallbacks: false`). Injecting T3's MCP server into the VM is out of scope |
| Approvals / AskUserQuestion                        | works   | Worker `control_request` → T3 runtime request → `control_response`. Desktop app verified an `AskUserQuestion` card; choosing an option answered it and resumed the turn (`CHOSE_Blue`)                                                                                                                                                                                                                                                                                                                               |
| Stop                                               | works   | `control_request interrupt` verified; adapter `interrupt` calls it. Desktop app Stop generation interrupted a running Bash tool in ~1 s ("Run interrupted · Stopped by user")                                                                                                                                                                                                                                                                                                                                        |
| Steer / queued messages                            | works   | User events posted while running queue into the turn; follow-up turns verified in the desktop app including resuming the same cloud session after Stop and server restart                                                                                                                                                                                                                                                                                                                                            |
| Messages sent from claude.ai or a Claude app       | works   | Show with their own text, in both session scopes. Verified live 2026-12-26 with a second API client: idle, two in a row, and one Claude read during a running tool                                                                                                                                                                                                                                                                                                                                                   |
| Server restart / reconnect                         | works   | Desktop app reconnected the restarted Kiteport server and reattached the open thread; real `t3` on 3773 stayed untouched as a separate environment. A reply to a claude.ai message or a background wake whose run was still queued shows in a new run after the restart (automated test, 2026-12-27)                                                                                                                                                                                                                 |
| Thread title auto-generation                       | works   | Verified live 2026-12-25: the thread's own cloud session writes the title a few seconds after its first turn starts. **Regenerate title** asks only a session whose VM is still connected (about 5 minutes after its last activity) and never starts or unarchives one. Titles set by hand are kept. The Claude apps keep the title the session was created with. T3's text generation model and title instructions do not apply; commit messages and branch names stay unsupported                                  |
| Model switch in session                            | partial | `set_model` control request sent; effort via `apply_flag_settings` (best effort; cloud behavior may vary)                                                                                                                                                                                                                                                                                                                                                                                                            |
| Permission / interaction modes                     | partial | New sessions get `set_permission_mode`; cloud auto-approval of ordinary tools means T3 "supervised" prompts mainly appear for `AskUserQuestion`                                                                                                                                                                                                                                                                                                                                                                      |
| Subagents                                          | partial | Verified live: cloud Agent subagents become T3 child threads with prompt, delegated tool calls/results, model (frames or `tool_use_result.resolvedModel`) and final result. Launch tool-use and model lookups read the stored cloud event log (no local transcript files), so transcript-only effort/workflow fields stay empty; child threads are read-only (no stop/fork/wait)                                                                                                                                     |
| Diffs / changed files / checkpoints                | works   | Checkpoints are local git refs in the thread worktree. When a turn ends, the commits the VM pushed are fast-forwarded into a clean worktree before T3 takes the turn's checkpoint, so they show in that turn's diff. Verified live 2026-12-27. Needs the Claude GitHub App on the repository. A worktree with local edits or commits of its own is left alone and the server log says why; see [ADR 0005](./decisions/0005-repo-source-and-mirror.md)                                                                |
| Conversation rollback / fork                       | partial | Declared limited: `canRollbackThread: false`, provider rollback off; fork opens a fresh cloud session                                                                                                                                                                                                                                                                                                                                                                                                                |
| Pull request from T3                               | works   | T3's **Create PR** opens a PR from the synced thread branch; verified live 2026-12-27. The title is the first commit's subject and the body lists the commits, unless a text generator is set up in T3                                                                                                                                                                                                                                                                                                               |
| Machine load (CPU, memory, disk)                   | partial | Shows a fresh cloud VM (4 vCPU, 16 GB, 30 GB, idle), not the host and not the thread's live usage, which no known Claude API reports; no pressure warnings                                                                                                                                                                                                                                                                                                                                                           |
| Terminal                                           | partial | Upstream terminal runs on the host machine, not in the cloud VM                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Preview / browser                                  | partial | Host-local preview; cloud VM dev servers are not reachable                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Import existing cloud sessions                     | works   | `kiteport import [session-id] [--project …]` (picks from `GET /v1/code/sessions` when given no id) or MCP tool `t3_cloud_session_import`. Maps cloud events to a run-less T3 transcript (user/assistant/thinking/tool calls and results), links the cloud session in SQLite and continues the same cloud session on the next turn. Idempotent; archived, missing and non-cloud sessions fail with clear errors; history is cached in SQLite so reopening does not refetch it                                         |
| Open in Claude                                     | works   | Session URL `https://claude.ai/code/session_<id>` / returned `session_url` printed by `kiteport probe` and stored in session metadata                                                                                                                                                                                                                                                                                                                                                                                |
| Usage limits                                       | works   | 5-hour/weekly windows from newest stored `rate_limit_event`; metadata refresh TTL 60 s; `probeFailed` unavailable until observed                                                                                                                                                                                                                                                                                                                                                                                     |
| Usage page tokens and cost                         | works   | Cloud session turns, from stored `result` events, with the cost Claude Code reports; no API requests. Local history is left to t3, so its totals do not change. Kiteport does not fetch a price table, so only models with a price override on this server get a split by input/cache/output and cache savings, and a model Claude Code has no price for counts as unpriced                                                                                                                                          |
| T3 Connect                                         | works   | `kiteport up` links through T3's relay. Verified 2026-12-27: the desktop app (macOS) and the iOS app connected without a pairing code, a message from the iPhone got its reply, and the link survived a service restart (#18). Releases up to 1.1.2 were built without it. Details and limits: [operations](./operations.md#t3-connect)                                                                                                                                                                              |
| Self-update (app Update button)                    | partial | Own npm `kiteport` lookup + upstream launcher self-update with Kiteport release repo/asset names; verified 2026-12-23 in the real T3 Code (Beta) 0.1.17 app: Update everything called `server.getNpmRelease`, staged a local `0.1.18-kiteport.0` release via `server.updateServer`, the Kiteport service restarted on it and the app reconnected. The app only offers a release when it has its own update and its Local environment is off (issue #48, decision 0006); `kiteport update` always works               |

## Settings / persisted design

- Documented config env vars are `KITEPORT_*`; the defaults in `apps/server/src/cli/config.ts` read
  `KITEPORT_*` (some upstream feature flags, e.g. `T3CODE_PROVIDER_COMMIT_BATCHING`, keep their
  `T3CODE_*` names).
- Provider config uses the upstream `ClaudeSettings` schema (existing settings stay valid).
- Service unit names: `dev.kiteport.server` (launchd), `kiteport.service` (systemd), `kiteport-<domain>-<user>`
  (Windows task), with `KITEPORT_HOME` and `KITEPORT_*` in `service.env`.

## Not supported / declared off

- Local Claude Code CLI, Codex and other upstream providers (catalog entries exist in code but only
  `ClaudeCloudDriver` is registered; the provider picker shows Claude only).
- Cloud-session conversation rollback/fork from the provider side.
- Direct MCP tool callbacks (`callMcpTool` / MCP Apps actions): the cloud events API rejects
  `mcp_call` with `400 direct_execution_not_accepted` for the cloud-provided MCP servers; cloud
  turns can still call those MCP tools themselves, and `mcp_status` works.
- T3's own MCP server and user MCP config injection into the cloud VM; transcript-only subagent
  details such as effort.
- Reading/writing `~/.t3` or requiring the `t3` CLI/package.
