// oxlint-disable effecttsgo/node-builtin-import -- test writes and reads a temporary Kiteport home
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import type { CloudEventEnvelope } from "@kiteport/claude-cloud";
import { CloudStore } from "@kiteport/claude-cloud";

import {
  cloudClaudeConfigDir,
  cloudSubagentLaunchToolUseId,
  cloudSubagentModel,
  decodeCloudMcpServerStatuses,
  ensureCloudTranscript,
  makeCloudQueryRunner,
} from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";
import { ClaudeAgentSdkQueryRunnerError } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";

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
    resolveEnvironmentId: async () => "env_test",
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
