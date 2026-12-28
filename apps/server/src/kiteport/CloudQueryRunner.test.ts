// oxlint-disable effecttsgo/node-builtin-import -- test writes and reads a temporary Kiteport home
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  ClaudeCloudClient,
  CloudStore,
  normalizeSession,
  type CloudEventEnvelope,
} from "@kiteport/claude-cloud";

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
import { outsideWakeRequest } from "./OutsideMessages.ts";
import { CloudSessionTitles } from "./CloudSessionTitles.ts";
import { makeClientFocusReporter, trackThreadView } from "./ThreadRefreshSignals.ts";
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

  it.effect("tells prompts sent outside T3 from its own after the session was closed", () =>
    Effect.gen(function* () {
      const { runner, client, store } = makeRunner();
      const prompt = (sequence: number, uuid: string) =>
        event(sequence, "client", {
          type: "user",
          uuid,
          message: { role: "user", content: [{ type: "text", text: `text of ${uuid}` }] },
        });
      store.linkSession("native-1", "session_test", "thread-1");
      store.markPromptSent("session_test", "from-t3");
      store.ingestEvents("session_test", [prompt(1, "from-t3"), prompt(2, "outside")]);
      client.events.push(
        event(3, "worker", {
          type: "system",
          subtype: "init",
          user_message_uuids: ["from-t3", "outside"],
        }),
      );
      const session = yield* runner.open(openInput());
      yield* Effect.gen(function* () {
        const messages = yield* session.messages.pipe(Stream.take(2), Stream.runCollect);
        const { derive } = yield* IdAllocator.IdAllocatorV2;
        expect(messages.map((message) => message.type)).toEqual(["user", "system"]);
        expect(
          outsideWakeRequest({
            derive,
            driver: ProviderDriverKind.make("claudeAgent"),
            buffered: messages,
          }),
        ).toEqual({ messageId: expect.any(String), detail: "text of outside" });
      }).pipe(
        Effect.ensuring(Effect.suspend(() => session.close).pipe(Effect.ignore)),
        Effect.ensuring(Effect.sync(() => store.close())),
      );
    }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)))),
  );

  it.effect("hands over events that were stored behind a gap when the session was closed", () =>
    Effect.gen(function* () {
      const { runner, client, store } = makeRunner();
      const reply = (sequence: number) =>
        event(sequence, "worker", { type: "assistant", uuid: `reply-${sequence}` });
      store.linkSession("native-1", "session_test", "thread-1");
      store.ingestEvents("session_test", [reply(1), reply(3)]);
      client.events.push(reply(1), reply(2), reply(3));
      const session = yield* runner.open(openInput());
      yield* Effect.gen(function* () {
        const messages = yield* session.messages.pipe(Stream.take(2), Stream.runCollect);
        expect(messages.map((message) => message.uuid)).toEqual(["reply-2", "reply-3"]);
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
    readonly sessionScope?: "shared" | "owned";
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
      sessionScope: options.sessionScope ?? "shared",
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
  return { runner, store, client, requests, runtime, titles };
}

describe("CloudQueryRunner on a new thread", () => {
  it.live("keeps T3's instructions for local agents out of the cloud session", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const harness = makeHarness((request, init) => {
        if (typeof init?.body === "string") sent.push(init.body);
        if (request.path.endsWith("/events/stream")) {
          return sseResponse("", init, { holdOpen: true });
        }
        return jsonResponse(request.path === "/v1/sessions" ? { id: "session_new" } : { data: [] });
      });
      const { options, ...input } = streamOpenInput("native-new", "thread-new");
      const session = yield* harness.runner.open({
        ...input,
        options: {
          ...options,
          systemPrompt: { type: "preset", preset: "claude_code", append: "LOCAL AGENTS ONLY" },
        },
      });
      yield* session.offer({
        type: "user",
        message: { role: "user", content: "hello" },
        parent_tool_use_id: null,
      } as never);
      yield* session.close;
      expect(sent.some((body) => body.includes("hello"))).toBe(true);
      expect(sent.join("\n")).not.toContain("LOCAL AGENTS ONLY");
    }),
  );
});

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
  it.live("says which agent asks for permission, and names none for the main thread", () =>
    Effect.gen(function* () {
      const ask = (seq: number, toolUseId: string, agent: Record<string, string>) =>
        streamEvent(seq, {
          type: "control_request",
          request_id: `request-${seq}`,
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            tool_use_id: toolUseId,
            input: { command: "make" },
            ...agent,
          },
        });
      const harness = makeHarness((request, init) =>
        request.path.endsWith("/events/stream")
          ? sseResponse(
              sseFrames([ask(1, "toolu_main", {}), ask(2, "toolu_agent", { agent_id: "task-1" })]),
              init,
              { holdOpen: true },
            )
          : jsonResponse({ data: [] }),
      );
      const askers = new Map<string, string | undefined>();
      const input = streamOpenInput("native-1", "thread-1");
      const bothAsked = yield* Deferred.make<void>();
      const canUseTool: CanUseTool = async (_tool, _input, { toolUseID, agentID }) => {
        askers.set(toolUseID, agentID);
        if (askers.size === 2) Deferred.doneUnsafe(bothAsked, Effect.void);
        return { behavior: "deny", message: "no" };
      };
      const session = yield* harness.runner.open({
        ...input,
        options: { ...input.options, canUseTool },
      });
      yield* Deferred.await(bothAsked);
      yield* session.close;
      expect(Object.fromEntries(askers)).toEqual({ toolu_main: undefined, toolu_agent: "task-1" });
    }),
  );

  it.live("reports the session id T3 opened, whatever id Claude Code uses in the VM", () =>
    Effect.gen(function* () {
      const stored = [
        streamEvent(1, { type: "system", subtype: "init", session_id: "vm-1" }),
        streamEvent(2, { ...streamAssistant("before /clear"), session_id: "vm-1" }),
        streamEvent(3, { type: "system", subtype: "init", session_id: "vm-2" }),
        streamEvent(4, streamAssistant("no id")),
      ];
      const harness = makeHarness((request, init) =>
        request.path.endsWith("/events/stream")
          ? sseResponse(sseFrames(stored), init, { holdOpen: true })
          : jsonResponse({ data: [] }),
      );
      const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
      const messages = yield* collectMessages(session, 4);
      yield* session.close;
      expect(messages.map((message) => (message as { session_id?: string }).session_id)).toEqual([
        "native-1",
        "native-1",
        "native-1",
        undefined,
      ]);
      // The Usage page needs Claude Code's own ids to tell when a running total restarts.
      expect(harness.store.getEvents("cse_1").map((item) => item.payload.session_id)).toEqual([
        "vm-1",
        "vm-1",
        "vm-2",
        undefined,
      ]);
    }),
  );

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

describe("CloudQueryRunner worktree sync", () => {
  const openInWorktree = (
    nativeSessionId: string,
    threadId: string,
  ): ClaudeAgentSdkQueryOpenInput => {
    const input = streamOpenInput(nativeSessionId, threadId);
    return { ...input, options: { ...input.options, cwd: makeHome() } };
  };

  it.live("syncs once for all the turns it replays, and again for a new one", () => {
    const syncs: Array<unknown> = [];
    const layerLogs = Logger.layer([
      Logger.make(({ message }) => {
        if (String(message).startsWith("No cloud branch to sync")) syncs.push(message);
      }),
    ]);
    return Effect.gen(function* () {
      const resultAt = (sequence: number, createdAt: string) => ({
        ...streamEvent(sequence, { type: "result", subtype: "success" }),
        created_at: createdAt,
      });
      const harness = makeHarness((request, init) =>
        request.path.endsWith("/events/stream")
          ? sseResponse(
              [
                resultAt(1, "2026-01-01T00:00:00Z"),
                resultAt(2, "2026-01-01T01:00:00Z"),
                resultAt(3, "2999-01-01T00:00:00Z"),
              ]
                .map((item) => `event: client_event\ndata: ${JSON.stringify(item)}\n\n`)
                .join(""),
              init,
              { holdOpen: true },
            )
          : jsonResponse({}),
      );
      const session = yield* harness.runner.open(openInWorktree("native-1", "thread-1"));
      const messages = yield* collectMessages(session, 3);
      yield* session.close;
      expect(messages).toHaveLength(3);
      expect(syncs).toHaveLength(2);
    }).pipe(Effect.provide(layerLogs));
  });

  it.live("ends the turn when its sync takes too long", () =>
    Effect.gen(function* () {
      const harness = makeHarness(
        (request, init) =>
          request.path.endsWith("/events/stream")
            ? sseResponse(
                sseFrames([streamEvent(1, { type: "result", subtype: "success" })]),
                init,
                { holdOpen: true },
              )
            : jsonResponse({}),
        { runner: { mirrorSyncMs: 100 } },
      );
      const input = openInWorktree("native-1", "thread-1");
      const cwd = input.options.cwd!;
      const git = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
      git("init", "-q", "-b", "feature");
      git("remote", "add", "origin", "git@github.com:acme/widget.git");
      git("config", "core.sshCommand", "sleep 5; false");
      harness.store.upsertSession(
        normalizeSession({
          id: "cse_1",
          config: {
            sources: [
              {
                type: "git_repository",
                url: "https://github.com/acme/widget",
                revision: "refs/heads/feature",
              },
            ],
          },
        }),
      );
      const session = yield* harness.runner.open(input);
      const messages = yield* collectMessages(session, 1);
      yield* session.close;
      expect(messages.map((message) => (message as { type: string }).type)).toEqual(["result"]);
    }),
  );

  it.live("reads the branch of a session stored without one before the first sync, once", () =>
    Effect.gen(function* () {
      let answer = (): void => undefined;
      const asked = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const harness = makeHarness(async (request, init) => {
        if (request.path.endsWith("/events/stream")) {
          return sseResponse(
            sseFrames([
              streamEvent(1, streamAssistant("done")),
              streamEvent(2, { type: "result", subtype: "success" }),
            ]),
            init,
            { holdOpen: true },
          );
        }
        await asked;
        return jsonResponse({ response_shape: { id: "session_2", config: { sources: [] } } });
      });
      harness.store.linkSession("native-2", "session_2", "thread-2");
      const session = yield* harness.runner.open(openInWorktree("native-2", "thread-2"));
      yield* collectMessages(session, 1);
      // The result waits for the sync, and the sync for the branch.
      answer();
      yield* collectMessages(session, 1);
      expect(harness.store.getSession("session_2")?.metadataJson).toContain('"sources":[]');
      yield* session.close;
      const reopened = yield* harness.runner.open(openInWorktree("native-2", "thread-2"));
      yield* reopened.close;
      expect(
        harness.requests.filter((request) => request.path === "/v1/code/sessions/session_2"),
      ).toHaveLength(1);
    }),
  );
});

describe("CloudQueryRunner with KITEPORT_SESSION_SCOPE=owned", () => {
  const prompt = (seq: number): FakeEvent => ({
    ...streamEvent(seq, { type: "user", message: { role: "user", content: "go" } }),
    source: "client",
  });
  const init = (seq: number) => streamEvent(seq, { type: "system", subtype: "init" });
  const result = (seq: number) => streamEvent(seq, { type: "result", subtype: "success" });
  const backgroundTasks = (seq: number, ...ids: ReadonlyArray<string>) =>
    streamEvent(seq, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: ids.map((id) => ({ task_id: id, task_type: "local_bash", description: id })),
    });

  /** A cloud session with an append-only log and live streams that stay open until aborted. */
  function makeOwned(
    log: Array<FakeEvent>,
    options: {
      readonly streamStatus?: number;
      /** A sequence number the stream leaves out although the log has it. */
      readonly streamSkips?: number;
      readonly onPolled?: (cursor: number) => void;
    } = {},
  ) {
    const live = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const encoder = new TextEncoder();
    const harness = makeHarness(
      (request, init) => {
        if (request.path.endsWith("/events/stream")) {
          const status = options.streamStatus ?? 200;
          if (status !== 200) return jsonResponse({ error: { message: "no stream" } }, status);
          const from = Number(request.url.searchParams.get("from_sequence_num"));
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              live.add(controller);
              const missed = log.filter(
                ({ sequence_num: seq }) =>
                  Number(seq) > from && Number(seq) !== options.streamSkips,
              );
              controller.enqueue(encoder.encode(sseFrames(missed)));
              init?.signal?.addEventListener("abort", () => {
                if (live.delete(controller)) controller.close();
              });
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        if (request.path.endsWith("/events") && request.method === "GET") {
          const cursor = Number(request.url.searchParams.get("cursor") ?? "0");
          const data = log.filter((item) => Number(item.sequence_num) > cursor);
          options.onPolled?.(cursor + data.length);
          return jsonResponse({ data });
        }
        return jsonResponse({ data: [] });
      },
      {
        sessionScope: "owned",
        runner: { ownedSettleMs: 40, streamRetryBaseMs: 10_000 },
      },
    );
    const emit = (...events: ReadonlyArray<FakeEvent>) => {
      log.push(...events);
      for (const controller of live) controller.enqueue(encoder.encode(sseFrames(events)));
    };
    const streams = () =>
      harness.requests.filter((item) => item.path.endsWith("/events/stream")).length;
    const cursorAt = (seq: number) =>
      Effect.promise(() => vi.waitFor(() => expect(harness.store.getCursor("cse_1")).toBe(seq)));
    const idle = Effect.promise(() => vi.waitFor(() => expect(live.size).toBe(0)));
    const connected = (count: number) =>
      Effect.promise(() =>
        vi.waitFor(() => {
          expect(streams()).toBe(count);
          expect(live.size).toBe(1);
        }),
      );
    return { ...harness, live, emit, streams, cursorAt, idle, connected };
  }

  const openOwned = (harness: ReturnType<typeof makeOwned>) =>
    Effect.acquireRelease(harness.runner.open(streamOpenInput("native-1", "thread-1")), (session) =>
      session.close.pipe(Effect.ignore),
    );
  // No event marks a request that must not happen.
  const quietFor = (ms: number) => Effect.sleep(ms);

  it.live("closes an idle session's stream and makes no further request", () =>
    Effect.gen(function* () {
      const harness = makeOwned([init(1), result(2)]);
      yield* openOwned(harness);
      yield* harness.cursorAt(2);
      yield* harness.idle;
      yield* quietFor(200);
      expect(harness.requests).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.live("follows an unviewed run to its result, then refreshes on the next send", () =>
    Effect.gen(function* () {
      const harness = makeOwned([]);
      const session = yield* openOwned(harness);
      yield* session.offer({
        type: "user",
        message: { role: "user", content: "go" },
        parent_tool_use_id: null,
      } as never);
      harness.emit(prompt(1), init(2));
      yield* harness.cursorAt(2);
      yield* quietFor(200);
      expect(harness.live.size).toBe(1);

      harness.emit(result(3));
      yield* harness.idle;
      expect(harness.store.getCursor("cse_1")).toBe(3);
      const before = harness.streams();

      yield* session.offer({
        type: "user",
        message: { role: "user", content: "again" },
        parent_tool_use_id: null,
      } as never);
      yield* harness.connected(before + 1);
      harness.emit(prompt(4), init(5), result(6));
      yield* harness.cursorAt(6);
      yield* harness.idle;
      expect(harness.streams()).toBe(before + 1);
    }).pipe(Effect.scoped),
  );

  it.live("reads the answer to a title request on an idle session, then goes idle again", () =>
    Effect.gen(function* () {
      const harness = makeOwned([init(1), result(2)]);
      yield* openOwned(harness);
      yield* harness.cursorAt(2);
      yield* harness.idle;
      harness.client.sendControlRequest = async (_sessionId, _request, requestId) => {
        const response = { request_id: requestId, response: { title: "New topic" } };
        harness.emit(
          streamEvent(3, {
            type: "control_response",
            response: { subtype: "success", ...response },
          }),
        );
        return String(requestId);
      };
      const answer = yield* Effect.promise(() =>
        harness.titles.generate({
          threadId: "thread-1",
          description: "chat",
          waitForSession: false,
        }),
      );
      expect(answer).toEqual({ status: "titled", title: "New topic" });
      yield* harness.idle;
      expect(harness.streams()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.live("keeps following while a background task outlives the result", () =>
    Effect.gen(function* () {
      const harness = makeOwned([init(1), backgroundTasks(2, "build"), result(3)]);
      yield* openOwned(harness);
      yield* harness.cursorAt(3);
      yield* quietFor(200);
      expect(harness.live.size).toBe(1);
      harness.emit(backgroundTasks(4), init(5), result(6));
      yield* harness.cursorAt(6);
      yield* harness.idle;
      expect(harness.requests).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.live("continues a run that was active when the server last stored its events", () =>
    Effect.gen(function* () {
      const harness = makeOwned([prompt(1)]);
      harness.store.ingestEvents("cse_1", [
        event(1, "client", { type: "user", message: { role: "user", content: "go" } }),
      ]);
      yield* openOwned(harness);
      yield* quietFor(200);
      expect(harness.live.size).toBe(1);
      harness.emit(init(2), result(3));
      yield* harness.cursorAt(3);
      yield* harness.idle;
    }).pipe(Effect.scoped),
  );

  it.live("refreshes on open, focus and reconnect", () =>
    Effect.gen(function* () {
      const log = [init(1), result(2)];
      const harness = makeOwned(log);
      const { homeDir } = harness.runtime.config;
      const { coordinator } = harness.runtime;
      coordinator.clientConnected();
      coordinator.attachGate(harness.client);
      yield* openOwned(harness);
      yield* harness.cursorAt(2);
      yield* harness.idle;

      // Something else used the session while it was idle here.
      const useElsewhere = (seq: number) => log.push(streamEvent(seq, streamAssistant("missed")));

      useElsewhere(3);
      yield* trackThreadView(homeDir, "thread-2");
      yield* quietFor(100);
      expect(harness.streams()).toBe(1);
      yield* trackThreadView(homeDir, "thread-1");
      yield* harness.cursorAt(3);
      yield* harness.idle;
      expect(harness.streams()).toBe(2);

      useElsewhere(4);
      makeClientFocusReporter(homeDir)(true);
      yield* harness.cursorAt(4);
      yield* harness.idle;
      expect(harness.streams()).toBe(3);

      useElsewhere(5);
      coordinator.clientDisconnected();
      yield* quietFor(100);
      expect(harness.streams()).toBe(3);
      coordinator.clientConnected();
      yield* harness.cursorAt(5);
      yield* harness.idle;
      expect(harness.streams()).toBe(4);
      expect(harness.requests).toHaveLength(4);
    }).pipe(Effect.scoped),
  );

  it.live("pauses an active run while no T3 client is connected and catches up on reconnect", () =>
    Effect.gen(function* () {
      const log = [init(1)];
      const harness = makeOwned(log);
      const { coordinator } = harness.runtime;
      coordinator.clientConnected();
      coordinator.attachGate(harness.client);
      yield* openOwned(harness);
      yield* harness.cursorAt(1);
      coordinator.clientDisconnected();
      yield* harness.idle;
      const paused = harness.requests.length;
      log.push(result(2));
      yield* quietFor(200);
      expect(harness.requests).toHaveLength(paused);
      coordinator.clientConnected();
      yield* harness.cursorAt(2);
    }).pipe(Effect.scoped),
  );

  it.live("reconciles a sequence gap", () =>
    Effect.gen(function* () {
      const log = [init(1)];
      const harness = makeOwned(log);
      yield* openOwned(harness);
      yield* harness.cursorAt(1);
      log.push(streamEvent(2, streamAssistant("not streamed")));
      harness.emit(result(3));
      yield* harness.cursorAt(3);
      yield* harness.idle;
      const polls = harness.requests.filter((item) => item.path.endsWith("/events"));
      expect(polls.length).toBeGreaterThanOrEqual(1);
      expect(polls[0]!.url.searchParams.get("cursor")).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.live("does not go idle on a sequence gap it could not reconcile", () =>
    Effect.gen(function* () {
      const log = [init(1), result(2), streamEvent(3, streamAssistant("missed")), result(4)];
      const harness = makeOwned(log, { streamSkips: 3 });
      const reconcile = harness.client.reconcileEvents.bind(harness.client);
      let failures = 0;
      harness.client.reconcileEvents = (sessionId, options) => {
        if (failures > 0) return reconcile(sessionId, options);
        failures += 1;
        return Promise.reject(new Error("offline"));
      };
      harness.store.ingestEvents("cse_1", [
        event(1, "worker", { type: "system", subtype: "init" }),
        event(2, "worker", { type: "result", subtype: "success" }),
      ]);
      const session = yield* openOwned(harness);
      const messages = yield* collectMessages(session, 2);
      expect(messages.map((message) => (message as { type: string }).type)).toEqual([
        "assistant",
        "result",
      ]);
      expect(failures).toBe(1);
      expect(harness.store.getCursor("cse_1")).toBe(4);
    }).pipe(Effect.scoped),
  );

  it.live("polls to the result when the stream is rejected, then once more before going idle", () =>
    Effect.gen(function* () {
      const log = [init(1)];
      const harness = makeOwned(log, {
        streamStatus: 404,
        onPolled: (cursor) => {
          // A message queued behind the run starts right after the poll that saw the result, so
          // only the last poll of the settle window can find it.
          if (cursor === log.length && log.length < 4) {
            log.push(log.length === 2 ? init(3) : result(log.length + 1));
          }
        },
      });
      harness.client.pollIntervalMs = (state) => (state.workerStatus === "running" ? 10 : 60_000);
      yield* openOwned(harness);
      yield* harness.cursorAt(4);
      yield* quietFor(100);
      const settled = harness.requests.length;
      yield* quietFor(200);
      expect(harness.requests).toHaveLength(settled);
    }).pipe(Effect.scoped),
  );

  it.live("retries a refresh that failed instead of going idle without it", () =>
    Effect.gen(function* () {
      const log = [init(1), result(2)];
      let failing = true;
      const harness = makeHarness(
        (request) => {
          if (request.path.endsWith("/events/stream") || failing) return jsonResponse({}, 404);
          const cursor = Number(request.url.searchParams.get("cursor") ?? "0");
          return jsonResponse({ data: log.filter((item) => Number(item.sequence_num) > cursor) });
        },
        {
          sessionScope: "owned",
          runner: { ownedSettleMs: 5, streamRetryBaseMs: 20, streamRetryMaxMs: 40 },
        },
      );
      const session = yield* harness.runner.open(streamOpenInput("native-1", "thread-1"));
      yield* quietFor(100);
      expect(harness.store.getCursor("cse_1")).toBe(0);
      failing = false;
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(harness.store.getCursor("cse_1")).toBe(2)),
      );
      yield* session.close;
    }),
  );
});
