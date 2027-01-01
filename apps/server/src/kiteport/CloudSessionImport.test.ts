import { expect, it } from "@effect/vitest";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ClaudeCloudClient, CloudStore } from "@kiteport/claude-cloud";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { buildImportedCloudTranscriptEvents, importCloudSession } from "./CloudSessionImport.ts";
import { ClientConnectionCoordinator } from "./ClientConnectionCoordinator.ts";
import { CloudSessionArchiver } from "./CloudSessionArchiver.ts";
import { CloudSessionTitles } from "./CloudSessionTitles.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";
import { makeCloudQueryRunner } from "./CloudQueryRunner.ts";

it("maps cloud transcript entries into run-less imported thread events", () => {
  const threadId = ThreadId.make("import:claudeAgent:session_abc");
  const fallbackTime = DateTime.makeUnsafe("2026-12-22T00:00:00.000Z");
  const events = buildImportedCloudTranscriptEvents({
    threadId,
    fallbackTime,
    transcript: [
      { type: "user", text: "Run echo hello", createdAt: "2026-12-22T00:00:01.000Z" },
      { type: "reasoning", text: "Need a command.", createdAt: "2026-12-22T00:00:02.000Z" },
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
        createdAt: "2026-12-22T00:00:04.000Z",
        completedAt: "2026-12-22T00:00:05.000Z",
      },
    ],
  });
  const turnItems = events
    .filter((event) => event.type === "turn-item.updated")
    .map((event) => event.payload);
  expect(turnItems.map((item) => [item.type, item.runId, item.ordinal, item.status])).toEqual([
    ["user_message", null, 1, "completed"],
    ["reasoning", null, 2, "completed"],
    ["assistant_message", null, 3, "completed"],
    ["command_execution", null, 4, "completed"],
    ["dynamic_tool", null, 5, "failed"],
  ]);
  expect(turnItems[3]).toMatchObject({
    type: "command_execution",
    input: "echo hello",
    output: "hello",
  });
  expect(turnItems[4]).toMatchObject({
    type: "dynamic_tool",
    toolName: "Read",
    input: { file_path: "/tmp/a" },
    output: "nope",
  });
  expect(events[0]).toMatchObject({
    type: "message.updated",
    payload: { role: "user", text: "Run echo hello", runId: null },
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

it.effect("imports a cloud session once, links it in the store and reuses it on re-import", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:cloud-import-test");
    const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-cloud-import-test-",
      name: "cloud-session-import",
    });
    const layerSeed = Layer.effectDiscard(
      Effect.gen(function* () {
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        yield* projectStore.apply({
          sequence: 1,
          eventId: EventId.make("seed:project:cloud-import-test"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-01-01T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Cloud import test",
            workspaceRoot: "/workspace/cloud-import-test",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }),
    );
    const layer = layerSeed.pipe(Layer.provideMerge(layerBase));

    yield* Effect.gen(function* () {
      const requests: Array<string> = [];
      const rawEvents = [
        {
          sequence_num: "1",
          event_id: "e1",
          event_type: "user",
          source: "client",
          created_at: "2026-12-22T00:00:01.000Z",
          payload: {
            type: "user",
            uuid: "imported-prompt",
            message: { role: "user", content: [{ type: "text", text: "Run echo hello" }] },
          },
        },
        {
          sequence_num: "2",
          event_id: "e2",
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
          event_id: "e3",
          event_type: "assistant",
          source: "worker",
          created_at: "2026-12-22T00:00:03.000Z",
          payload: {
            type: "assistant",
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_01",
                  name: "Bash",
                  input: { command: "echo hello" },
                },
              ],
            },
          },
        },
        {
          sequence_num: "4",
          event_id: "e4",
          event_type: "user",
          source: "worker",
          created_at: "2026-12-22T00:00:04.000Z",
          payload: {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "hello" }],
            },
          },
        },
        {
          sequence_num: "5",
          event_id: "e5",
          event_type: "assistant",
          source: "worker",
          created_at: "2026-12-22T00:00:05.000Z",
          payload: {
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
          },
        },
      ];
      let reopenCursor: string | undefined;
      let reopenSeen: (() => void) | undefined;
      const reopened = new Promise<void>((resolve) => {
        reopenSeen = resolve;
      });
      const fetchImpl = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        requests.push(`${init?.method ?? "GET"} ${url}`);
        if (url.includes("/events") && init?.method === "POST") {
          return json({
            results: [{ event_id: "e6", sequence_num: "6", duplicate: false }],
          });
        }
        if (url.includes("/events")) {
          const parsed = new URL(url);
          const cursor = Number(parsed.searchParams.get("cursor") ?? "0");
          const limit = Number(parsed.searchParams.get("limit") ?? "200");
          if (reopenSeen !== undefined && cursor >= 5) {
            reopenCursor = parsed.searchParams.get("cursor") ?? undefined;
            reopenSeen();
            reopenSeen = undefined;
          }
          return json({
            data: rawEvents.filter((event) => Number(event.sequence_num) > cursor).slice(0, limit),
          });
        }
        return json({
          response_shape: {
            id: "cse_abc",
            status: "active",
            environment_kind: "anthropic_cloud",
            title: "Imported cloud session",
            config: { model: "claude-sonnet-5-5" },
          },
        });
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
      });
      const runtime: CloudRuntime = {
        config: {
          homeDir: "/tmp/kiteport-cloud-import-test",
          storePath: ":memory:",
          transport: "ios",
          pollProfile: "polite",
          environmentId: undefined,
          defaultModel: "claude-sonnet-5-5",
          sessionScope: "shared",
        },
        store,
        client,
        coordinator: new ClientConnectionCoordinator(),
        archiver: new CloudSessionArchiver({ client, store }),
        titles: new CloudSessionTitles({
          client,
          store,
          coordinator: new ClientConnectionCoordinator(),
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
        close: () => store.close(),
      };

      // Left by deleting the session's previous thread. That archive may have reached Claude already.
      store.setArchiveRequest("session_abc", "archive");
      const first = yield* importCloudSession({
        runtime,
        projectId,
        cloudSessionId: "cse_abc",
      });
      expect(first).toMatchObject({
        cloudSessionId: "session_abc",
        title: "Imported cloud session",
        created: true,
        transcriptEntries: 3,
      });
      expect(store.getArchiveRequest("session_abc")).toBe("unarchive");
      const linked = store.getSession("session_abc");
      expect(linked).toMatchObject({
        sessionId: "session_abc",
        nativeSessionId: "11111111-1111-4111-8111-111111111111",
        threadId: first.threadId,
        lastSeq: 5,
      });
      expect(store.getSessionByNativeId("11111111-1111-4111-8111-111111111111")?.threadId).toBe(
        first.threadId,
      );
      // If Claude answers the prompt only after the import, the thread shows it already.
      expect(store.isPromptShown("session_abc", "imported-prompt")).toBe(true);
      expect(store.listUnshownReplies()).toEqual([]);
      expect(requests.filter((request) => request.includes("/events")).length).toBe(1);
      expect(requests.every((request) => !request.startsWith("POST "))).toBe(true);

      const threads = yield* ThreadManagementService.ThreadManagementService;
      const records = yield* threads.getThreadRecords(first.threadId, [
        "messages",
        "turnItems",
        "providerThreads",
      ]);
      expect(records.thread.historyOrigin).toBe("v1_import");
      expect(records.messages.map((message) => message.text)).toEqual(["Run echo hello", "Done."]);
      expect(records.turnItems.map((item) => item.type)).toEqual([
        "user_message",
        "command_execution",
        "assistant_message",
      ]);
      expect(records.providerThreads[0]?.nativeThreadRef?.nativeId).toBe(
        "11111111-1111-4111-8111-111111111111",
      );

      const second = yield* importCloudSession({
        runtime,
        projectId,
        cloudSessionId: "session_abc",
      });
      expect(second).toEqual({ ...first, created: false, transcriptEntries: 0 });
      expect(requests.filter((request) => request.includes("/events")).length).toBe(1);

      // Opening the imported thread starts its poller after the stored history cursor.
      const runner = makeCloudQueryRunner(runtime);
      const query = yield* runner.open({
        threadId: first.threadId,
        providerSessionId: "provider-session-import" as never,
        options: {
          model: "claude-sonnet-5-5",
          tools: [],
          permissionMode: "default",
          sessionId: "11111111-1111-4111-8111-111111111111",
        },
      });
      yield* Effect.promise(() => reopened);
      yield* query.offer({
        type: "user",
        uuid: "11111111-1111-4111-8111-222222222222",
        message: { role: "user", content: [{ type: "text", text: "Next turn" }] },
        parent_tool_use_id: null,
      } as never);
      yield* query.close;
      expect(reopenCursor).toBe("5");
      expect(
        requests.some((request) => request.startsWith("POST ") && request.includes("/v1/sessions")),
      ).toBe(false);
      expect(
        requests.some(
          (request) =>
            request.startsWith("POST ") && request.includes("/v1/code/sessions/session_abc/events"),
        ),
      ).toBe(true);

      // A deleted thread keeps its id, so every import after a delete needs another one.
      const threadIds = [first.threadId];
      for (const _ of [1, 2]) {
        yield* threads.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`delete:${threadIds.at(-1)}`),
          threadId: threadIds.at(-1)!,
        });
        const reimport = importCloudSession({ runtime, projectId, cloudSessionId: "session_abc" });
        const [again, concurrent] = yield* Effect.all([reimport, reimport], { concurrency: 2 });
        expect(again).toMatchObject({ created: true, transcriptEntries: 3 });
        expect(concurrent).toEqual({ ...again, created: false, transcriptEntries: 0 });
        expect(threadIds).not.toContain(again.threadId);
        threadIds.push(again.threadId);
        expect(store.getSession("session_abc")?.threadId).toBe(again.threadId);
        const reimported = yield* threads.getThreadRecords(again.threadId, ["messages"]);
        expect(reimported.messages.map((message) => message.text)).toEqual([
          "Run echo hello",
          "Done.",
        ]);
      }
      // A retry finds the live thread even when the store was never linked to it.
      store.setThreadId("session_abc", first.threadId);
      expect(
        yield* importCloudSession({ runtime, projectId, cloudSessionId: "session_abc" }),
      ).toMatchObject({ threadId: threadIds.at(-1), created: false });
      store.close();
    }).pipe(Effect.provide(layer));
  }),
);
