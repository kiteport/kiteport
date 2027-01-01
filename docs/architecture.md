# Kiteport architecture

Kiteport is an independent **T3 Code Environment** that hosts **Claude Code Cloud** sessions: every
T3 thread maps to its own Claude Code cloud session on a fresh Anthropic-managed VM. It is built as
a small Kiteport layer on top of a pinned upstream T3 Code stable tag (`v0.1.18`), so the T3 Code
desktop, web and mobile apps see a normal environment (HTTP + WebSocket RPC, pairing, orchestration
v2, checkpoints and PRs).

```text
┌───────────────┐   T3 environment protocol    ┌──────────────────────────┐   Claude Cloud API   ┌─────────────────────┐
│ T3 Code app   │ ◄──────────────────────────► │ kiteport :3774           │ ◄──────────────────► │ Claude Code cloud   │
│ (desktop/web/ │   pairing, RPC, streams      │ ClaudeCloudDriver        │   sessions, events   │ VM per thread       │
│  mobile)      │                              │ CloudQueryRunner         │   watch/stream SSE   │ (Anthropic-managed) │
└───────────────┘                              │ @kiteport/claude-cloud   │                      └─────────────────────┘
                                               │ ~/.kiteport (SQLite)     │
                                               └──────────────────────────┘
```

## Components

### `packages/claude-cloud` (@kiteport/claude-cloud)

Plain TypeScript (no Effect) protocol client reused by the server, the CLI and compatibility
scripts.

- **Transport profiles** (`transport.ts`): `cli-oauth` (default for `auto`), `ios`, `android`.
  Each profile owns one consistent client identity (headers, user agent, emulated version). Never
  mix cookies/headers between profiles.
- **Gateway** (`gateway.ts`): the single owner of every Claude API request: at most 4 concurrent
  requests, minimum spacing between request starts, single-flight for identical GETs, GET caches
  with TTLs, `Retry-After`/exponential backoff with jitter, a pause gate, and a request-log ring
  buffer + stats. An `onRequest` hook persists a bounded request log for `kiteport status --api-stats`.
- **Store** (`store.ts`): SQLite (`node:sqlite`, `<home>/cloud/state.sqlite`) with an append-only
  event log keyed by `(session_id, sequence_num)` plus per-session cursors, metadata cache and
  native-session ↔ cloud-session links. Cursor advancement happens in the same transaction and only
  across a gap-free prefix; gaps trigger reconciliation.
- **Client** (`client.ts`): environments, sessions (create via `POST /v1/sessions?beta=true`),
  events (ascending cursor), user messages, control requests/responses, interrupt, archive/rename,
  presence, watch and per-session event SSE feeds (typed `client_event` consumption with
  `Last-Event-ID` reconnect), poll profiles (`polite` default) and account status.

### `apps/server/src/kiteport/` (server integration)

- **`CloudRuntime.ts`**: one runtime per home: store at `<home>/cloud/state.sqlite`, gateway,
  request log at `<home>/cloud/requests.log`, cloud environment selection
  (`KITEPORT_ENVIRONMENT_ID`, stored `default-environment-id`, or the first active environment),
  and the polite usage-limit cache (`cloudUsageLimits.ts`) seeded from events/session metadata.
- **`ClientConnectionCoordinator.ts`**: counts connected T3 WebSocket clients from `ws.ts` and
  pauses/resumes the gateway at zero clients (logged transitions; no secrets); CLI runtimes stay
  unpaused.
- **`OwnedSessionFollow.ts`** and **`ThreadRefreshSignals.ts`**: the `KITEPORT_SESSION_SCOPE=owned`
  policy. The first tells `CloudQueryRunner` when an open session has nothing running and needs no
  requests; the second carries thread-open and window-focus signals from `ws.ts` that refresh it.
