// oxlint-disable t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- budget tests observe a paused request with a tiny wait
import { describe, expect, it } from "@effect/vitest";
import { ClaudeCloudClient } from "@kiteport/claude-cloud";

import { ClientConnectionCoordinator } from "./ClientConnectionCoordinator.ts";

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
