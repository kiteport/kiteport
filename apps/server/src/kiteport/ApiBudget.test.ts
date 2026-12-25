// oxlint-disable t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- budget tests observe a paused request with a tiny wait
// oxlint-disable effecttsgo/node-builtin-import -- the query runner writes resume markers to a temporary home
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { ClaudeCloudClient, CloudStore } from "@kiteport/claude-cloud";
import * as Effect from "effect/Effect";

import type { ClaudeAgentSdkQueryOpenInput } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { ClientConnectionCoordinator } from "./ClientConnectionCoordinator.ts";
import { makeCloudQueryRunner } from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";
import { CloudSessionArchiver } from "./CloudSessionArchiver.ts";
import { CloudSessionTitles } from "./CloudSessionTitles.ts";
import { trackThreadView } from "./ThreadRefreshSignals.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
}

const encoder = new TextEncoder();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function watchResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("event: sync\ndata: {}\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

interface BudgetHarness {
  readonly client: ClaudeCloudClient;
  readonly coordinator: ClientConnectionCoordinator;
  readonly requests: Array<RecordedRequest>;
  advance(ms: number): void;
  setNow(at: number): void;
}

function makeHarness(
  handler?: (
    request: RecordedRequest,
    requests: ReadonlyArray<RecordedRequest>,
  ) => Response | Promise<Response>,
): BudgetHarness {
  let now = 0;
  const requests: Array<RecordedRequest> = [];
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const request: RecordedRequest = { method: init?.method ?? "GET", url: String(input) };
    requests.push(request);
    if (handler !== undefined) return handler(request, requests);
    if (request.url.includes("/client/presence")) return json({ refresh_after_seconds: 20 });
    if (request.url.includes("/events/stream")) return json({});
    if (request.url.includes("/events")) return json({ data: [] });
    if (request.url.includes("/watch")) return watchResponse();
    if (request.url.includes("/code/sessions")) return json({ data: [], resume_token: "resume-1" });
    return json({});
  }) as typeof fetch;
  const client = new ClaudeCloudClient({
    transport: "ios",
    deviceId: "device-test",
    tokenProvider: () => ({ token: "token-test", organizationUuid: "org-test" }),
    fetch: fetchImpl,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    minSpacingMs: 0,
  });
  const coordinator = new ClientConnectionCoordinator({ gate: client, now: () => now });
  return {
    client,
    coordinator,
    requests,
    advance: (ms) => {
      now += ms;
    },
    setNow: (at) => {
      now = at;
    },
  };
}

async function takeOneWatchFrame(client: ClaudeCloudClient): Promise<void> {
  const iterator = client.watchSessions({ resumeToken: "resume-1" })[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first.done).toBe(false);
  await iterator.return?.();
}

const countRequests = (
  requests: ReadonlyArray<RecordedRequest>,
  options: { readonly urlIncludes: string; readonly method?: string },
) =>
  requests.filter(
    (request) =>
      request.url.includes(options.urlIncludes) &&
      (options.method === undefined || request.method === options.method),
  ).length;

