// oxlint-disable effecttsgo/node-builtin-import, t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- tests use temporary homes and observe a paused request with a tiny wait
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  ClaudeCloudClient,
  CloudSessionImportError,
  normalizeCloudSessionId,
  parsePollProfile,
  POLL_PROFILES,
  transcriptFromEvents,
} from "../src/client.ts";
import { ClaudeCloudError } from "../src/errors.ts";
import {
  readBrowserOAuthRecord,
  writeBrowserOAuthRecord,
  type BrowserOAuthRecord,
} from "../src/oauth.ts";
import { CloudStore } from "../src/store.ts";
import { normalizeEvent } from "../src/types.ts";

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: unknown;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sse(body: string, signal?: AbortSignal | null): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
  if (signal !== undefined && signal !== null) {
    signal.addEventListener(
      "abort",
      () => {
        try {
          stream.cancel();
        } catch {
          // already closed
        }
      },
      { once: true },
    );
  }
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const clientEventFrame = (seq: number, payload: Record<string, unknown>, id?: string) =>
  `${id === undefined ? "" : `id: ${id}\n`}event: client_event\ndata: ${JSON.stringify({
    sequence_num: String(seq),
    event_id: `e${seq}`,
    event_type: String(payload.type ?? "unknown"),
    source: "worker",
    payload,
  })}\n\n`;

