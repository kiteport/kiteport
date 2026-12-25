// oxlint-disable effecttsgo/node-builtin-import -- test writes and reads a temporary Kiteport home
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import { ClaudeCloudClient, CloudStore, type CloudEventEnvelope } from "@kiteport/claude-cloud";

import { ClientConnectionCoordinator } from "./ClientConnectionCoordinator.ts";
import { CloudSessionArchiver } from "./CloudSessionArchiver.ts";
import {
  cloudClaudeConfigDir,
  cloudSubagentLaunchToolUseId,
  cloudSubagentModel,
  decodeCloudMcpServerStatuses,
  ensureCloudTranscript,
  makeCloudQueryRunner,
  type CloudQueryRunnerOptions,
} from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";
import { CloudSessionTitles } from "./CloudSessionTitles.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQuerySession,
} from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";

const homes: Array<string> = [];

function makeHome(): string {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-cloud-transcript-"));
  homes.push(home);
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("ensureCloudTranscript", () => {
  it("writes one user marker where upstream's Claude resume preflight looks", () => {
    const home = makeHome();
    const nativeSessionId = "4698227b-8087-5de7-af5e-d28358e25f28";

    ensureCloudTranscript(home, nativeSessionId);

    const transcriptPath = NodePath.join(
      cloudClaudeConfigDir(home),
      "projects",
      "kiteport-cloud",
      `${nativeSessionId}.jsonl`,
    );
    const lines = NodeFS.readFileSync(transcriptPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: "user",
      sessionId: nativeSessionId,
    });
  });

  it("keeps an existing transcript untouched", () => {
    const home = makeHome();
    const nativeSessionId = "c0ffee00-0000-4000-8000-000000000001";
    ensureCloudTranscript(home, nativeSessionId);
    const transcriptPath = NodePath.join(
      cloudClaudeConfigDir(home),
      "projects",
      "kiteport-cloud",
      `${nativeSessionId}.jsonl`,
    );
    NodeFS.writeFileSync(transcriptPath, '{"type":"assistant"}\n');

    ensureCloudTranscript(home, nativeSessionId);

    expect(NodeFS.readFileSync(transcriptPath, "utf8")).toBe('{"type":"assistant"}\n');
  });
});

const isClaudeRunnerError = Schema.is(ClaudeAgentSdkQueryRunnerError);

const requireError = (cause: unknown) =>
  cause instanceof Error ? cause : new Error(String(cause));

const event = (
  sequence: number,
  source: string,
  payload: Record<string, unknown>,
): CloudEventEnvelope => ({
  eventId: `event-${sequence}`,
  eventType: String(payload.type ?? "unknown"),
  sequenceNum: String(sequence),
  source,
  payload,
  raw: {},
});

const subagentEvents = (): ReadonlyArray<CloudEventEnvelope> => [
  event(1, "worker", {
    type: "system",
    subtype: "task_started",
    task_id: "task-1",
    tool_use_id: "toolu_launch",
    description: "Child task",
    prompt: "Reply child-pong",
  }),
  event(2, "worker", {
    type: "user",
    agent_id: "task-1",
    parent_tool_use_id: "toolu_launch",
    message: { role: "user", content: [{ type: "text", text: "Reply child-pong" }] },
  }),
  event(3, "worker", {
    type: "assistant",
    agent_id: "task-1",
    parent_tool_use_id: "toolu_launch",
    message: {
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "child-pong" }],
    },
  }),
  event(4, "worker", {
    type: "user",
    parent_tool_use_id: null,
    tool_use_result: { agentId: "task-1", resolvedModel: "claude-sonnet-5-5" },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_launch" }] },
  }),
];

describe("cloud subagent event mapping", () => {
  it("prefers the first subagent message parent over task_started for resumed agents", () => {
    const events = [
      event(1, "worker", {
        type: "system",
        subtype: "task_started",
        task_id: "task-1",
        tool_use_id: "toolu_send_message",
      }),
      event(2, "worker", {
        type: "user",
        agent_id: "task-1",
        parent_tool_use_id: "toolu_launch",
      }),
    ];
    expect(cloudSubagentLaunchToolUseId(events, "task-1")).toBe("toolu_launch");
  });

  it("falls back to task_started when the prompt has no parent tool_use_id", () => {
    const events = [
      event(1, "worker", {
        type: "system",
        subtype: "task_started",
        task_id: "task-1",
        tool_use_id: "toolu_launch",
      }),
    ];
    expect(cloudSubagentLaunchToolUseId(events, "task-1")).toBe("toolu_launch");
    expect(cloudSubagentLaunchToolUseId(events, "missing")).toBeNull();
  });

  it("reads the subagent model from frames, then the tool_result resolvedModel fallback", () => {
    expect(cloudSubagentModel(subagentEvents(), "task-1")).toBe("claude-sonnet-5-5");
    const withoutFrame = subagentEvents().filter(
      (item) => !(item.payload.type === "assistant" && item.payload.agent_id === "task-1"),
    );
    expect(cloudSubagentModel(withoutFrame, "task-1")).toBe("claude-sonnet-5-5");
    expect(cloudSubagentModel(subagentEvents(), "missing")).toBeNull();
  });
});

