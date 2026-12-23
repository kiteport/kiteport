import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ClaudeCloudClient, CloudStore } from "@kiteport/claude-cloud";

import type {
  ClaudeAgentSdkQueryOpenInput,
  ClaudeAgentSdkQuerySession,
} from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { makeCloudQueryRunner, type CloudQueryRunnerOptions } from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly headers: Headers;
}

interface FakeEvent {
  readonly sequence_num: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly source: string;
  readonly payload: Record<string, unknown>;
}

function event(seq: number, payload: Record<string, unknown>): FakeEvent {
  return {
    sequence_num: String(seq),
    event_id: `e${seq}`,
    event_type: String(payload.type ?? "unknown"),
    source: "worker",
    payload,
  };
}

function assistant(text: string): Record<string, unknown> {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

function sseFrames(events: ReadonlyArray<FakeEvent>): string {
  return events
    .map(
      (item) =>
        `event: client_event\ndata: ${JSON.stringify({
          sequence_num: item.sequence_num,
          event_id: item.event_id,
          event_type: item.event_type,
          source: item.source,
          payload: item.payload,
        })}\n\n`,
    )
    .join("");
}

function sseResponse(
  body: string,
  init: RequestInit | undefined,
  options: { holdOpen?: boolean } = {},
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      if (options.holdOpen !== true) controller.close();
      const signal = init?.signal;
      if (signal !== undefined && signal !== null) {
        const close = () => {
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        if (signal.aborted) close();
        else signal.addEventListener("abort", close, { once: true });
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function openInput(nativeSessionId: string, threadId: string): ClaudeAgentSdkQueryOpenInput {
  return {
    options: {
      model: "claude-sonnet-5-5",
      tools: [],
      permissionMode: "default",
      resume: nativeSessionId,
    },
    threadId,
    providerSessionId: "provider-session-1",
  } as unknown as ClaudeAgentSdkQueryOpenInput;
}

function makeHarness(
  handler: (request: RecordedRequest, init?: RequestInit) => Response | Promise<Response>,
  options: {
    readonly runner?: CloudQueryRunnerOptions;
    readonly pollProfile?: "polite" | "fast";
  } = {},
) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const recorded: RecordedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      url,
      headers: new Headers(init?.headers),
    };
    requests.push(recorded);
    return handler(recorded, init);
  }) as typeof fetch;
  const store = new CloudStore({ path: ":memory:" });
  const client = new ClaudeCloudClient({
    transport: "ios",
    deviceId: "device-test",
    tokenProvider: () => ({ token: "token-test", organizationUuid: "org-test" }),
    fetch: fetchImpl,
    minSpacingMs: 0,
    sleep: async () => {},
    store,
    ...(options.pollProfile !== undefined ? { pollProfile: options.pollProfile } : {}),
  });
  const runtime: CloudRuntime = {
    config: {
      homeDir: ":memory:",
      storePath: ":memory:",
      transport: "ios",
      pollProfile: options.pollProfile ?? "polite",
      environmentId: "env_1",
      defaultModel: "claude-sonnet-5-5",
      sessionScope: "shared",
    },
    store,
    client,
    resolveEnvironmentId: async () => "env_1",
    close: () => store.close(),
  };
  store.linkSession("native-1", "cse_1", "thread-1");
  const runner = makeCloudQueryRunner(runtime, options.runner);
  return { runner, store, client, requests };
}

const collectMessages = (session: Pick<ClaudeAgentSdkQuerySession, "messages">, count: number) =>
  session.messages.pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map((collected) => Array.from(collected as Iterable<unknown>)),
  );

