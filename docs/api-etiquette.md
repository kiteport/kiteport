# Claude API etiquette (request budget)

Kiteport treats Anthropic's undocumented Claude API as a shared, fragile resource. Every request
goes through one `ClaudeCloudGateway` (`packages/claude-cloud/src/gateway.ts`).

## Gateway rules (implemented and unit-tested)

| Rule                                                           | Implementation                                                          | Test                                                                        |
| -------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Global concurrency cap (default 4)                             | `maxConcurrent` semaphore in `ClaudeCloudGateway`                       | `test/gateway.test.ts` "caps concurrency"                                   |
| Minimum spacing between request starts (120 ms)                | serialized spacing chain                                                | code + budget tests below                                                   |
| Identical GETs coalesce                                        | single-flight map                                                       | "single-flights identical GETs"                                             |
| GET caches with TTLs                                           | 10 min environments, 15 s session list, 3 s session detail              | "serves GETs from TTL cache and refetches after expiry"                     |
| `429`/`5xx` honour `Retry-After`, exponential backoff + jitter | `backoff()` (capped 60 s), retries GETs only (POSTs opt-in)             | "honours Retry-After on 429 and retries", "gives up after the retry budget" |
| Pause gate when no T3 clients are connected                    | `pause()`/`resume()`; requests wait; `ignorePause` for CLI diagnostics  | "pauses all requests until resumed", stream/retry pause tests               |
| Pause coordinator: zero T3 WebSocket clients pauses traffic    | `ClientConnectionCoordinator` wired to `ws.ts`; logs transitions        | `ClientConnectionCoordinator.test.ts`, `ApiBudget.test.ts`                  |
| Every request logged                                           | ring buffer (500) + bounded JSONL at `<home>/cloud/requests.log`        | `kiteport status --api-stats`                                               |
| Append-only event log, no history refetch                      | SQLite `(session_id, sequence_num)` rows, transactional gap-free cursor | `test/store.test.ts`, `test/client.test.ts`                                 |
| Persistent request state across restarts                       | cursors + links in `~/.kiteport/cloud/state.sqlite`                     | "persists to disk across opens"                                             |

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
backoff (1 s base, capped 30 s in the client). If the stream is rejected or ends, the runner polls
once immediately, follows the adaptive poll table above, and retries the stream with a 5 s base
backoff doubling to 60 s. The list-fallback, presence-heartbeat and watch rows are client
capabilities; the server currently runs only the per-open-thread stream/poller (no account
list/watch polls yet), and the pause coordinator holds every request at the gateway while zero
clients are connected.

## Budget targets

Counting every request including heartbeats and retries (targets; the pause coordinator is wired,
while account-wide watch/list machinery is still a client capability):

| Situation                                      | Budget            | How it is met                                                                                                                                                                |
| ---------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No T3 client connected                         | **~0 req/min**    | coordinator pauses the gateway at zero T3 clients; list fallback, watch reconnect, presence and event polls/streams wait                                                     |
| Clients connected, nobody viewing a thread     | **≤ 1–2 req/min** | one account-wide watch SSE (`GET /v1/code/sessions/watch`) or a single 60 s list poll; no per-thread polling                                                                 |
| Viewing an idle thread                         | **≤ ~12 req/min** | live stream: 1 connection request, no polls; if SSE unavailable: fallback polls per 10 s (6/min) + presence heartbeat (3/min) + stream retries; settled 60 s polls are lower |
| Viewing a running thread                       | **≤ ~40 req/min** | live stream: 1 request per connection/turn, no polls; if SSE unavailable: fallback polls per 2 s (30/min) + presence heartbeat (3/min) + retries/sends/controls ≈ 37/min     |
| Viewing thread with live SSE (`events/stream`) | **~1 req/turn**   | the stream replaces per-thread polling while open; reconnects reuse the SQLite cursor and `Last-Event-ID` with backoff                                                       |

`apps/server/src/kiteport/ApiBudget.test.ts` asserts the no-client, clients-idle, viewing-idle and
viewing-running profiles against the coordinator, client and gateway, counting every attempt
(list/watch, presence heartbeats, sends/controls and a retry inside the budget).

## Behaviour in this build

- **Lists** (client capability; the server does not call them yet) come from
  `GET /v1/code/sessions?statuses=active&limit=100` (cursor pagination, deduped) and the `watch` SSE
  feed (`resume_token` from the list; reconnect with jittered backoff, re-list on `410`).
  `GET /v1/sessions` is never used for lists.
- **Viewed thread only**: the `CloudQueryRunner` opens one `/events/stream` SSE connection per open
  provider session, starting at the persisted SQLite cursor (`from_sequence_num`, `Last-Event-ID`)
  and persisting live `client_event` envelopes through the store. Rejecting or closing the stream
  falls back to the adaptive event poller and retries the stream with backoff; both stop on close.
  Multiple viewers of a T3 thread share that single stream/poller.
- **Cursor**: every streamed or polled event is appended to SQLite with the same gap-free cursor
  rules; duplicate replay after reconnect is ignored, a sequence gap leaves the cursor before the
  gap, is recorded, and triggers one `reconcileEvents` walk from the start of the session.
- **Send path**: optimistic local echo is handled by T3's orchestration; the user event `uuid` makes
  retries idempotent (`duplicate: true` acks).
- **Settle and archive**: settling a thread costs 2 requests (a status read, then the archive) and
  reopening it costs 1. Failed or postponed requests retry after 1 min, doubling to 1 h. Nothing is
  sent while no T3 client is connected or when nothing is pending.
- **Thread titles**: a new thread costs 1 request (`generate_session_title`), sent once its session's
  worker is up; the answer arrives on the open event stream. Regenerating costs the same while T3 has
  the session open, and 3 (a status read, the request, one stream connection) when it does not. A
  session that is archived or has no running VM is not asked, an unanswered request is not repeated,
  and a generated title is not sent back to Claude as a rename. A request gives up after 30 s, retries
  included. While the event stream is down it asks for polls every 5 s at most, not the 1 s used for
  other controls, so a new thread stays within the running budget (asserted in
  `CloudQueryRunner.test.ts`).
- **Caches**: environments 10 min, model catalog from T3 Code's live manifest on GitHub (no Claude
  request; read at startup, hourly and when the picker opens), account/login state read locally,
  session detail 3 s, session list 15 s. Usage-limit windows come from the local event store and
  live pollers; session-metadata re-reads are limited to one per 60 s (a user refresh skips the
  TTL), so opening or refreshing the snapshot never hammers the API.
- **`shared` scope (default, only mode in v1)**: the account is watched; another Kiteport instance or
  claude.ai using the same account is tolerated. `KITEPORT_SESSION_SCOPE=owned` is reserved as a thin
  policy seam (validated in config; same data path).
- **Pause when no T3 clients connected**: the server's `ClientConnectionCoordinator`
  (`apps/server/src/kiteport/ClientConnectionCoordinator.ts`) counts connected T3 WebSocket clients
  in `ws.ts`. When the server runtime attaches its gateway (`enableClientPauseGate()` in
  `ClaudeCloudDriver`), zero clients pause the gateway and the first client resumes it; the last
  disconnect pauses again. `CloudQueryRunner` aborts an open stream and skips its stream/poll loop
  while paused, waking on coordinator transitions. Pause/resume transitions are logged with the
  client count and state only (no tokens, cookies or session ids). CLI commands use an unpaused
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