describe("cloud MCP control responses", () => {
  it("maps cloud mcp_status rows and strips server config", () => {
    const statuses = decodeCloudMcpServerStatuses({
      mcpServers: [
        {
          name: "claude-artifacts",
          status: "connected",
          scope: "dynamic",
          source: "dynamic",
          serverInfo: { name: "artifacts", version: "0.2.0" },
          config: { headers: { authorization: "secret" } },
          tools: [
            {
              name: "read_file",
              annotations: { readOnly: true, destructive: false },
              _meta: { ui: { visibility: ["model"] } },
            },
            { name: "authorize_upload", annotations: {} },
          ],
        },
      ],
    });
    expect(statuses).toEqual([
      {
        name: "claude-artifacts",
        status: "connected",
        scope: "dynamic",
        source: "dynamic",
        serverInfo: { name: "artifacts", version: "0.2.0" },
        tools: [
          {
            name: "read_file",
            annotations: { readOnly: true, destructive: false },
            _meta: { ui: { visibility: ["model"] } },
          },
          { name: "authorize_upload" },
        ],
      },
    ]);
  });
});

interface FakeClient {
  readonly events: Array<CloudEventEnvelope>;
  nextSequence: number;
  sentRequests: Array<Record<string, unknown>>;
  responseFor: (request: Record<string, unknown>) => unknown;
  failRequests: boolean;
  createSession: (input: { environmentId: string }) => Promise<{ id: string }>;
  fetchEvents: (
    sessionId: string,
    afterSeq: number,
  ) => Promise<{ events: ReadonlyArray<CloudEventEnvelope>; resumeCursor?: number }>;
  pollIntervalMs: () => number;
  sendControlRequest: (
    sessionId: string,
    request: Record<string, unknown>,
    requestId?: string,
  ) => Promise<string>;
  setPermissionMode: (sessionId: string, mode: string) => Promise<string>;
  applyFlagSettings: (sessionId: string, settings: Record<string, unknown>) => Promise<string>;
}

function makeRunner() {
  const store = new CloudStore({ path: ":memory:" });
  const client: FakeClient = {
    events: [],
    nextSequence: 1,
    sentRequests: [],
    responseFor: () => ({}),
    failRequests: false,
    async createSession(input) {
      expect(input.environmentId).toBe("env_test");
      return { id: "session_test" };
    },
    async fetchEvents(_sessionId, afterSeq) {
      return {
        events: client.events.filter((item) => Number(item.sequenceNum) > afterSeq),
      };
    },
    pollIntervalMs: () => 60_000,
    async sendControlRequest(_sessionId, request, requestId) {
      client.sentRequests.push(request);
      if (client.failRequests) {
        throw new Error(
          "POST /v1/code/sessions/session_test/events → HTTP 400: direct_execution_not_accepted",
        );
      }
      const id = requestId ?? "missing-request-id";
      const sequence = client.nextSequence++;
      client.events.push(
        event(sequence, "worker", {
          type: "control_response",
          response: {
            subtype: "success",
            request_id: id,
            response: client.responseFor(request),
          },
        }),
      );
      return id;
    },
    async setPermissionMode() {
      return "ok";
    },
    async applyFlagSettings() {
      return "ok";
    },
  };
  const coordinator = new ClientConnectionCoordinator();
  const runtime: CloudRuntime = {
    config: {
      homeDir: makeHome(),
      storePath: ":memory:",
      transport: "auto",
      pollProfile: "polite",
      environmentId: "env_test",
      defaultModel: "claude-sonnet-5-5",
      sessionScope: "shared",
    },
    store,
    client: client as unknown as CloudRuntime["client"],
    coordinator,
    archiver: new CloudSessionArchiver({
      client: client as unknown as CloudRuntime["client"],
      store,
    }),
    titles: new CloudSessionTitles({
      client: client as unknown as CloudRuntime["client"],
      store,
      coordinator,
    }),
    resolveEnvironmentId: async () => "env_test",
    enableClientPauseGate: () => undefined,
    readUsageLimits: () => ({
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [],
      unavailable: { reason: "probeFailed" },
    }),
    observeRateLimitEvent: () => undefined,
    refreshUsageLimits: () => Promise.resolve(false),
    onUsageLimitsChanged: () => () => undefined,
    close: () => {
      store.close();
    },
  };
  return { runner: makeCloudQueryRunner(runtime), client, store };
}

