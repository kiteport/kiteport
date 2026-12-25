# 0004 — Ascending cursor polling, SQLite append-only log, polite budgets, shared scope only

**Status:** accepted (2026-12-22).

## Decision

- **Read path**: `GET /v1/code/sessions/{id}/events?limit=200&sort_order=asc&cursor=<lastSeq>` pages
  forward (cursor = exclusive low bound, verified live). `sequence_num` is the high-water mark; a
  turn ends only on a new `result` event. SSE feeds are supported in the client (`watch` and
  `events/stream`) and `watch` was verified opening and emitting `added` frames; polling is the
  reliable default for viewed threads.
- **Persistence**: one SQLite database per home (`~/.kiteport/cloud/state.sqlite`, `node:sqlite`).
  Events are immutable rows keyed `(session_id, sequence_num)`; the cursor advances in the same
  transaction and only across a gap-free prefix; a gap triggers one full reconcile.
- **Polite gateway**: one `ClaudeCloudGateway` owns every request (cap 4, spacing, single-flight,
  TTL caches, Retry-After/backoff, pause gate, request log). Default `polite` poll profile:
  running 2 s, requires_action 2.5 s, idle-open 10 s, settled idle 60 s, list fallback 60 s,
  presence 20 s. Budgets and tests are in `docs/api-etiquette.md`.
- **Scope**: `shared` is the default and only mode in v1; `KITEPORT_SESSION_SCOPE=owned` is parsed
  and reserved as a thin policy seam over the same data path (no second sync model).
  _Amendment 2026-12-25:_ `owned` is implemented; see below.
- **Lists** rely on the account-wide watch SSE/list API, never `GET /v1/sessions` (bridge noise).

## Consequences / limits

- The gateway pause gate and tests exist; wiring the "T3 clients connected → resume" coordinator to
  actually pause between clients is the remaining server step. The query poller only runs while a
  provider session/thread is open, so an idle server with no open threads already makes no calls.
  _Amendment 2026-12-23:_ the pause coordinator is now wired (`ClientConnectionCoordinator` +
  `ws.ts`); zero connected T3 clients pause the gateway and stop the query poller, and connecting
  resumes discovery/traffic.
- `events/stream` replacement for polling is implemented in the client but not yet the default.

## Amendment (2026-12-23)

- Viewed threads now prefer `GET /v1/code/sessions/{id}/events/stream` in `CloudQueryRunner`
  (`client_event` envelopes persisted through the same SQLite store and gap-free cursor,
  `from_sequence_num` + `Last-Event-ID` reconnect). Rejection or close of the stream falls back to
  the adaptive `/events` poller and retries the stream with 5 s→60 s backoff; polling stays the
  reliable fallback baseline.

## Amendment (2026-12-25): `owned` scope

- `KITEPORT_SESSION_SCOPE=owned` is implemented as a policy over the same stream, poller, store and
  cursor (`OwnedSessionFollow` in `CloudQueryRunner`). There is no second sync model or table, and
  `shared` stays the default.
- An open session with nothing running makes no requests. A run is followed to its `result` and until
  its background tasks end, plus a 10 s settle window, viewed or not. Send, control, thread open,
  window focus and reconnect refresh it; gaps reconcile as before.
- The pause gate has priority. "Unviewed" means that no client shows the thread, not that no client is
  connected: with zero T3 clients an active run waits, and reconnecting catches up.
- T3 clients report focus per window and never name the thread, so focus refreshes the threads that
  any client has open.
