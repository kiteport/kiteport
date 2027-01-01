# Claude API etiquette (request budget)

Kiteport treats Anthropic's undocumented Claude API as a shared, fragile resource. Every request
goes through one `ClaudeCloudGateway` (`packages/claude-cloud/src/gateway.ts`).

## Gateway rules (implemented and unit-tested)

| Rule                                                           | Implementation                                                             | Test                                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Global concurrency cap (default 4)                             | `maxConcurrent` semaphore in `ClaudeCloudGateway`                          | `test/gateway.test.ts` "caps concurrency"                                                          |
| Minimum spacing between request starts (120 ms)                | serialized spacing chain                                                   | code + budget tests below                                                                          |
| Identical GETs coalesce                                        | single-flight map                                                          | "single-flights identical GETs"                                                                    |
| GET caches with TTLs                                           | 10 min environments, 15 s session list, 3 s session detail                 | "serves GETs from TTL cache and refetches after expiry"                                            |
| `429`/`5xx` honour `Retry-After`, exponential backoff + jitter | `backoff()` (capped 60 s), GETs only (POSTs opt-in, never after a `2xx`)   | "honours Retry-After on 429 and retries", "gives up after the retry budget"                        |
| Pause gate when no T3 clients are connected                    | `pause()`/`resume()`; requests wait; `ignorePause` for CLI diagnostics     | "pauses all requests until resumed", stream/retry pause tests                                      |
| Pause coordinator: zero T3 WebSocket clients pauses traffic    | `ClientConnectionCoordinator` wired to `ws.ts`; logs transitions           | `ClientConnectionCoordinator.test.ts`, `ApiBudget.test.ts`                                         |
| A request attempt that is not fully answered ends after 30 s   | `timeoutMs` runs until the whole body is read; a timeout is not retried    | "fails a request whose body stalls within the timeout and frees its slot"                          |
| A stream request that is not accepted fails after 10 s         | `STREAM_CONNECT_TIMEOUT_MS` in `openStream()`; an open stream has no limit | "fails and logs a stream request that gets no response headers", "never cuts a stream that opened" |
| A request aborted before it starts is not sent or logged       | `rawFetch()` checks the signal once it has the login token                 | "a request aborted before it is sent"                                                              |
| Every request logged                                           | ring buffer (500) + bounded JSONL at `<home>/cloud/requests.log`           | `kiteport status --api-stats`                                                                      |
| Append-only event log, no history refetch                      | SQLite `(session_id, sequence_num)` rows, transactional gap-free cursor    | `test/store.test.ts`, `test/client.test.ts`                                                        |
| Persistent request state across restarts                       | cursors + links in `~/.kiteport/cloud/state.sqlite`                        | "persists to disk across opens"                                                                    |

## Poll profiles (`KITEPORT_POLL_PROFILE`, default `polite`)

| State of the viewed thread                                       | polite | balanced | fast  |
| ---------------------------------------------------------------- | ------ | -------- | ----- |
| `worker_status == running`                                       | 2.0 s  | 1.5 s    | 1.0 s |
| `worker_status == requires_action`                               | 2.5 s  | 2.0 s    | 1.5 s |
| idle but open                                                    | 10 s   | 6 s      | 4 s   |
| idle and settled (a `result` arrived, nothing pending)           | 60 s   | 30 s     | 15 s  |
| session list fallback poll (only while T3 clients are connected) | 60 s   | 45 s     | 30 s  |
| presence heartbeat while viewing                                 | 20 s   | 20 s     | 15 s  |
| watch SSE feed                                                   | on     | on       | on    |

`pollIntervalMs()` in `client.ts` implements the idle/running polling intervals (asserted in
`test/client.test.ts`). While a thread is open `CloudQueryRunner` prefers the per-session event
SSE (`GET /v1/code/sessions/{id}/events/stream?from_sequence_num=<sqlite cursor>`, with
`Last-Event-ID` on reconnect and `client_event` envelopes persisted through the store). SSE
reconnects after close or retryable errors use `from_sequence_num` + `Last-Event-ID` and exponential
backoff (1 s base, capped 30 s in the client). If the stream is rejected, is not accepted within
10 s, or ends, the runner polls once immediately, follows the adaptive poll table above, and retries
the stream with a 5 s base backoff doubling to 60 s. The runner does not poll while a stream request
connects, so a stream that keeps hanging delays new messages by up to 10 s per retry. An error
response whose body stalls keeps its status and `Retry-After` when the timeout ends the read, so a
GET that got a `429` or `5xx` is still retried, each attempt with its own timeout. The
list-fallback, presence-heartbeat and watch rows are client capabilities; the server currently runs
only the per-open-thread stream/poller (no account list/watch polls yet), and the pause coordinator
holds every request at the gateway while zero clients are connected.