const openInput = (sessionId = "native-1", threadId = "thread-1") => ({
  threadId: ThreadId.make(threadId),
  providerSessionId: ProviderSessionId.make("provider-session-1"),
  options: {
    model: "claude-sonnet-5-5",
    tools: [],
    permissionMode: "default" as const,
    sessionId,
  },
});

describe("CloudQueryRunner", () => {
  it.effect("resolves subagent lookups from the stored cloud event log", () =>
    Effect.gen(function* () {
      const { runner, store } = makeRunner();
      store.linkSession("native-1", "session_test", "thread-1");
      store.ingestEvents("session_test", subagentEvents());
      yield* Effect.gen(function* () {
        expect(
          yield* runner.subagentLaunchToolUseId({
            sessionId: "native-1",
            agentId: "task-1",
            dir: null,
            environment: {},
            threadId: ThreadId.make("thread-1"),
            providerSessionId: ProviderSessionId.make("provider-session-1"),
          }),
        ).toBe("toolu_launch");
        expect(
          yield* runner.subagentModel({
            sessionId: "native-1",
            agentId: "task-1",
            dir: null,
            environment: {},
            threadId: ThreadId.make("thread-1"),
            providerSessionId: ProviderSessionId.make("provider-session-1"),
          }),
        ).toBe("claude-sonnet-5-5");
        expect(
          yield* runner.subagentModel({
            sessionId: "unknown-native",
            agentId: "task-1",
            dir: null,
            environment: {},
            threadId: ThreadId.make("unknown-thread"),
            providerSessionId: ProviderSessionId.make("provider-session-1"),
          }),
        ).toBeNull();
      }).pipe(Effect.ensuring(Effect.sync(() => store.close())));
    }),
  );

  it.effect("round-trips MCP status, resource, reconnect, auth and permission controls", () =>
    Effect.gen(function* () {
      const { runner, client, store } = makeRunner();
      client.responseFor = (request) => {
        switch (request.subtype) {
          case "mcp_status":
            return {
              mcpServers: [{ name: "probe", status: "connected", tools: [{ name: "tool" }] }],
            };
          case "mcp_read_resource":
            return { contents: [{ uri: "ui://probe/app", mimeType: "text/html", text: "ok" }] };
          case "mcp_authenticate":
            return { requiresUserAction: true, authUrl: "https://example.test/auth" };
          case "list_permission_rules":
            return { state: { rules: [{ behavior: "allow", rule: "mcp__probe__*" }] } };
          case "mcp_call":
            return { content: [{ type: "text", text: "called" }] };
          default:
            return {};
        }
      };
      const session = yield* runner.open(openInput());
      yield* Effect.gen(function* () {
        expect(yield* session.mcpServerStatus).toEqual([
          { name: "probe", status: "connected", tools: [{ name: "tool" }] },
        ]);
        expect(yield* session.readMcpResource({ server: "probe", uri: "ui://probe/app" })).toEqual({
          contents: [{ uri: "ui://probe/app", mimeType: "text/html", text: "ok" }],
        });
        expect(yield* session.mcpAuthenticate("probe")).toBe("https://example.test/auth");
        yield* session.mcpSubmitOAuthCallbackUrl({
          server: "probe",
          callbackUrl: "https://example.test/callback",
        });
        yield* session.reconnectMcpServer("probe");
        expect(yield* session.listPermissionRules).toEqual([
          { behavior: "allow", rule: "mcp__probe__*" },
        ]);
        expect(
          yield* session.callMcpTool({ tool: "mcp__probe__tool", arguments: { city: "Oslo" } }),
        ).toEqual({ content: [{ type: "text", text: "called" }] });
        expect(client.sentRequests.map((request) => request.subtype)).toEqual([
          "mcp_status",
          "mcp_read_resource",
          "mcp_authenticate",
          "mcp_oauth_callback_url",
          "mcp_reconnect",
          "list_permission_rules",
          "mcp_call",
        ]);
        expect(client.sentRequests.at(-1)).toEqual({
          subtype: "mcp_call",
          tool: "mcp__probe__tool",
          arguments: { city: "Oslo" },
          result_not_for_model: true,
        });
      }).pipe(
        Effect.ensuring(Effect.suspend(() => session.close).pipe(Effect.ignore)),
        Effect.ensuring(Effect.sync(() => store.close())),
      );
    }),
  );

  it.effect("surfaces cloud direct-execution rejection from callMcpTool", () =>
    Effect.gen(function* () {
      const { runner, client, store } = makeRunner();
      client.failRequests = true;
      const session = yield* runner.open(openInput());
      yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(
          session.callMcpTool({ tool: "mcp__probe__tool", arguments: {} }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          expect(isClaudeRunnerError(error)).toBe(true);
          if (isClaudeRunnerError(error)) {
            expect(error.method).toBe("callMcpTool");
            expect(requireError(error.cause).message).toContain("direct_execution_not_accepted");
          }
        }
      }).pipe(
        Effect.ensuring(Effect.suspend(() => session.close).pipe(Effect.ignore)),
        Effect.ensuring(Effect.sync(() => store.close())),
      );
    }),
  );
});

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