describe("CloudQueryRunner event stream", () => {
  it.live(
    "ingests a viewed thread through /events/stream and keeps request counts below polling",
    () =>
      Effect.gen(function* () {
        const stored = [
          event(1, { type: "system", subtype: "init" }),
          event(2, assistant("live")),
          event(3, { type: "result", subtype: "success" }),
        ];
        const harness = makeHarness((request, init) => {
          if (request.path.endsWith("/events/stream")) {
            return sseResponse(sseFrames(stored), init, { holdOpen: true });
          }
          if (request.path.endsWith("/events")) {
            return jsonResponse({ data: [] });
          }
          return jsonResponse({}, 404);
        });
        const session = yield* harness.runner.open(openInput("native-1", "thread-1"));
        const messages = yield* collectMessages(session, 3);
        expect(messages.map((message) => (message as { type: string }).type)).toEqual([
          "system",
          "assistant",
          "result",
        ]);
        expect(harness.store.getCursor("cse_1")).toBe(3);
        expect(harness.store.getEvents("cse_1").map((item) => item.sequenceNum)).toEqual([
          "1",
          "2",
          "3",
        ]);
        const streamRequests = harness.requests.filter((item) =>
          item.path.endsWith("/events/stream"),
        );
        const pollRequests = harness.requests.filter((item) => item.path.endsWith("/events"));
        expect(streamRequests.length).toBe(1);
        expect(pollRequests.length).toBe(0);
        // One request for the whole turn instead of the 2 s polling baseline (~30/min running).
        expect(harness.requests.length).toBeLessThanOrEqual(1);
        expect(streamRequests[0]!.url.searchParams.get("from_sequence_num")).toBe("0");
        expect(streamRequests[0]!.headers.get("last-event-id")).toBe("0");
        yield* session.close;
      }),
  );

  it.live(
    "falls back to polling when the stream is rejected, then reconnects without duplicates",
    () =>
      Effect.gen(function* () {
        const log = [
          event(1, assistant("polled-1")),
          event(2, { type: "result", subtype: "success" }),
          event(3, assistant("streamed-3")),
        ];
        let streamCalls = 0;
        const harness = makeHarness(
          (request, init) => {
            if (request.path.endsWith("/events/stream")) {
              streamCalls += 1;
              if (streamCalls === 1) {
                return jsonResponse({ error: { message: "stream rejected" } }, 404);
              }
              // Reconnect replays event 2 (duplicate) and adds event 3.
              return sseResponse(sseFrames([log[1]!, log[2]!]), init, { holdOpen: true });
            }
            if (request.path.endsWith("/events")) {
              const cursor = Number(request.url.searchParams.get("cursor") ?? "0");
              const data = log.filter((item) => Number(item.sequence_num) > cursor).slice(0, 2);
              return jsonResponse({ data });
            }
            return jsonResponse({}, 404);
          },
          { runner: { streamRetryBaseMs: 5, streamRetryMaxMs: 10 } },
        );
        const session = yield* harness.runner.open(openInput("native-1", "thread-1"));
        const messages = yield* collectMessages(session, 3);
        expect(
          messages.map(
            (message) =>
              (message as { message?: { content?: Array<{ text?: string }> } }).message
                ?.content?.[0]?.text ?? (message as { type: string }).type,
          ),
        ).toEqual(["polled-1", "result", "streamed-3"]);
        expect(harness.store.getCursor("cse_1")).toBe(3);
        expect(harness.store.eventCount("cse_1")).toBe(3);
        const streamRequests = harness.requests.filter((item) =>
          item.path.endsWith("/events/stream"),
        );
        const pollRequests = harness.requests.filter((item) => item.path.endsWith("/events"));
        expect(streamRequests.length).toBe(2);
        expect(pollRequests.length).toBe(1);
        expect(streamRequests[1]!.url.searchParams.get("from_sequence_num")).toBe("2");
        expect(streamRequests[1]!.headers.get("last-event-id")).toBe("2");
        yield* session.close;
      }),
  );

  it.live("falls back to polling when the stream closes and reconciles stream gaps", () =>
    Effect.gen(function* () {
      const stored = [
        event(1, assistant("one")),
        event(2, assistant("two")),
        event(3, assistant("three")),
      ];
      const resultEvent = event(4, { type: "result", subtype: "success" });
      let streamCalls = 0;
      const harness = makeHarness(
        (request, init) => {
          if (request.path.endsWith("/events/stream")) {
            streamCalls += 1;
            if (streamCalls === 1) {
              // Skip event 2 on the live stream, then close it.
              return sseResponse(sseFrames([stored[0]!, stored[2]!]), init);
            }
            return sseResponse(sseFrames([resultEvent]), init, { holdOpen: true });
          }
          if (request.path.endsWith("/events")) {
            const cursor = Number(request.url.searchParams.get("cursor") ?? "0");
            return jsonResponse({
              data: stored.filter((item) => Number(item.sequence_num) > cursor),
            });
          }
          return jsonResponse({}, 404);
        },
        { runner: { streamRetryBaseMs: 5, streamRetryMaxMs: 10 } },
      );
      const session = yield* harness.runner.open(openInput("native-1", "thread-1"));
      const messages = yield* collectMessages(session, 4);
      expect(
        messages.map(
          (message) =>
            (message as { message?: { content?: Array<{ text?: string }> } }).message?.content?.[0]
              ?.text,
        ),
      ).toEqual(["one", "two", "three", undefined]);
      expect(harness.store.getCursor("cse_1")).toBe(4);
      expect(harness.store.getEvents("cse_1").map((item) => item.sequenceNum)).toEqual([
        "1",
        "2",
        "3",
        "4",
      ]);
      const pollRequests = harness.requests.filter((item) => item.path.endsWith("/events"));
      expect(pollRequests.length).toBeGreaterThanOrEqual(1);
      expect(pollRequests[0]!.url.searchParams.get("sort_order")).toBe("asc");
      expect(pollRequests[0]!.url.searchParams.get("cursor")).toBeNull();
      const streamRequests = harness.requests.filter((item) =>
        item.path.endsWith("/events/stream"),
      );
      expect(streamRequests[1]!.url.searchParams.get("from_sequence_num")).toBe("3");
      expect(streamRequests[1]!.headers.get("last-event-id")).toBe("3");
      yield* session.close;
    }),
  );

  it.live("settles on a streamed result before slowing the polling fallback", () =>
    Effect.gen(function* () {
      let pollState: { workerStatus?: string; idleSettled?: boolean } | undefined;
      let resolvePollState: (() => void) | undefined;
      const pollStateSeen = new Promise<void>((resolve) => {
        resolvePollState = resolve;
      });
      const harness = makeHarness((request, init) => {
        if (request.path.endsWith("/events/stream")) {
          return sseResponse(
            sseFrames([
              event(1, { type: "system", subtype: "init" }),
              event(2, { type: "result", subtype: "success" }),
            ]),
            init,
          );
        }
        if (request.path.endsWith("/events")) {
          return jsonResponse({ data: [] });
        }
        return jsonResponse({}, 404);
      });
      harness.client.pollIntervalMs = (state) => {
        pollState = state;
        resolvePollState?.();
        return 60_000;
      };
      const session = yield* harness.runner.open(openInput("native-1", "thread-1"));
      const messages = yield* collectMessages(session, 2);
      expect(messages.map((message) => (message as { type: string }).type)).toEqual([
        "system",
        "result",
      ]);
      yield* Effect.promise(() => pollStateSeen);
      expect(pollState).toEqual({ workerStatus: "idle", idleSettled: true });
      yield* session.close;
    }),
  );
});