function makeClient(
  handler: (request: Recorded) => Response | Promise<Response>,
  options: { readonly store?: CloudStore; readonly now?: () => number } = {},
) {
  const requests: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const recorded: Recorded = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(recorded);
    return handler(recorded);
  }) as typeof fetch;
  const client = new ClaudeCloudClient({
    transport: "ios",
    deviceId: "device-test",
    tokenProvider: () => ({ token: "token-test", organizationUuid: "org-test" }),
    fetch: fetchImpl,
    minSpacingMs: 0,
    sleep: async () => {},
    ...(options.store !== undefined ? { store: options.store } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  return { client, requests };
}

describe("ClaudeCloudClient", () => {
  it("lists the environments of every page", async () => {
    const page = (ids: ReadonlyArray<string>, hasMore: boolean) =>
      json({
        data: ids.map((id) => ({ id, name: id, archived_at: null })),
        has_more: hasMore,
        first_id: ids[0],
        last_id: ids.at(-1),
      });
    const { client, requests } = makeClient((request) =>
      request.url.includes("after_id=env_2")
        ? page(["env_3"], false)
        : page(["env_1", "env_2"], true),
    );
    const environments = await client.listEnvironments({ fresh: true });
    expect(environments.map((environment) => environment.id)).toEqual(["env_1", "env_2", "env_3"]);
    expect(requests).toHaveLength(2);
  });

  it.each([
    { label: "is the same page again", lastId: "env_1", pages: 9, requested: 2 },
    { label: "is the same page again, as the last one", lastId: "env_1", pages: 2, requested: 2 },
    { label: "has no cursor", lastId: null, pages: 9, requested: 1 },
  ])("does not list some environments as all when the next page $label", async (next) => {
    const { client, requests } = makeClient(() =>
      json({
        data: [{ id: "env_1" }],
        has_more: requests.length < next.pages,
        last_id: next.lastId,
      }),
    );
    await expect(client.listEnvironments()).rejects.toThrow("did not return its next page");
    expect(requests).toHaveLength(next.requested);
  });

  it("creates a cloud session through the POST /v1/sessions path", async () => {
    const { client, requests } = makeClient((request) => {
      if (request.method === "POST" && request.url.includes("/v1/sessions")) {
        return json({
          id: "session_abc",
          environment_kind: "anthropic_cloud",
          environment_id: "env_1",
          config: { model: "claude-sonnet-5-5" },
          status: "active",
          worker_status: "idle",
        });
      }
      return json({}, 404);
    });

    const session = await client.createSession({
      environmentId: "env_1",
      model: "claude-sonnet-5-5",
      title: "Test thread",
    });
    expect(session.id).toBe("session_abc");
    expect(session.config?.model).toBe("claude-sonnet-5-5");
    const post = requests[0]!;
    expect(post.method).toBe("POST");
    expect(post.url).toContain("/v1/sessions?beta=true");
    expect(post.headers.get("anthropic-beta")).toContain("ccr-byoc-2025-07-29");
    expect(post.headers.get("anthropic-client-platform")).toBe("ios");
    expect(post.headers.get("anthropic-client-version")).toBe("1.261225.19");
    expect(post.headers.get("anthropic-device-id")).toBe("device-test");
    expect(post.headers.get("authorization")).toBe("Bearer token-test");
    expect(post.body).toMatchObject({
      environment_id: "env_1",
      title: "Test thread",
      events: [],
      session_context: { sources: [], outcomes: [], model: "claude-sonnet-5-5" },
    });
  });

  it("keeps the sources of a new session, which the create response calls session_context", async () => {
    const sources = [
      {
        type: "git_repository",
        url: "https://github.com/acme/widget",
        revision: "refs/heads/feature",
      },
    ];
    const store = new CloudStore({ path: ":memory:" });
    const { client } = makeClient(
      () => json({ id: "session_abc", session_context: { sources, outcomes: [] } }),
      { store },
    );
    const session = await client.createSession({ environmentId: "env_1", sources });
    expect(session.config?.sources).toEqual(sources);
    expect(JSON.parse(store.getSession("session_abc")!.metadataJson!).config.sources).toEqual(
      sources,
    );
    store.close();
  });

  it("lists environments with the beta header and caches them", async () => {
    let calls = 0;
    const { client } = makeClient(() => {
      calls += 1;
      return json({
        data: [
          {
            id: "env_1",
            name: "Default",
            description: "",
            config: { type: "anthropic_cloud", networking: { type: "unrestricted" } },
          },
          {
            id: "env_2",
            name: "Old",
            archived_at: "2026-01-01",
            config: { type: "anthropic_cloud" },
          },
        ],
      });
    });
    const first = await client.listEnvironments();
    const second = await client.listEnvironments();
    expect(first.map((env) => env.name)).toEqual(["Default", "Old"]);
    expect(first[1]!.archived).toBe(true);
    expect(second.length).toBe(2);
    expect(calls).toBe(1);
  });

  it("dedupes cloud and bridge rows in the session list", async () => {
    const { client } = makeClient(() =>
      json({
        data: [
          { id: "cse_1", environment_kind: "bridge", status: "active" },
          { id: "cse_1", environment_kind: "anthropic_cloud", status: "active", title: "Cloud" },
          { id: "cse_2", environment_kind: "anthropic_cloud", status: "active" },
        ],
        next_cursor: "next",
        resume_token: "resume",
      }),
    );
    const result = await client.listSessions();
    expect(result.sessions.map((session) => session.id)).toEqual(["cse_1", "cse_2"]);
    expect(result.sessions[0]!.environmentKind).toBe("anthropic_cloud");
    expect(result.sessions[0]!.title).toBe("Cloud");
    expect(result.resumeToken).toBe("resume");
    expect(result.nextCursor).toBe("next");
  });

  it("sends a user message in the observed payload shape", async () => {
    const { client, requests } = makeClient(() =>
      json({ results: [{ event_id: "evt-1", sequence_num: "8", duplicate: false }] }),
    );
    const acks = await client.sendUserMessage("session_abc", "hello", { uuid: "user-uuid-1" });
    expect(acks).toEqual([{ eventId: "evt-1", sequenceNum: "8", duplicate: false }]);
    const request = requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toContain("/v1/code/sessions/session_abc/events");
    expect(request.body).toEqual({
      session_id: "session_abc",
      events: [
        {
          payload: {
            type: "user",
            uuid: "user-uuid-1",
            message: { role: "user", content: [{ type: "text", text: "hello" }] },
            parent_tool_use_id: null,
          },
        },
      ],
    });
  });

  it("sends text and image content blocks in a user event", async () => {
    const { client, requests } = makeClient(() =>
      json({ results: [{ event_id: "evt-img", sequence_num: "9", duplicate: false }] }),
    );
    await client.sendUserMessage(
      "session_abc",
      [
        { type: "text", text: "What is in this image?" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "AQIDBA==" },
        },
      ],
      { uuid: "user-uuid-img" },
    );
    expect(requests[0]!.body).toEqual({
      session_id: "session_abc",
      events: [
        {
          payload: {
            type: "user",
            uuid: "user-uuid-img",
            message: {
              role: "user",
              content: [
                { type: "text", text: "What is in this image?" },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "AQIDBA==" },
                },
              ],
            },
            parent_tool_use_id: null,
          },
        },
      ],
    });
  });

  it("normalizes SDK user messages and rejects unsupported attachments clearly", async () => {
    const { client, requests } = makeClient(() =>
      json({ results: [{ event_id: "evt-sdk", sequence_num: "10", duplicate: false }] }),
    );
    await client.sendSdkUserMessage("session_abc", {
      type: "user",
      uuid: "sdk-uuid",
      parent_tool_use_id: null,
      message: { role: "user", content: "plain text" },
    });
    expect(requests[0]!.body).toMatchObject({
      events: [
        {
          payload: {
            type: "user",
            uuid: "sdk-uuid",
            message: { role: "user", content: [{ type: "text", text: "plain text" }] },
            parent_tool_use_id: null,
          },
        },
      ],
    });

    let error: unknown;
    try {
      await client.sendUserMessage("session_abc", [
        {
          type: "image",
          source: { type: "base64", media_type: "image/heic", data: "AQIDBA==" },
        } as never,
      ]);
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(ClaudeCloudError);
    expect((error as ClaudeCloudError).kind).toBe("protocol");
    expect((error as Error).message).toContain("Unsupported cloud image media type 'image/heic'");
    expect(requests).toHaveLength(1);

    await expect(
      client.sendUserMessage("session_abc", [
        { type: "document", source: { type: "base64" } } as never,
      ]),
    ).rejects.toThrow("Unsupported cloud user content block type 'document'");
    expect(requests).toHaveLength(1);
  });

  it("posts AskUserQuestion answers as a control_response", async () => {
    const { client, requests } = makeClient(() =>
      json({ results: [{ event_id: "evt-2", sequence_num: "23", duplicate: false }] }),
    );
    await client.answerCanUseTool("session_abc", "req-1", {
      behavior: "allow",
      updatedInput: { answers: { "Which color?": "Blue" } },
    });
    expect(requests[0]!.body).toEqual({
      session_id: "session_abc",
      events: [
        {
          payload: {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: "req-1",
              response: {
                behavior: "allow",
                updatedInput: { answers: { "Which color?": "Blue" } },
              },
            },
          },
        },
      ],
    });
  });

  it("sends interrupt, model and permission controls as control_request events", async () => {
    const { client, requests } = makeClient(() =>
      json({ results: [{ event_id: "evt-3", sequence_num: "30", duplicate: false }] }),
    );
    const interruptId = await client.interrupt("session_abc");
    await client.setModel("session_abc", null);
    await client.setPermissionMode("session_abc", "plan");
    expect(requests[0]!.body).toMatchObject({
      events: [
        {
          payload: {
            type: "control_request",
            request_id: interruptId,
            request: { subtype: "interrupt" },
          },
        },
      ],
    });
    expect(requests[1]!.body).toMatchObject({
      events: [
        { payload: { type: "control_request", request: { subtype: "set_model", model: null } } },
      ],
    });
    expect(requests[2]!.body).toMatchObject({
      events: [
        {
          payload: {
            type: "control_request",
            request: { subtype: "set_permission_mode", mode: "plan" },
          },
        },
      ],
    });
  });

  it("fetches events ascending after a cursor and ingests into the store", async () => {
    const store = new CloudStore({ path: ":memory:" });
    store.linkSession("native-1", "cse_events", "thread-1");
    const eventBodies = [
      {
        sequence_num: "1",
        event_id: "e1",
        event_type: "user",
        payload: { type: "user", message: { role: "user", content: [] } },
      },
      {
        sequence_num: "2",
        event_id: "e2",
        event_type: "assistant",
        payload: { type: "assistant", message: { role: "assistant", content: [] } },
      },
      {
        sequence_num: "3",
        event_id: "e3",
        event_type: "result",
        payload: { type: "result", subtype: "success" },
      },
    ];
    let skippedOnce = false;
    const { client, requests } = makeClient(
      (request) => {
        const url = new URL(request.url);
        const cursor = Number(url.searchParams.get("cursor") ?? "0");
        let data: ReadonlyArray<unknown> = [];
        if (cursor === 0) data = [eventBodies[0]];
        else if (cursor === 1) {
          if (!skippedOnce) {
            // Simulate a transient gap: the next event visible is 3 while 2 is still missing.
            skippedOnce = true;
            data = [eventBodies[2]];
          } else {
            data = [eventBodies[1], eventBodies[2]];
          }
        }
        return json({ data, resume_cursor: data.length === 0 ? undefined : "3" });
      },
      { store },
    );
    const first = await client.ingestEvents("cse_events");
    expect(first.cursor).toBe(1);
    expect(first.events.length).toBe(1);
    expect(new URL(requests[0]!.url).searchParams.get("sort_order")).toBe("asc");
    expect(new URL(requests[0]!.url).searchParams.get("cursor")).toBeNull();

    // Next ingest asks after cursor 1 and sees a gap (3 instead of 2): stored, cursor stays, gap flagged.
    const second = await client.ingestEvents("cse_events");
    expect(new URL(requests[1]!.url).searchParams.get("cursor")).toBe("1");
    expect(second.cursor).toBe(1);
    expect(second.gap).toBe(true);
    expect(store.eventCount("cse_events")).toBe(2);

    // Reconcile walks from 0 and fills the contiguous prefix.
    const reconciled = await client.reconcileEvents("cse_events");
    expect(reconciled.events.length).toBe(3);
    expect(reconciled.cursor).toBe(3);
    expect(store.getEvents("cse_events").map((event) => event.sequenceNum)).toEqual([
      "1",
      "2",
      "3",
    ]);
    store.close();
  });

  it("consumes SSE session events and reconnects with Last-Event-ID without duplicates", async () => {
    const first = [
      ":keepalive\n\n",
      'event: session_update\ndata: {"id":"cse_stream"}\n\n',
      clientEventFrame(1, { type: "assistant", message: { role: "assistant", content: [] } }, "1"),
      // Wrapped envelope shape is accepted too.
      `id: 2\nevent: client_event\ndata: ${JSON.stringify({
        client_event: {
          sequence_num: "2",
          event_id: "e2",
          event_type: "result",
          source: "worker",
          payload: { type: "result", subtype: "success" },
        },
      })}\n\n`,
    ].join("");
    const second = [
      clientEventFrame(2, { type: "result", subtype: "success" }),
      'event: ephemeral_event\ndata: {"sequence_num":"99","payload":{"type":"assistant"}}\n\n',
      clientEventFrame(3, { type: "assistant", message: { role: "assistant", content: [] } }),
    ].join("");
    let streamCalls = 0;
    const { client, requests } = makeClient(() => {
      streamCalls += 1;
      if (streamCalls === 1) return sse(first);
      if (streamCalls === 2) return sse(second);
      return json({}, 404);
    });

    const events = [];
    for await (const event of client.streamSessionEventEnvelopes("cse_stream", {
      fromSequenceNum: 0,
      maxReconnects: 1,
    })) {
      events.push(event);
    }
    expect(events.map((event) => event.sequenceNum)).toEqual(["1", "2", "3"]);
    expect(events.map((event) => event.payload.type)).toEqual(["assistant", "result", "assistant"]);
    expect(requests.length).toBe(2);
    const firstUrl = new URL(requests[0]!.url);
    expect(firstUrl.pathname).toBe("/v1/code/sessions/cse_stream/events/stream");
    expect(firstUrl.searchParams.get("from_sequence_num")).toBe("0");
    expect(requests[0]!.headers.get("last-event-id")).toBe("0");
    const secondUrl = new URL(requests[1]!.url);
    expect(secondUrl.searchParams.get("from_sequence_num")).toBe("2");
    expect(requests[1]!.headers.get("last-event-id")).toBe("2");
  });

  it("ends an open stream as soon as it is aborted, without waiting for the next frame", async () => {
    let bodySignal: AbortSignal | null | undefined;
    const abort = new AbortController();
    const client = new ClaudeCloudClient({
      transport: "ios",
      deviceId: "device-test",
      tokenProvider: () => ({ token: "token-test" }),
      minSpacingMs: 0,
      fetch: (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        bodySignal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            bodySignal?.addEventListener("abort", () => controller.error(bodySignal?.reason));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch,
    });
    let opened = 0;
    const events = [];
    for await (const event of client.streamSessionEventEnvelopes("cse_stream", {
      fromSequenceNum: 0,
      signal: abort.signal,
      onOpen: () => {
        opened += 1;
        queueMicrotask(() => abort.abort());
      },
    })) {
      events.push(event);
    }
    expect(events).toEqual([]);
    expect(opened).toBe(1);
    expect(bodySignal?.aborted).toBe(true);
  });

  it("ends a single-connection stream on close and throws rejections for polling fallback", async () => {
    const { client, requests } = makeClient(() =>
      sse(clientEventFrame(1, { type: "assistant", message: { role: "assistant", content: [] } })),
    );
    const events = [];
    for await (const event of client.streamSessionEventEnvelopes("cse_stream", {
      fromSequenceNum: 0,
      maxReconnects: 0,
    })) {
      events.push(event);
    }
    expect(events.map((event) => event.sequenceNum)).toEqual(["1"]);
    expect(requests.length).toBe(1);

    const rejecting = makeClient(() => json({ error: { message: "no stream" } }, 404));
    await expect(
      (async () => {
        for await (const _event of rejecting.client.streamSessionEventEnvelopes("cse_stream", {
          fromSequenceNum: 0,
          maxReconnects: 0,
        })) {
          // no events
        }
      })(),
    ).rejects.toMatchObject({ status: 404, kind: "not_found" });
  });

  it("exposes poll profiles and budgets", () => {
    expect(parsePollProfile(undefined)).toBe("polite");
    expect(parsePollProfile("fast")).toBe("fast");
    expect(parsePollProfile("bogus")).toBe("polite");
    expect(POLL_PROFILES.polite.runningMs).toBe(2_000);
    expect(POLL_PROFILES.fast.runningMs).toBeLessThan(POLL_PROFILES.polite.runningMs);
    const { client } = makeClient(() => json({}));
    expect(client.pollIntervalMs({ workerStatus: "running" })).toBe(2_000);
    expect(client.pollIntervalMs({ workerStatus: "requires_action" })).toBe(2_500);
    expect(client.pollIntervalMs({ workerStatus: "idle" })).toBe(10_000);
    expect(client.pollIntervalMs({ workerStatus: "idle", idleSettled: true })).toBe(60_000);
  });

  it("pauses all requests with pause() until resume()", async () => {
    const { client, requests } = makeClient(() => json({ data: [], resume_token: "resume" }));
    expect(client.isPaused).toBe(false);
    client.pause();
    expect(client.isPaused).toBe(true);
    expect(client.stats().paused).toBe(true);

    let settled = false;
    const pending = client.listSessions({ fresh: true }).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    expect(requests).toHaveLength(0);

    client.resume();
    await pending;
    expect(settled).toBe(true);
    expect(client.isPaused).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("maps historical events into user, assistant, reasoning and tool transcript entries", () => {
    const rawEvents: Array<Record<string, unknown>> = [
      {
        sequence_num: "1",
        event_type: "user",
        source: "client",
        created_at: "2026-12-22T00:00:01.000Z",
        payload: {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "Run echo hello" }] },
        },
      },
      {
        sequence_num: "2",
        event_type: "system",
        source: "worker",
        created_at: "2026-12-22T00:00:02.000Z",
        payload: {
          type: "system",
          subtype: "init",
          session_id: "11111111-1111-4111-8111-111111111111",
        },
      },
      {
        sequence_num: "3",
        event_type: "assistant",
        source: "worker",
        created_at: "2026-12-22T00:00:03.000Z",
        payload: {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Need a command." },
              { type: "text", text: "Running it." },
              {
                type: "tool_use",
                id: "toolu_01",
                name: "Bash",
                input: { command: "echo hello" },
              },
              {
                type: "tool_use",
                id: "toolu_02",
                name: "Read",
                input: { file_path: "/tmp/a" },
              },
            ],
          },
        },
      },
      {
        sequence_num: "4",
        event_type: "user",
        source: "worker",
        created_at: "2026-12-22T00:00:04.000Z",
        payload: {
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_01", content: "hello", is_error: false },
              { type: "tool_result", tool_use_id: "toolu_02", content: "nope", is_error: true },
            ],
          },
        },
      },
      {
        sequence_num: "5",
        event_type: "assistant",
        source: "worker",
        created_at: "2026-12-22T00:00:05.000Z",
        payload: {
          type: "assistant",
          parent_tool_use_id: "toolu_01",
          message: { role: "assistant", content: [{ type: "text", text: "Subagent note" }] },
        },
      },
      {
        sequence_num: "6",
        event_type: "result",
        source: "worker",
        created_at: "2026-12-22T00:00:06.000Z",
        payload: { type: "result", subtype: "success", result: "Done." },
      },
    ];
    const events = rawEvents
      .map(normalizeEvent)
      .filter((event): event is NonNullable<typeof event> => event !== undefined);
    expect(transcriptFromEvents(events)).toEqual({
      nativeSessionId: "11111111-1111-4111-8111-111111111111",
      entries: [
        { type: "user", text: "Run echo hello", createdAt: "2026-12-22T00:00:01.000Z" },
        { type: "reasoning", text: "Need a command.", createdAt: "2026-12-22T00:00:03.000Z" },
        { type: "assistant", text: "Running it.", createdAt: "2026-12-22T00:00:03.000Z" },
        {
          type: "tool",
          toolUseId: "toolu_01",
          toolName: "Bash",
          input: { command: "echo hello" },
          output: "hello",
          isError: false,
          createdAt: "2026-12-22T00:00:03.000Z",
          completedAt: "2026-12-22T00:00:04.000Z",
        },
        {
          type: "tool",
          toolUseId: "toolu_02",
          toolName: "Read",
          input: { file_path: "/tmp/a" },
          output: "nope",
          isError: true,
          createdAt: "2026-12-22T00:00:03.000Z",
          completedAt: "2026-12-22T00:00:04.000Z",
        },
      ],
    });
  });

  it("paginates and ingests session history for import", async () => {
    const store = new CloudStore({ path: ":memory:" });
    const allEvents = [
      {
        sequence_num: "1",
        event_id: "e1",
        event_type: "user",
        payload: {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "One" }] },
        },
      },
      {
        sequence_num: "2",
        event_id: "e2",
        event_type: "assistant",
        payload: {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "Two" }] },
        },
      },
      {
        sequence_num: "3",
        event_id: "e3",
        event_type: "assistant",
        payload: {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "Three" }] },
        },
      },
    ];
    const { client, requests } = makeClient(
      (request) => {
        if (request.url.includes("/events")) {
          const url = new URL(request.url);
          const cursor = Number(url.searchParams.get("cursor") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "200");
          const page = allEvents
            .filter((event) => Number(event.sequence_num) > cursor)
            .slice(0, limit);
          return json({ data: page });
        }
        return json({
          response_shape: {
            id: "cse_abc",
            status: "active",
            environment_kind: "anthropic_cloud",
            title: "Imported",
            config: { model: "claude-sonnet-5-5" },
          },
        });
      },
      { store },
    );
    const imported = await client.loadSessionForImport("cse_abc", { limit: 2 });
    expect(imported.sessionId).toBe("session_abc");
    expect(imported.session.title).toBe("Imported");
    expect(imported.events.map((event) => event.sequenceNum)).toEqual(["1", "2", "3"]);
    expect(
      imported.transcript.map((entry) => (entry.type === "tool" ? entry.toolName : entry.text)),
    ).toEqual(["One", "Two", "Three"]);
    expect(store.eventCount("session_abc")).toBe(3);
    expect(requests.filter((request) => request.url.includes("/events")).length).toBe(2);
    store.close();
  });

  it("reports clear import errors for missing, archived and non-cloud sessions", async () => {
    expect(normalizeCloudSessionId("cse_abc123")).toBe("session_abc123");
    expect(normalizeCloudSessionId("session_abc123")).toBe("session_abc123");
    const errors: Array<CloudSessionImportError> = [];
    for (const [status, body] of [
      [404, { error: { type: "not_found_error", message: "missing" } }],
      [200, { response_shape: { id: "cse_arch", status: "archived" } }],
      [
        200,
        {
          response_shape: {
            id: "cse_bridge",
            status: "active",
            environment_kind: "bridge",
          },
        },
      ],
    ] as const) {
      const { client } = makeClient(() => json(body, status));
      errors.push(await client.getSessionForImport("cse_x").catch((error) => error));
    }
    expect(errors.map((error) => error.code)).toEqual(["missing", "archived", "not_cloud"]);
    expect(errors.map((error) => error.message)).toEqual([
      "Cloud session session_x was not found.",
      "Cloud session session_arch is archived. Unarchive it in Claude before importing.",
      "Session session_bridge is not a Claude Code cloud session (environment kind: bridge).",
    ]);
  });

  it("archives and renames sessions", async () => {
    const { client, requests } = makeClient((request) => {
      if (request.url.includes("/archive")) {
        return json({ session: { id: "cse_abc", status: "archived" } });
      }
      return json({});
    });
    await client.renameSession("cse_abc", "New title");
    await client.archiveSession("cse_abc");
    expect(requests[0]!.method).toBe("PUT");
    expect(requests[0]!.body).toEqual({ title: "New title" });
    expect(requests[1]!.method).toBe("POST");
    expect(requests[1]!.url).toContain("/v1/code/sessions/cse_abc/archive");
  });

  it("keeps a confirmed archive state when a session read from before it answers late", async () => {
    let status = "active";
    let release: (() => void) | undefined;
    let held = false;
    const store = new CloudStore({ path: ":memory:" });
    const { client } = makeClient(
      async (request) => {
        if (request.method === "POST") {
          status = request.url.endsWith("/unarchive") ? "active" : "archived";
          return json({});
        }
        const response = json({ response_shape: { id: "session_abc", status } });
        if (held) await new Promise<void>((resolve) => (release = resolve));
        return response;
      },
      { store, now: () => 0 },
    );
    const change = {
      archive: () => client.archiveSession("session_abc"),
      unarchive: () => client.unarchiveSession("session_abc"),
    };
    for (const [action, archived] of [
      ["archive", true],
      ["unarchive", false],
    ] as const) {
      held = true;
      release = undefined;
      const late = client.getSession("session_abc", { fresh: true });
      await expect.poll(() => release).toBeDefined();
      held = false;
      await change[action]();
      release!();
      await late;
      expect(store.getSession("session_abc")?.archived).toBe(archived);
      // The late answer must not be served from the cache either.
      expect((await client.getSession("session_abc")).status).toBe(
        archived ? "archived" : "active",
      );
      expect(store.getSession("session_abc")?.archived).toBe(archived);
      expect(client.gateway.stats().cacheEntries).toBe(1);
    }

    // Someone reopens the session in Claude, and a newer read sees that before the late one answers.
    held = true;
    release = undefined;
    const late = client.getSession("session_abc", { fresh: true });
    await expect.poll(() => release).toBeDefined();
    held = false;
    await client.archiveSession("session_abc");
    status = "active";
    await client.getSession("session_abc", { fresh: true });
    release!();
    await late;
    expect(store.getSession("session_abc")?.archived).toBe(false);
    store.close();
  });

  it("treats unarchiving an active session as done but reports other failures", async () => {
    const { client } = makeClient((request) =>
      json({ error: { message: "nope" } }, request.url.includes("cse_active") ? 409 : 404),
    );
    await expect(client.unarchiveSession("cse_active")).resolves.toBeUndefined();
    await expect(client.unarchiveSession("cse_gone")).rejects.toMatchObject({ kind: "not_found" });
  });
});