describe("Claude API request budgets (docs/api-etiquette.md)", () => {
  it("no T3 client connected: zero requests, including list/watch/presence/events; connect resumes and disconnect pauses", async () => {
    const harness = makeHarness();
    expect(harness.coordinator.paused).toBe(true);

    // Background work trying to run with no client connected waits at the pause gate.
    const listPending = harness.client.listSessions({ fresh: true });
    const presencePending = harness.client.sendPresence("cse_1");
    const eventsPending = harness.client.fetchEvents("cse_1", 0);
    const watchPending = takeOneWatchFrame(harness.client);
    harness.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(harness.requests).toHaveLength(0);

    // The first connected client resumes all of it.
    harness.coordinator.clientConnected();
    await Promise.all([listPending, presencePending, eventsPending, watchPending]);
    expect(harness.requests).toHaveLength(4);
    expect(countRequests(harness.requests, { urlIncludes: "/code/sessions?", method: "GET" })).toBe(
      1,
    );
    expect(countRequests(harness.requests, { urlIncludes: "/watch" })).toBe(1);
    expect(countRequests(harness.requests, { urlIncludes: "/client/presence" })).toBe(1);
    expect(countRequests(harness.requests, { urlIncludes: "/events", method: "GET" })).toBe(1);

    // Disconnecting pauses again: a new request issues nothing until a client returns.
    harness.coordinator.clientDisconnected();
    expect(harness.coordinator.paused).toBe(true);
    let settled = false;
    const pausedPending = harness.client.listSessions({ fresh: true }).then((result) => {
      settled = true;
      return result;
    });
    harness.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    expect(harness.requests).toHaveLength(4);

    harness.coordinator.clientConnected();
    await pausedPending;
    expect(settled).toBe(true);
    expect(harness.requests).toHaveLength(5);
    harness.coordinator.detachGate(harness.client);
    harness.client.close();
  });

  it("clients connected, nobody viewing: ≤ 1–2 req/min from a watch feed or 60 s list fallback", async () => {
    const listHarness = makeHarness();
    listHarness.coordinator.clientConnected();
    // Three minutes of the single 60 s list fallback poll (polite profile).
    for (let at = 0; at < 180_000; at += listHarness.client.pollProfile.listMs) {
      listHarness.setNow(at);
      await listHarness.client.listSessions({ fresh: true });
    }
    expect(countRequests(listHarness.requests, { urlIncludes: "/code/sessions?" })).toBe(3);
    expect(listHarness.requests).toHaveLength(3);
    expect(listHarness.requests.length / 3).toBeLessThanOrEqual(2);
    listHarness.coordinator.detachGate(listHarness.client);
    listHarness.client.close();

    const watchHarness = makeHarness();
    watchHarness.coordinator.clientConnected();
    await takeOneWatchFrame(watchHarness.client);
    // One open watch feed is one request per minute; keepalives do not add HTTP requests.
    watchHarness.advance(60_000);
    expect(watchHarness.requests).toHaveLength(1);
    expect(countRequests(watchHarness.requests, { urlIncludes: "/watch" })).toBe(1);
    watchHarness.coordinator.detachGate(watchHarness.client);
    watchHarness.client.close();
  });

  it("viewing an idle thread: ≤ ~12 req/min with heartbeats and retries; settled drops to 1 event poll/min", async () => {
    let eventGets = 0;
    const harness = makeHarness((request) => {
      if (request.url.includes("/client/presence")) return json({ refresh_after_seconds: 20 });
      if (request.url.includes("/events") && request.method === "GET") {
        eventGets += 1;
        // One retryable failure inside the minute is counted in the budget.
        if (eventGets === 1) {
          return json({ error: { type: "api_error", message: "retry me" } }, 503, {
            "retry-after": "1",
          });
        }
        return json({ data: [] });
      }
      return json({ data: [], resume_token: "resume-1" });
    });
    harness.coordinator.clientConnected();
    const profile = harness.client.pollProfile;

    // Idle-open: event poll every idleOpenMs and presence heartbeat every presenceMs.
    const schedule: Array<{ at: number; kind: "events" | "presence" }> = [];
    for (let at = 0; at < 60_000; at += profile.idleOpenMs) {
      schedule.push({ at, kind: "events" });
    }
    for (let at = 0; at < 60_000; at += profile.presenceMs) {
      schedule.push({ at, kind: "presence" });
    }
    schedule.sort((left, right) => left.at - right.at);
    for (const step of schedule) {
      harness.setNow(step.at);
      if (step.kind === "events") {
        await harness.client.fetchEvents("cse_1", 0, { limit: 200 });
      } else {
        await harness.client.sendPresence("cse_1");
      }
    }
    const events = countRequests(harness.requests, { urlIncludes: "/events", method: "GET" });
    const presence = countRequests(harness.requests, { urlIncludes: "/client/presence" });
    expect(events).toBe(7); // 6 polls + 1 retry
    expect(presence).toBe(3);
    expect(harness.requests).toHaveLength(10);
    expect(harness.requests.length).toBeLessThanOrEqual(12);

    // Settled idle: one event poll per minute plus the presence heartbeat still fits the budget.
    harness.requests.length = 0;
    harness.setNow(0);
    const settledInterval = harness.client.pollIntervalMs({
      workerStatus: "idle",
      idleSettled: true,
    });
    expect(settledInterval).toBe(60_000);
    await harness.client.fetchEvents("cse_1", 0, { limit: 200 });
    for (let at = 0; at < 60_000; at += profile.presenceMs) {
      harness.setNow(at);
      await harness.client.sendPresence("cse_1");
    }
    expect(countRequests(harness.requests, { urlIncludes: "/events", method: "GET" })).toBe(1);
    expect(harness.requests).toHaveLength(4);
    expect(harness.requests.length).toBeLessThanOrEqual(12);
    harness.coordinator.detachGate(harness.client);
    harness.client.close();
  });

  it("viewing a running thread: ≤ ~40 req/min with heartbeats, sends/controls and retries", async () => {
    let eventGets = 0;
    const harness = makeHarness((request) => {
      if (request.url.includes("/client/presence")) return json({ refresh_after_seconds: 20 });
      if (request.url.includes("/events") && request.method === "POST") {
        return json({ results: [{ event_id: "evt-1", sequence_num: "1", duplicate: false }] });
      }
      if (request.url.includes("/events") && request.method === "GET") {
        eventGets += 1;
        if (eventGets === 1) {
          return json({ error: { type: "api_error", message: "retry me" } }, 503, {
            "retry-after": "1",
          });
        }
        return json({ data: [] });
      }
      return json({ results: [{ event_id: "evt-1", sequence_num: "1", duplicate: false }] });
    });
    harness.coordinator.clientConnected();
    const profile = harness.client.pollProfile;
    const schedule: Array<{ at: number; kind: "events" | "presence" | "send" | "control" }> = [];
    for (let at = 0; at < 60_000; at += profile.runningMs) {
      schedule.push({ at, kind: "events" });
    }
    for (let at = 0; at < 60_000; at += profile.presenceMs) {
      schedule.push({ at, kind: "presence" });
    }
    schedule.push({ at: 500, kind: "send" });
    schedule.push({ at: 1_500, kind: "control" });
    schedule.sort((left, right) => left.at - right.at || left.kind.localeCompare(right.kind));

    for (const step of schedule) {
      harness.setNow(step.at);
      if (step.kind === "events") {
        await harness.client.fetchEvents("cse_1", 0, { limit: 200 });
      } else if (step.kind === "presence") {
        await harness.client.sendPresence("cse_1");
      } else if (step.kind === "send") {
        await harness.client.sendUserMessage("cse_1", "hello");
      } else {
        await harness.client.sendControlRequest("cse_1", { subtype: "interrupt" });
      }
    }
    expect(countRequests(harness.requests, { urlIncludes: "/events", method: "GET" })).toBe(31); // 30 polls + 1 retry
    expect(countRequests(harness.requests, { urlIncludes: "/client/presence" })).toBe(3);
    expect(countRequests(harness.requests, { urlIncludes: "/events", method: "POST" })).toBe(2);
    expect(harness.requests).toHaveLength(36); // 31 events GET + 3 presence + send + control
    expect(harness.requests.length).toBeLessThanOrEqual(40);
    harness.coordinator.detachGate(harness.client);
    harness.client.close();
  });
});