- **`CloudQueryRunner.ts`**: implements the `ClaudeAgentSdkQueryRunner` interface of upstream's
  `ClaudeAdapter` with a cloud session instead of a local `claude` child process. On `open` it
  resolves/creates the cloud session (persisted link), pushes the thread's GitHub branch when
  needed, and prefers the per-session `/events/stream` SSE with an adaptive polling fallback.
  Cloud `stream-json` payloads are already SDK
  messages, so the upstream 18k-line `ClaudeAdapter` mapping (messages, thinking, tools, subagents,
  usage, results) is reused unchanged. Worker `control_request`s (`can_use_tool`, including
  `AskUserQuestion`) are answered through `options.canUseTool` → `control_response`; `interrupt`,
  `set_model`, `set_permission_mode`, `apply_flag_settings`, `stop_task` map to cloud control requests.
  MCP status/reconnect/read-resource/permission-rule controls (and best-effort `mcp_call`) use the
  same request/response control channel; subagent launch/model lookups read the stored cloud event
  log instead of local transcripts. Cloud limitations (`supportsDynamicToolCallbacks: false`, no
  rollback/fork-from-turn, checkpoint rollback off) stay declared on the loaded adapter and session.
  `CloudAttachments.ts` maps T3 attachments into cloud content blocks (base64 images, inlined text
  files with truncation notes, PDF/binary degradation) because the cloud VM cannot read the host's
  attachment paths.
- **`LocalMirrorSync.ts`**: at the end of a turn, fast-forwards the thread's worktree to the commits
  the VM pushed. It never changes local work: see
  [ADR 0005](./decisions/0005-repo-source-and-mirror.md) for when it skips and why it moves one
  commit at a time.
- **`CloudTextGeneration.ts`**: wraps T3's text generation so that **Create PR** works without a text
  model; the title and body then come from the branch's commits.
- **`OutsideMessages.ts`**: a prompt sent to the cloud session by claude.ai, a Claude app or another
  Kiteport shows its own text in the thread. T3 did not start that turn, so `ClaudeAdapter` treats it
  as a wake, like a finished background task. `CloudQueryRunner` stores the uuid of every message it
  sends, and an import those of its history (`shown_prompts`). It holds any other prompt until the
  worker names it in `user_message_uuids`, and hands it over right before that frame. Named by
  `init`, it opens a run of its own; named by a later `status`, Claude read it during the running
  turn and it shows there. A prompt Claude has not read yet does not show, and only its text does,
  not its attachments. Unlike other wakes, the run that answers it does not take over the start time
  of the run before it: "Working for" counts from its own start.
- **`StoredReplies.ts`** and **`StoredReplyRuns.ts`**: a reply that T3 did not ask for (to an outside
  prompt, or a background wake) survives a restart while its run is queued. `ClaudeAdapter` keeps
  such a reply only in memory, and T3's recovery cancels the run. The event store therefore lists each
  one in `unshown_replies` from the moment its `init` is stored, with the message of the run that is
  to show it, until that run has ended. At startup, `StoredReplyRuns` removes the ones T3 is done with:
  their run ended by itself or by Stop, or the thread has items with the ids of their frames. The
  cancels of T3's recovery are told apart by their command id, `command:runtime-reconcile:`. What is
  left gets a new wake run, and `ClaudeAdapter` takes the frames from the store when that run starts,
  ahead of anything that arrived since. A reply that Claude had not finished goes on in that run; it
  ends when Claude starts another turn, or after two minutes without a frame. A run is queued mostly while the checkpoint of the run before
  it is captured. A reply Claude gives while T3's own run is active shows in that run.
- **`ClaudeCloudDriver.ts`**: `claudeAgent` driver registration (the only built-in driver). Its
  snapshot reports Claude Code ready/authenticated with the Claude model catalog, an honest message
  when not logged in, and cached Claude plan usage windows when observed.
  The provider version is a recorded cloud Claude Code version (`CLOUD_CLAUDE_CODE_VERSION`), not
  Kiteport's, because T3 rates it against `model-manifest.json` and warns when it is unsupported.
  Capabilities: steering, interrupt, resume and queued messages on; conversation rollback/fork
  limited. Models come from upstream's `ModelManifest` service, which fetches T3 Code's published
  `model-manifest.json`, so new Claude models appear without a Kiteport release. The bundled copy is
  used only offline or when the "provider update checks" setting is off.
