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
`test/client.test.ts`). The list-fallback, presence-heartbeat and watch rows are client capabilities;
the server currently runs only the per-open-thread event poller (no account list/watch polls yet),
and the pause coordinator holds every request at the gateway while zero clients are connected.

## Budget targets

Counting every request including heartbeats and retries (targets; the pause coordinator is wired,
while account-wide watch/list machinery is still a client capability):

| Situation                                      | Budget            | How it is met                                                                                                    |
| ---------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| No T3 client connected                         | **~0 req/min**    | coordinator pauses the gateway at zero T3 clients; list fallback, watch reconnect, presence and event polls wait |
| Clients connected, nobody viewing a thread     | **≤ 1–2 req/min** | one account-wide watch SSE (`GET /v1/code/sessions/watch`) or a single 60 s list poll; no per-thread polling     |
| Viewing an idle thread                         | **≤ ~12 req/min** | events fetch per 10 s (6/min) plus presence heartbeat (20 s, 3/min); 1 event poll/min after settling to 60 s     |
| Viewing a running thread                       | **≤ ~40 req/min** | events fetch per 2 s (30/min) + presence (20 s, 3/min) + small margin for sends/controls                         |
| Viewing thread with live SSE (`events/stream`) | lower still       | the stream replaces polling when enabled (client supports it; polling is the default baseline)                   |

`apps/server/src/kiteport/ApiBudget.test.ts` asserts these four profiles against the coordinator,
client and gateway, counting every attempt (list/watch, presence heartbeats, sends/controls and a
retry inside the budget).

## Behaviour in this build

- **Lists** (client capability; the server does not call them yet) come from
  `GET /v1/code/sessions?statuses=active&limit=100` (cursor pagination, deduped) and the `watch` SSE
  feed (`resume_token` from the list; reconnect with jittered backoff, re-list on `410`).
  `GET /v1/sessions` is never used for lists.
- **Viewed thread only**: the `CloudQueryRunner` opens one adaptive event poller per open provider
  session and stops it on close. Multiple viewers of a T3 thread share that single poller.
- **Cursor**: every fetched event is appended to SQLite; a sequence gap leaves the cursor before the
  gap, is recorded, and triggers one `reconcileEvents` walk from the start of the session.
- **Send path**: optimistic local echo is handled by T3's orchestration; the user event `uuid` makes
  retries idempotent (`duplicate: true` acks).
- **Caches**: environments 10 min, model catalog bundled (no request), account/login state read
  locally, session detail 3 s, session list 15 s.
- **`shared` scope (default, only mode in v1)**: the account is watched; another Kiteport instance or
  claude.ai using the same account is tolerated. `KITEPORT_SESSION_SCOPE=owned` is reserved as a thin
  policy seam (validated in config; same data path).
- **Pause when no T3 clients connected**: the server's `ClientConnectionCoordinator`
  (`apps/server/src/kiteport/ClientConnectionCoordinator.ts`) counts connected T3 WebSocket clients
  in `ws.ts`. When the server runtime attaches its gateway (`enableClientPauseGate()` in
  `ClaudeCloudDriver`), zero clients pause the gateway and the first client resumes it; the last
  disconnect pauses again. `CloudQueryRunner` also skips its poll loop while paused and wakes on
  coordinator transitions. Pause/resume transitions are logged with the client count and state only
  (no tokens, cookies or session ids). CLI commands use an unpaused runtime, so diagnostics still
  work with no T3 client connected. The `events/stream` client path is covered by the same gateway
  pause gate (`openStream` waits for resume).

## Request-count evidence from live probes

`kiteport probe` (one tiny cloud session: create, one user message, stream to `result`, archive)
recorded **12–14 requests** in ~7 s across live runs: one run made 14 requests in 6.9 s
(`environments.list=1, sessions.create=1, events.send=1, events.list=9, sessions.archive=1,
sessions.get=1`; localhost, 2026-12-22, 2 s poll while running) and the expanded iOS-header run made
13 in ~7.5 s. A real T3 thread turn adds roughly the same minus the environment cache hit.