describe("Claude API request budgets per session scope", () => {
  let homeDir: string;
  beforeEach(() => {
    homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-budget-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    NodeFS.rmSync(homeDir, { recursive: true, force: true });
  });

  const advance = (ms: number) => Effect.promise(() => advanceClock(ms));
  const advanceClock = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      await vi.advanceTimersByTimeAsync(500);
      // Let fibers that resumed on this step issue their next request.
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  /** One open thread on the real query runner, with one T3 client connected. */
  const openThread = Effect.fnUntraced(function* (input: {
    readonly sessionScope: "shared" | "owned";
    readonly streamAvailable: boolean;
    /** Leaves stream requests without a response until they are aborted. */
    readonly streamHangs?: () => boolean;
    readonly events: Array<Record<string, unknown>>;
  }) {
    const requests: Array<RecordedRequest> = [];
    let openStreams = 0;
    const after = (cursor: number) =>
      input.events
        .map((payload, index) => ({
          sequence_num: String(index + 1),
          event_id: `e${index + 1}`,
          event_type: String(payload.type),
          source: "worker",
          payload,
        }))
        .slice(cursor);
    const fetchImpl = (async (
      raw: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = new URL(String(raw));
      requests.push({ method: init?.method ?? "GET", url: url.toString() });
      if (url.pathname.endsWith("/events/stream")) {
        if (!input.streamAvailable) return json({ error: { message: "no stream" } }, 404);
        if (input.streamHangs?.() === true) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        openStreams += 1;
        const missed = after(Number(url.searchParams.get("from_sequence_num")));
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const event of missed) {
              controller.enqueue(
                encoder.encode(`event: client_event\ndata: ${JSON.stringify(event)}\n\n`),
              );
            }
            init?.signal?.addEventListener("abort", () => {
              openStreams -= 1;
              controller.close();
            });
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      return json({ data: after(Number(url.searchParams.get("cursor") ?? "0")) });
    }) as typeof fetch;
    const store = new CloudStore({ path: ":memory:" });
    const client = new ClaudeCloudClient({
      transport: "ios",
      deviceId: "device-test",
      tokenProvider: () => ({ token: "token-test", organizationUuid: "org-test" }),
      fetch: fetchImpl,
      store,
    });
    const coordinator = new ClientConnectionCoordinator({ gate: client });
    coordinator.clientConnected();
    store.linkSession("native-1", "cse_1", "thread-1");
    const runner = makeCloudQueryRunner({
      config: { homeDir, sessionScope: input.sessionScope },
      store,
      client,
      coordinator,
      archiver: new CloudSessionArchiver({ client, store }),
      titles: new CloudSessionTitles({ client, store, coordinator }),
    } as unknown as CloudRuntime);
    yield* Effect.acquireRelease(
      runner.open({
        options: { resume: "native-1" },
        threadId: "thread-1",
        providerSessionId: "provider-session-1",
      } as unknown as ClaudeAgentSdkQueryOpenInput),
      (session) =>
        session.close.pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => store.close()))),
    );
    return {
      requests,
      store,
      openStreams: () => openStreams,
      /** Requests made during the next `minutes`, per minute. */
      perMinute: (minutes: number) =>
        Effect.suspend(() => {
          const before = requests.length;
          return advance(minutes * 60_000).pipe(
            Effect.map(() => (requests.length - before) / minutes),
          );
        }),
    };
  });

  const finishedRun = () => [
    { type: "system", subtype: "init" },
    { type: "result", subtype: "success" },
  ];
  const activeRun = (): Array<Record<string, unknown>> => [{ type: "system", subtype: "init" }];

  /** Neither scope lists or watches the account, or sends presence, in the background. */
  const expectOnlyThisThread = (requests: ReadonlyArray<RecordedRequest>) => {
    for (const request of requests) {
      expect(new URL(request.url).pathname).toMatch(/^\/v1\/code\/sessions\/cse_1\/events/);
    }
  };

  const scopes = ["shared", "owned"] as const;

  it.live.each(scopes)("idle thread, stream available: only shared keeps it open (%s)", (scope) =>
    Effect.gen(function* () {
      const kept = scope === "shared" ? 1 : 0;
      const thread = yield* openThread({
        sessionScope: scope,
        streamAvailable: true,
        events: finishedRun(),
      });
      yield* advance(15_000);
      expect(thread.store.getCursor("cse_1")).toBe(2);
      expect(thread.requests).toHaveLength(1);
      expect(thread.openStreams()).toBe(kept);
      expect(yield* thread.perMinute(3)).toBe(0);
      expect(thread.openStreams()).toBe(kept);
      expectOnlyThisThread(thread.requests);
    }).pipe(Effect.scoped),
  );

  it.live.each(scopes)("idle thread, stream rejected: only shared keeps polling (%s)", (scope) =>
    Effect.gen(function* () {
      const thread = yield* openThread({
        sessionScope: scope,
        streamAvailable: false,
        events: finishedRun(),
      });
      const firstMinute = yield* thread.perMinute(1);
      expect(firstMinute).toBeGreaterThan(0);
      expect(firstMinute).toBeLessThanOrEqual(12);
      expect(thread.store.getCursor("cse_1")).toBe(2);
      const later = yield* thread.perMinute(3);
      if (scope === "owned") {
        expect(firstMinute).toBeLessThanOrEqual(5);
        expect(later).toBe(0);
      } else {
        expect(later).toBeGreaterThan(0);
        expect(later).toBeLessThanOrEqual(12);
      }
      expectOnlyThisThread(thread.requests);
    }).pipe(Effect.scoped),
  );

  it.live.each(scopes)("unviewed run with a stream: one open connection, no polls (%s)", (scope) =>
    Effect.gen(function* () {
      const thread = yield* openThread({
        sessionScope: scope,
        streamAvailable: true,
        events: activeRun(),
      });
      yield* advance(15_000);
      expect(yield* thread.perMinute(2)).toBe(0);
      expect(thread.openStreams()).toBe(1);
      expectOnlyThisThread(thread.requests);
    }).pipe(Effect.scoped),
  );

  it.live.each(scopes)("unviewed run without a stream: polled to its result (%s)", (scope) =>
    Effect.gen(function* () {
      const events = activeRun();
      const thread = yield* openThread({ sessionScope: scope, streamAvailable: false, events });
      yield* advance(60_000);
      const running = yield* thread.perMinute(2);
      expect(running).toBeGreaterThanOrEqual(25);
      expect(running).toBeLessThanOrEqual(40);
      events.push({ type: "result", subtype: "success" });
      yield* advance(5_000);
      expect(thread.store.getCursor("cse_1")).toBe(2);
      yield* advance(60_000);
      if (scope === "owned") expect(yield* thread.perMinute(2)).toBe(0);
      expectOnlyThisThread(thread.requests);
    }).pipe(Effect.scoped),
  );

  it.live.each(scopes)("unviewed run whose stream never answers: polled after 10 s (%s)", (scope) =>
    Effect.gen(function* () {
      const events = activeRun();
      const thread = yield* openThread({
        sessionScope: scope,
        streamAvailable: true,
        streamHangs: () => true,
        events,
      });
      yield* advance(9_500);
      expect(thread.requests).toHaveLength(1);
      yield* advance(1_000);
      expect(thread.store.getCursor("cse_1")).toBe(1);
      const running = yield* thread.perMinute(2);
      expect(running).toBeGreaterThanOrEqual(15);
      expect(running).toBeLessThanOrEqual(40);
      events.push({ type: "result", subtype: "success" });
      // At worst the result lands just after a stream retry started.
      yield* advance(12_500);
      expect(thread.store.getCursor("cse_1")).toBe(2);
      expectOnlyThisThread(thread.requests);
    }).pipe(Effect.scoped),
  );

  it.live.each(scopes)(
    "idle thread whose stream never answers: caught up by a poll (%s)",
    (scope) =>
      Effect.gen(function* () {
        const events: Array<Record<string, unknown>> = finishedRun();
        let hanging = true;
        const thread = yield* openThread({
          sessionScope: scope,
          streamAvailable: true,
          streamHangs: () => hanging,
          events,
        });
        yield* advance(10_500);
        expect(thread.store.getCursor("cse_1")).toBe(2);
        yield* advance(60_000);
        const later = yield* thread.perMinute(3);
        if (scope === "owned") expect(later).toBe(0);
        else expect(later).toBeLessThanOrEqual(12);

        // The stream works again: `shared` finds out on its next retry, `owned` on the next refresh.
        hanging = false;
        events.push({ type: "assistant" });
        yield* trackThreadView(homeDir, "thread-1");
        yield* advance(75_000);
        expect(thread.store.getCursor("cse_1")).toBe(3);
        expect(thread.openStreams()).toBe(scope === "shared" ? 1 : 0);
        expectOnlyThisThread(thread.requests);
      }).pipe(Effect.scoped),
  );
});