- **`KiteportUsage.ts`**: replaces the upstream usage scan with one built from the `result` events in
  the cloud event store, so the Usage page counts cloud sessions without any API request. Each turn
  counts once: a turn is a result `uuid`, and its tokens come from `model_usage_since_last_result`
  because `modelUsage` is a running total (see `claude-cloud-protocol.md`). Costs are the ones Claude
  Code reports, unless this server has a price override for the model; a model Claude Code has no
  price for counts as unpriced. The agent history on this machine is never read: it belongs to local tools and T3
  Code's own server, and reporting it from Kiteport too doubled the Usage page whenever the two
  servers had saved different hostnames. The usage source is named after the event store
  (`usage-source-id` in its `kv` table), not the machine, so clients cannot merge it with a local
  `~/.claude`. Two Kiteport homes that both imported one cloud session each count it. Upstream's
  `UsageService` stays in the tree, unused.
- **`CloudHostResources.ts`**: replaces upstream's `HostResources` sampling, so the CPU, memory and
  disk that T3 Code shows, its pressure warnings, its load balancing and the `machine` field of
  `t3_environment_read` do not depend on the machine Kiteport runs on. It reports a fresh, idle cloud
  VM (4 vCPU, 16 GB, 60 GB), which is what the next thread gets. Anthropic documents 30 GB of disk, but
  a VM checked on 2027-01-01 had about 60 GB free (and 15 GiB of RAM in total). The values are
  constants: no known Claude API reports the load of a running VM. T3 Code therefore no longer
  warns when this machine, which still holds `~/.kiteport` and the local worktrees, runs out of disk.
  The Diagnostics page still shows the Kiteport server's own processes.
  Do not inflate the numbers to win load balancing: T3 Code shows them as the thread's own machine and
  agents compare them, and its score ignores disk and the absolute amount of memory anyway.
- **`browserLogin.ts`**: Playwright persistent-profile login window (`<home>/browser`) for
  claude.ai/code, followed by the Claude Code OAuth PKCE authorization in the same browser session;
  saves the browser-derived grant to `<home>/oauth.json` (0600) for `kiteport login`/`up`.
- **`CloudSessionImport.ts`**: imports an existing Claude Code cloud session (by id or from
  `GET /v1/code/sessions`) as a T3 thread with its user/assistant/thinking/tool transcript. The
  cloud id is linked in SQLite, history is ingested so reopening does not refetch it, the resume
  transcript marker is written, and re-import returns the existing thread. T3 never frees a deleted
  thread's id, so an import after a delete takes the next fixed id (`import:claudeAgent:<session>`,
  then `:2`, `:3`). Exposed through the `t3_cloud_session_import` MCP tool.
- **`CloudSettleArchive.ts`** and **`CloudSessionArchiver.ts`**: settling (by hand or
  automatically), archiving or deleting a T3 thread archives its Claude cloud session. The session is
  unarchived once the thread is none of the three: un-settling, pinning, unarchiving or messaging it
  does that, but unarchiving a thread that is still settled does not. Delete archives instead of
  deleting, so it can be undone in Claude. The wanted state is stored in `archive_requests` until
  Claude confirms it, so it survives restarts and time with no T3 client connected.
  `CloudQueryRunner.open()` unarchives first because Claude answers `409` to a message for an archived session. A session still running in
  Claude is archived once it is idle; deleting its thread does not interrupt it. A recorded request
  can be stale, so the thread's live state decides what is sent, also when a new or imported session
  is linked: the thread may have closed while Claude created the session, and an archive for the
  previous thread of an imported session may be on its way.
- **`CloudThreadTitles.ts`** and **`CloudSessionTitles.ts`**: a thread's title comes from its own cloud
  session, not from T3's text generation model. Upstream's `ThreadTitleRegenerationService` uses
  `CloudThreadTitles` when it is provided. `CloudQueryRunner` registers each open session once its
  worker is up; a new thread waits for that, and a thread whose session T3 has closed is asked
  directly if its VM is still connected. The events of a direct request are not stored, so messages
  sent from a Claude app still reach the transcript on the next turn.