## Budget targets

Counting every request including heartbeats and retries (targets; the pause coordinator is wired,
while account-wide watch/list machinery is still a client capability):

| Situation                                       | Budget            | How it is met                                                                                                                                                                |
| ----------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No T3 client connected                          | **~0 req/min**    | coordinator pauses the gateway at zero T3 clients; list fallback, watch reconnect, presence and event polls/streams wait                                                     |
| Clients connected, nobody viewing a thread      | **≤ 1–2 req/min** | one account-wide watch SSE (`GET /v1/code/sessions/watch`) or a single 60 s list poll; no per-thread polling                                                                 |
| Viewing an idle thread                          | **≤ ~12 req/min** | live stream: 1 connection request, no polls; if SSE unavailable: fallback polls per 10 s (6/min) + presence heartbeat (3/min) + stream retries; settled 60 s polls are lower |
| Viewing a running thread                        | **≤ ~40 req/min** | live stream: 1 request per connection/turn, no polls; if SSE unavailable: fallback polls per 2 s (30/min) + presence heartbeat (3/min) + retries/sends/controls ≈ 37/min     |
| Viewing thread with live SSE (`events/stream`)  | **~1 req/turn**   | the stream replaces per-thread polling while open; reconnects reuse the SQLite cursor and `Last-Event-ID` with backoff                                                       |
| Idle thread with `KITEPORT_SESSION_SCOPE=owned` | **0 req/min**     | the stream or poller stops 10 s after the run ends; each refresh costs 1 request (up to 5 while the stream is rejected)                                                      |

`apps/server/src/kiteport/ApiBudget.test.ts` asserts the no-client, clients-idle, viewing-idle and
viewing-running profiles against the coordinator, client and gateway, counting every attempt
(list/watch, presence heartbeats, sends/controls and a retry inside the budget). It also runs one
idle and one unviewed running thread through the real query runner in both session scopes, with the
event stream open, rejected and left without an answer.

## Behaviour in this build

- **Lists** (client capability; the server does not call them yet) come from
  `GET /v1/code/sessions?statuses=active&limit=100` (cursor pagination, deduped) and the `watch` SSE
  feed (`resume_token` from the list; reconnect with jittered backoff, re-list on `410`).
  `GET /v1/sessions` is never used for lists.
- **Viewed thread only**: the `CloudQueryRunner` opens one `/events/stream` SSE connection per open
  provider session, starting at the persisted SQLite cursor (`from_sequence_num`, `Last-Event-ID`)
  and persisting live `client_event` envelopes through the store. When the stream is rejected, does
  not answer or closes, the runner falls back to the adaptive event poller and retries the stream
  with backoff; both stop on close.
  Multiple viewers of a T3 thread share that single stream/poller.
- **Cursor**: every streamed or polled event is appended to SQLite with the same gap-free cursor
  rules; duplicate replay after reconnect is ignored, a sequence gap leaves the cursor before the
  gap, is recorded, and triggers one `reconcileEvents` walk from the start of the session.
- **Send path**: optimistic local echo is handled by T3's orchestration; the user event `uuid` makes
  retries idempotent (`duplicate: true` acks).
- **Settle, archive and delete**: each costs 2 requests (a status read, then the archive) and
  reopening the thread costs 1. Failed or postponed requests retry after 1 min, doubling to 1 h.
  Nothing is sent while no T3 client is connected or when nothing is pending.
- **Worktree sync**: the fetch at the end of a turn goes to GitHub, not to Claude. A session that an
  older version stored without its branch costs 1 status read, once.