function streamEvent(seq: number, payload: Record<string, unknown>): FakeEvent {
  return {
    sequence_num: String(seq),
    event_id: `e${seq}`,
    event_type: String(payload.type ?? "unknown"),
    source: "worker",
    payload,
  };
}

function streamAssistant(text: string): Record<string, unknown> {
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

function streamOpenInput(nativeSessionId: string, threadId: string): ClaudeAgentSdkQueryOpenInput {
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
  const coordinator = new ClientConnectionCoordinator();
  const titles = new CloudSessionTitles({ client, store, coordinator });
  const runtime: CloudRuntime = {
    config: {
      homeDir: makeHome(),
      storePath: ":memory:",
      transport: "ios",
      pollProfile: options.pollProfile ?? "polite",
      environmentId: "env_1",
      defaultModel: "claude-sonnet-5-5",
      sessionScope: "shared",
    },
    store,
    client,
    coordinator,
    archiver: new CloudSessionArchiver({ client, store }),
    titles,
    resolveEnvironmentId: async () => "env_1",
    enableClientPauseGate: () => undefined,
    readUsageLimits: () => ({
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [],
      unavailable: { reason: "probeFailed" },
    }),
    observeRateLimitEvent: () => undefined,
    refreshUsageLimits: () => Promise.resolve(false),
    onUsageLimitsChanged: () => () => undefined,
    close: () => store.close(),
  };
  store.linkSession("native-1", "cse_1", "thread-1");
  const runner = makeCloudQueryRunner(runtime, options.runner);
  return { runner, store, client, requests, titles };
}

describe("CloudQueryRunner on a settled thread", () => {
  it.live("unarchives the cloud session before the next message", () =>
    Effect.gen(function* () {
      const harness = makeHarness((request, init) => {
        if (request.path.endsWith("/events/stream")) {
          return sseResponse("", init, { holdOpen: true });
        }
        if (request.path.endsWith("/events") && request.method === "POST") {
          return jsonResponse({ data: [] });
        }
        return jsonResponse({});
      });
      harness.store.setArchived("cse_1", true);
      const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
      yield* session.offer({
        type: "user",
        message: { role: "user", content: "again" },
        parent_tool_use_id: null,
      } as never);
      yield* session.close;
      const posts = harness.requests
        .filter((request) => request.method === "POST")
        .map((request) => request.path);
      expect(posts).toEqual([
        "/v1/code/sessions/cse_1/unarchive",
        "/v1/code/sessions/cse_1/events",
      ]);
      expect(harness.store.getSession("cse_1")?.archived).toBe(false);
    }),
  );
});

describe("CloudQueryRunner thread titles", () => {
  it.live("titles a new thread over its open session and keeps that title out of Claude", () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const sent: Array<Record<string, unknown>> = [];
      let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
      let sequence = 0;
      const push = (payload: Record<string, unknown>) =>
        feed?.enqueue(encoder.encode(sseFrames([streamEvent(++sequence, payload)])));
      const harness = makeHarness((request, init) => {
        if (request.path.endsWith("/events/stream")) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                feed = controller;
                push({ type: "system", subtype: "init" });
                init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (request.path.endsWith("/events") && request.method === "POST") {
          const { events } = JSON.parse(String(init?.body)) as {
            events: [{ payload: Record<string, unknown> }];
          };
          const { payload } = events[0];
          sent.push(payload);
          push({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: payload.request_id,
              response: { title: "Checkout double charge" },
            },
          });
          return jsonResponse({ results: [] });
        }
        return jsonResponse(request.path === "/v1/sessions" ? { id: "cse_new" } : {});
      });
      // T3 asks for a new thread's title before its cloud session exists.
      const answer = harness.titles.generate({
        threadId: "thread-new",
        description: "Customers are charged twice",
        waitForSession: true,
      });
      const session = yield* harness.runner.open(streamOpenInput("native-new", "thread-new"));
      expect(yield* Effect.promise(() => answer)).toEqual({
        status: "titled",
        title: "Checkout double charge",
      });
      expect(sent.map((payload) => payload.request)).toEqual([
        {
          subtype: "generate_session_title",
          description: "Customers are charged twice",
          persist: false,
        },
      ]);

      harness.titles.rememberGenerated("thread-new", "Checkout double charge");
      yield* session.renameSession("Checkout double charge");
      yield* session.renameSession("Named by hand");
      yield* session.close;
      expect(harness.requests.filter((request) => request.method === "PUT")).toHaveLength(1);
    }),
  );

  /** A thread whose event stream is down and whose session never answers a title request. */
  const makeUnansweredHarness = (send: (init?: RequestInit) => Response | Promise<Response>) =>
    makeHarness((request, init) => {
      if (request.path.endsWith("/events/stream")) return jsonResponse({}, 404);
      if (request.method === "POST") return send(init);
      const started = streamEvent(1, { type: "system", subtype: "init" });
      return jsonResponse({ data: request.url.searchParams.has("cursor") ? [] : [started] });
    });
  /** Let finished fake requests reach the runner; the test clock does not move. */
  const settleRequests = Effect.promise(async () => {
    for (let turn = 0; turn < 10; turn++) {
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it.effect("cancels a title request that is still sending when the session closes", () =>
    Effect.gen(function* () {
      let markSending: (signal: AbortSignal | null | undefined) => void = () => {};
      const sending = new Promise<AbortSignal | null | undefined>((resolve) => {
        markSending = resolve;
      });
      const harness = makeUnansweredHarness((init) => {
        markSending(init?.signal);
        return new Promise(() => {});
      });
      const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
      yield* settleRequests;
      const answer = harness.titles.generate({
        threadId: "thread-1",
        description: "chat",
        waitForSession: false,
      });
      const signal = yield* Effect.promise(() => sending);
      expect(signal?.aborted).toBe(false);
      yield* session.close;
      expect(yield* Effect.promise(() => answer)).toEqual({ status: "unanswered" });
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("stays in the running-thread budget while a title goes unanswered", () =>
    Effect.gen(function* () {
      const harness = makeUnansweredHarness(() => jsonResponse({ results: [] }));
      const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
      yield* settleRequests;
      const answer = harness.titles.generate({
        threadId: "thread-1",
        description: "chat",
        waitForSession: false,
      });
      yield* settleRequests;
      for (let second = 0; second < 60; second++) {
        yield* TestClock.adjust("1 second");
        yield* settleRequests;
      }
      expect(harness.requests.filter((request) => request.method === "POST")).toHaveLength(1);
      expect(harness.requests.length).toBeGreaterThan(25);
      expect(harness.requests.length).toBeLessThanOrEqual(40);
      yield* session.close;
      yield* Effect.promise(() => answer);
    }),
  );
});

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
          streamEvent(1, { type: "system", subtype: "init" }),
          streamEvent(2, streamAssistant("live")),
          streamEvent(3, { type: "result", subtype: "success" }),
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
        const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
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
          streamEvent(1, streamAssistant("polled-1")),
          streamEvent(2, { type: "result", subtype: "success" }),
          streamEvent(3, streamAssistant("streamed-3")),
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
        const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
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
        streamEvent(1, streamAssistant("one")),
        streamEvent(2, streamAssistant("two")),
        streamEvent(3, streamAssistant("three")),
      ];
      const resultEvent = streamEvent(4, { type: "result", subtype: "success" });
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
      const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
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
              streamEvent(1, { type: "system", subtype: "init" }),
              streamEvent(2, { type: "result", subtype: "success" }),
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
      const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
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