describe("ClaudeCloudClient auth sources", () => {
  const NO_CLI_HOME = "/nonexistent-kiteport-client-test-home";
  const TEST_NOW = 1_800_000_000_000;

  function browserRecord(expiresAt: number, refreshToken?: string): BrowserOAuthRecord {
    return {
      credentials: {
        accessToken: "browser-token",
        ...(refreshToken !== undefined ? { refreshToken } : {}),
        expiresAt,
        subscriptionType: "max",
        organizationUuid: "org-browser",
        accountUuid: "account-browser",
        source: "browser",
      },
      account: {
        emailAddress: "browser@example.com",
        organizationName: "Browser Org",
        organizationUuid: "org-browser",
        subscriptionType: "max",
      },
    };
  }

  async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-client-test-"));
    try {
      await run(home);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  }

  it("reports browser-derived auth, account and plan without CLI credentials", async () => {
    await withTempHome(async (home) => {
      writeBrowserOAuthRecord(home, browserRecord(TEST_NOW + 3_600_000, "refresh-token"));
      const client = new ClaudeCloudClient({
        homeDir: home,
        deviceId: "device-test",
        transport: "ios",
        oauthOptions: { platform: "linux", env: {}, homedir: NO_CLI_HOME },
        fetch: (async () => json({})) as typeof fetch,
        now: () => TEST_NOW,
        minSpacingMs: 0,
        sleep: async () => {},
      });
      const status = client.accountStatus();
      expect(status.authenticated).toBe(true);
      expect(status.expired).toBe(false);
      expect(status.source).toBe("browser");
      expect(status.email).toBe("browser@example.com");
      expect(status.plan).toBe("Max");
      expect(status.organizationUuid).toBe("org-browser");
      expect(status.organizationName).toBe("Browser Org");
    });
  });

  it("reports a missing login and rejects API calls with an auth error", async () => {
    await withTempHome(async (home) => {
      let calls = 0;
      const client = new ClaudeCloudClient({
        homeDir: home,
        deviceId: "device-test",
        transport: "ios",
        oauthOptions: { platform: "linux", env: {}, homedir: NO_CLI_HOME },
        fetch: (async () => {
          calls += 1;
          return json({});
        }) as typeof fetch,
        minSpacingMs: 0,
        sleep: async () => {},
      });
      const status = client.accountStatus();
      expect(status.authenticated).toBe(false);
      expect(status.expired).toBe(false);
      expect(status.source).toBe("none");
      await expect(client.listEnvironments()).rejects.toMatchObject({ kind: "auth" });
      expect(calls).toBe(0);
    });
  });

  it("reports an expired browser login without a refresh token and rejects API calls", async () => {
    await withTempHome(async (home) => {
      writeBrowserOAuthRecord(home, browserRecord(TEST_NOW - 600_000));
      const client = new ClaudeCloudClient({
        homeDir: home,
        deviceId: "device-test",
        transport: "ios",
        oauthOptions: { platform: "linux", env: {}, homedir: NO_CLI_HOME },
        fetch: (async () => json({})) as typeof fetch,
        now: () => TEST_NOW,
        minSpacingMs: 0,
        sleep: async () => {},
      });
      const status = client.accountStatus();
      expect(status.authenticated).toBe(false);
      expect(status.expired).toBe(true);
      expect(status.source).toBe("browser");
      await expect(client.listEnvironments()).rejects.toThrow(/login has expired/i);
    });
  });

  it("refreshes an expired browser login before the next API request and persists it", async () => {
    await withTempHome(async (home) => {
      const now = 1_800_000_000_000;
      writeBrowserOAuthRecord(home, browserRecord(now - 600_000, "old-refresh-token"));
      const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ url, headers, body });
        if (url === "https://platform.claude.com/v1/oauth/token") {
          return json({
            access_token: "refreshed-token",
            refresh_token: "rotated-refresh-token",
            expires_in: 28_800,
            scope: "user:profile user:sessions:claude_code",
            organization: { uuid: "org-browser", name: "Browser Org" },
            account: { uuid: "account-browser", email_address: "browser@example.com" },
          });
        }
        if (url.includes("/v1/environments")) return json({ data: [] });
        return json({}, 404);
      }) as typeof fetch;
      const client = new ClaudeCloudClient({
        homeDir: home,
        deviceId: "device-test",
        transport: "ios",
        oauthOptions: { platform: "linux", env: {}, homedir: NO_CLI_HOME },
        fetch: fetchImpl,
        now: () => now,
        minSpacingMs: 0,
        sleep: async () => {},
      });
      expect(client.accountStatus().authenticated).toBe(true);
      await client.listEnvironments({ fresh: true });
      expect(requests.length).toBe(2);
      expect(requests[0]!.url).toBe("https://platform.claude.com/v1/oauth/token");
      expect(requests[0]!.body).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "old-refresh-token",
      });
      expect(requests[1]!.headers.get("authorization")).toBe("Bearer refreshed-token");
      expect(requests[1]!.headers.get("x-organization-uuid")).toBe("org-browser");
      const stored = readBrowserOAuthRecord(home);
      expect(stored?.credentials.accessToken).toBe("refreshed-token");
      expect(stored?.credentials.refreshToken).toBe("rotated-refresh-token");
      expect(stored?.credentials.expiresAt).toBe(now + 28_800_000);
      expect(stored?.account.emailAddress).toBe("browser@example.com");
    });
  });

  it("keeps a valid CLI keychain login ahead of browser-derived credentials", async () => {
    await withTempHome(async (home) => {
      writeBrowserOAuthRecord(home, browserRecord(TEST_NOW + 3_600_000, "refresh-token"));
      const client = new ClaudeCloudClient({
        homeDir: home,
        deviceId: "device-test",
        transport: "ios",
        oauthOptions: {
          platform: "darwin",
          env: {},
          homedir: NO_CLI_HOME,
          readKeychain: () =>
            JSON.stringify({
              claudeAiOauth: {
                accessToken: "keychain-token",
                expiresAt: TEST_NOW + 3_600_000,
                subscriptionType: "pro",
              },
            }),
        },
        fetch: (async () => json({})) as typeof fetch,
        now: () => TEST_NOW,
        minSpacingMs: 0,
        sleep: async () => {},
      });
      const status = client.accountStatus();
      expect(status.authenticated).toBe(true);
      expect(status.source).toBe("keychain");
      expect(status.plan).toBe("Pro");
    });
  });
});