- **Thread titles**: a new thread costs 1 request (`generate_session_title`), sent once its session's
  worker is up; the answer arrives on the open event stream. Regenerating costs the same while T3 has
  the session open (plus one stream connection in `owned` scope when it is idle), and 3 (a status
  read, the request, one stream connection) when T3 has closed it. A
  session that is archived or has no running VM is not asked, an unanswered request is not repeated,
  and a generated title is not sent back to Claude as a rename. A request gives up after 30 s, retries
  included. While the event stream is down it polls for the reply every 5 s, not the 1 s used for
  other controls, so a new thread stays within the running budget (asserted in
  `CloudQueryRunner.test.ts`).
- **Caches**: environments 10 min, model catalog from T3 Code's live manifest on GitHub (no Claude
  request; read at startup, hourly and when the picker opens), account/login state read locally,
  session detail 3 s, session list 15 s. Usage-limit windows come from the local event store and
  live pollers; session-metadata re-reads are limited to one per 60 s (a user refresh skips the
  TTL), so opening or refreshing the snapshot never hammers the API.
- **`shared` scope (default)**: an open thread is followed until its provider session closes, so
  another Kiteport instance or claude.ai using the same session shows up live.
- **`owned` scope (`KITEPORT_SESSION_SCOPE=owned`)**: for an account that only Kiteport uses. Same
  stream, poller, cursor and gap reconcile, but an open session that has nothing running makes no
  requests:
  - A run is followed to its `result`, and past it while `background_tasks_changed` lists live
    tasks, whether or not anyone views the thread. The stream or poller stops 10 s after the last
    event; a stream that is still connecting is left to open or time out. That window catches a
    message queued behind the run and the turn that a finished background task starts.
  - A send, a control request, opening the thread, focusing a T3 window that shows it, or
    reconnecting refreshes it from the SQLite cursor through the same path (`ThreadRefreshSignals`
    carries open and focus from `ws.ts`). A refresh that fails is retried, not dropped.
  - No account list or watch runs in the background. Neither scope has one today; one added later
    must stay off here.
  - The pause gate still wins: with no T3 client connected an active run is not followed either, and
    the next connection catches up.
  - Changes made on claude.ai, and turns Claude starts by itself later (`ScheduleWakeup`, cron), show
    up on the next refresh. A thread whose provider session has closed catches up on its next
    message, as in `shared`.
- **Pause when no T3 clients connected**: the server's `ClientConnectionCoordinator`
  (`apps/server/src/kiteport/ClientConnectionCoordinator.ts`) counts connected T3 WebSocket clients
  in `ws.ts`. When the server runtime attaches its gateway (`enableClientPauseGate()` in
  `ClaudeCloudDriver`), zero clients pause the gateway and the first client resumes it; the last
  disconnect pauses again. `CloudQueryRunner` aborts an open stream and skips its stream/poll loop
  while paused, waking on coordinator transitions. Pause/resume transitions are logged with the
  client count and state only (no tokens, cookies or session ids). Aborting a stream closes its
  connection at once instead of at the next keepalive. CLI commands use an unpaused
  runtime, so diagnostics still work with no T3 client connected. The `events/stream` client path is
  covered by the same gateway pause gate (`openStream` waits for resume).

## Request-count evidence from live probes

`kiteport probe` (one tiny cloud session: create, one user message, stream to `result`, archive)
recorded **12–14 requests** in ~7 s across live runs: one run made 14 requests in 6.9 s
(`environments.list=1, sessions.create=1, events.send=1, events.list=9, sessions.archive=1,
sessions.get=1`; localhost, 2026-12-22, 2 s poll while running) and the expanded iOS-header run made
13 in ~7.5 s. The probe still exercises the polling baseline. A real T3 thread turn adds roughly
the same minus the environment cache hit; a viewed running thread with the stream open makes one
`events.stream` request for the turn instead of the 9 `events.list` polls (asserted in
`apps/server/src/kiteport/CloudQueryRunner.test.ts`), with polling fallback + retries staying at
~34 req/min under the 40 req/min budget.

`owned` scope against live Claude (2026-12-26, one session of about 3 minutes, driven over WS-RPC with
a client viewing the thread throughout): no request in any of the four idle windows (39 s in total,
each starting 13 s or more after the last activity). A message sent by a second client while the
thread was idle was not fetched until the thread was opened again, which cost 1 `events.stream` and
showed the reply in 0.4 s. Sending a message and regenerating the title from idle each cost 1
`events.send` + 1 `events.stream`.