- **`cli.ts`**: `kiteport up | login | logout | status | doctor | import | probe | cleanup`; other
  commands (`pair`, `serve`, `service`, `update`, `uninstall`, `connect`) are the upstream CLI
  commands with Kiteport defaults and branding.

### Upstream fork surface

Kiteport changes as little upstream code as possible. Owned files vs touched upstream files are
listed in [upstream-sync.md](./upstream-sync.md) and enforced by
`scripts/kiteport/check-upstream-diff.mjs`.

## Thread lifecycle

1. The user sends a message in T3 Code. Orchestration opens the provider session → `ClaudeCloudDriver`'s
   lazy adapter → `CloudQueryRunner.open()`.
2. The native session UUID is looked up in the SQLite links; if missing, a cloud session is created
   with `POST /v1/sessions` for the selected cloud environment and model, with the checkout's GitHub
   branch as source when available (the branch is pushed first when it exists only locally).
3. `offer()` posts the user message as a stream-json `user` event (`POST /v1/code/sessions/{id}/events`).
4. The runner opens `/events/stream` from the SQLite cursor, appends live `client_event` envelopes
   to the log (reconciling gaps from the start when needed) and emits SDK-message payloads into the
   adapter stream. If the stream is rejected, does not answer within 10 s or closes, it falls back to
   ascending event polling after its cursor and retries the stream with backoff. Poll cadence adapts
   to state: running ~2 s, requires_action ~2.5 s, idle-open ~10 s, settled idle ~60 s (`polite` profile;
   `balanced`/`fast` tighten these). It also writes a minimal marker transcript per linked native
   session under
   `<home>/cloud/claude-config/projects/kiteport-cloud/` and points the cloud adapter's
   `CLAUDE_CONFIG_DIR` there: upstream's `ClaudeAdapter.resumeThread` preflight rejects a native
   session with no local transcript, which would otherwise open a fresh cloud session with a context
   handoff on every follow-up or post-restart turn. The adapter sees the native id T3 opened as
   every message's `session_id`, never the VM's own: it would move the thread to that id, which has
   no marker and no turns, and the first message after a restart would hand off the context.
5. A worker `control_request` is handed to `ClaudeAdapter`'s `canUseTool`; the UI shows a T3
   approval or question card, and the answer is posted back as a `control_response`.
6. When a `result` arrives, `LocalMirrorSync` fetches the session's branch and fast-forwards the
   worktree. Only then is the `result` handed on, because T3 takes the turn's checkpoint right after it.
7. Stop → `control_request {subtype:"interrupt"}`; the worker acknowledges and emits a `result`.
8. On session close the stream/poller stops; the cloud session remains on Anthropic's side and is
   reattached by native id on the next turn or after a server restart.
9. Settling, archiving or deleting the thread archives the cloud session in Claude. Reopening a settled
   or archived thread unarchives it, and the next turn continues the same conversation.

## Coexistence and data

|                   | T3 Code (`t3`)                                  | Kiteport                                                                          |
| ----------------- | ----------------------------------------------- | --------------------------------------------------------------------------------- |
| Port              | 3773                                            | 3774 (`KITEPORT_PORT`)                                                            |
| Home              | `~/.t3`                                         | `~/.kiteport` (`KITEPORT_HOME`)                                                   |
| Service           | `com.t3tools.t3code.service` / `t3code.service` | `dev.kiteport.server` / `kiteport.service`                                        |
| Env vars          | `T3CODE_*`                                      | `KITEPORT_*`                                                                      |
| Environment label | machine name                                    | `Kiteport · a VM per thread` (`KITEPORT_LABEL=hostname` opts into the host label) |

Kiteport never reads or writes `~/.t3` and ignores `T3CODE_*` for its own defaults. T3 Connect
works through the upstream cloud code and T3's relay, with the public identifiers from
`.env.example` baked into release builds, once you turn it on in `kiteport up`
([operations](./operations.md#t3-connect)).
