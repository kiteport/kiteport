import { describe, expect, it } from "@effect/vitest";
import {
  CloudStore,
  type ClaudeCloudClient,
  type CloudEventEnvelope,
  type CloudSession,
} from "@kiteport/claude-cloud";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CloudProviderCapabilities } from "./ClaudeCloudDriver.ts";
import { CloudSessionTitles, type CloudTitle } from "./CloudSessionTitles.ts";
import * as CloudThreadTitles from "./CloudThreadTitles.ts";

function makeCloud(session: Partial<CloudSession> = {}) {
  const store = new CloudStore({ path: ":memory:" });
  store.linkSession("native-1", "cse_1", "thread-1");
  const calls: Array<string> = [];
  const cloud = { answers: true, statusHangs: false, coordinator: { paused: false } };
  let requestId: unknown;
  const client: Pick<
    ClaudeCloudClient,
    "getSession" | "sendControlRequest" | "streamSessionEventEnvelopes"
  > = {
    getSession: async (id, options) => {
      calls.push("get");
      if (cloud.statusHangs) {
        return new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => {
            calls.push("get cancelled");
            reject(new Error("aborted"));
          });
        });
      }
      return { id, status: "active", connectionStatus: "connected", raw: {}, ...session };
    },
    sendControlRequest: async (_id, _request, id) => {
      calls.push("send");
      requestId = id;
      return String(id);
    },
    streamSessionEventEnvelopes: async function* () {
      calls.push("stream");
      const event = (sequence: number, payload: Record<string, unknown>): CloudEventEnvelope => ({
        eventId: `e${sequence}`,
        eventType: String(payload.type),
        sequenceNum: String(sequence),
        payload,
        raw: {},
      });
      yield event(1, { type: "assistant", message: { content: "Sent from the Claude app" } });
      if (!cloud.answers) return;
      yield event(2, {
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response: { title: "New topic" } },
      });
    },
  };
  const titles = new CloudSessionTitles({
    client,
    store,
    coordinator: cloud.coordinator,
    sessionWaitMs: 20,
    answerTimeoutMs: 20,
  });
  const regenerate = () =>
    titles.generate({ threadId: "thread-1", description: "chat", waitForSession: false });
  return { store, calls, cloud, titles, regenerate };
}

describe("CloudSessionTitles", () => {
  it("asks a session T3 has closed without taking its events from the next turn", async () => {
    const { store, calls, regenerate } = makeCloud();
    expect(await regenerate()).toEqual({ status: "titled", title: "New topic" });
    expect(calls).toEqual(["get", "send", "stream"]);
    expect(store.eventCount("cse_1")).toBe(0);
  });

  it("does not start, unarchive or wait for a session", async () => {
    const disconnected = makeCloud({ connectionStatus: "disconnected" });
    expect(await disconnected.regenerate()).toEqual({ status: "unavailable" });
    expect(disconnected.calls).toEqual(["get"]);

    const archivedInClaude = makeCloud({ status: "archived" });
    expect(await archivedInClaude.regenerate()).toEqual({ status: "unavailable" });
    expect(archivedInClaude.calls).toEqual(["get"]);

    const settled = makeCloud();
    settled.store.setArchiveRequest("cse_1", "archive");
    expect(await settled.regenerate()).toEqual({ status: "unavailable" });
    settled.store.clearArchiveRequest("cse_1");
    settled.store.setArchived("cse_1", true);
    expect(await settled.regenerate()).toEqual({ status: "unavailable" });
    expect(settled.calls).toEqual([]);

    const noClient = makeCloud();
    noClient.cloud.coordinator.paused = true;
    expect(await noClient.regenerate()).toEqual({ status: "unavailable" });
    expect(noClient.calls).toEqual([]);
  });

  it("gives up on a session that never opens or does not answer", async () => {
    const { cloud, titles, regenerate } = makeCloud();
    const input = { threadId: "thread-2", description: "chat", waitForSession: true };
    expect(await titles.generate(input)).toEqual({ status: "unavailable" });

    cloud.answers = false;
    expect(await regenerate()).toEqual({ status: "unanswered" });
    titles.sessionOpened("thread-1", () => new Promise(() => {}));
    expect(await regenerate()).toEqual({ status: "unanswered" });

    // T3 runs three title requests at a time, so a stuck status read must not hold one forever.
    const stuck = makeCloud();
    stuck.cloud.statusHangs = true;
    expect(await stuck.regenerate()).toEqual({ status: "unavailable" });
    expect(stuck.calls).toEqual(["get", "get cancelled"]);
  });
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-5-5",
};
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CloudProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("no turn runs in title tests"),
} as ProviderAdapter.ProviderAdapter["Service"];
const projectId = ProjectId.make("project:cloud-titles");
const threadId = ThreadId.make("thread:cloud-titles");
const messageId = MessageId.make("message:cloud-titles");
const initialRequest = CommandId.make("command:initial");
const seed = "customers say they pay twice, please look";

/** T3's title service with `generate` standing in for the thread's cloud session. */
const layerTitles = (generate: () => Promise<CloudTitle>) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerCloudTitles = Layer.succeed(
    CloudThreadTitles.CloudThreadTitles,
    CloudThreadTitles.make({
      titles: { generate, rememberGenerated: () => {} } as unknown as CloudSessionTitles,
    }),
  );
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "cloud-thread-titles" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        textGeneration: {
          generateThreadTitle: () => Effect.die("a cloud thread must not use text generation"),
        },
      },
    ).pipe(Layer.provide(layerCloudTitles)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  );
};

/** A new thread whose first message has asked for a title. */
const startThread = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
  const createdAt = "2026-12-25T00:00:00.000Z";
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make("event:project-created"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: createdAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Project",
      workspaceRoot: "/repo",
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt,
      updatedAt: createdAt,
    },
  });
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make("command:create"),
    threadId,
    projectId,
    title: seed,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: initialRequest,
    threadId,
    messageId,
    text: seed,
    titleSeed: seed,
    attachments: [],
    modelSelection,
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  return {
    threads,
    service,
    thread: threads.getThreadProjection(threadId).pipe(Effect.map(({ thread }) => thread)),
    titleNewThread: service.execute({
      threadId,
      requestId: initialRequest,
      kind: { type: "initial", messageId },
    }),
  };
});

describe("cloud thread titles in T3", () => {
  it.effect("names a new thread with the cloud session's title", () =>
    Effect.gen(function* () {
      const { thread, titleNewThread } = yield* startThread;
      yield* titleNewThread;
      const titled = yield* thread;
      expect(titled.title).toBe("Checkout double charge");
      expect(titled.titleRegeneration ?? null).toBeNull();
    }).pipe(
      Effect.provide(
        layerTitles(async () => ({ status: "titled", title: '"Checkout double charge"' })),
      ),
    ),
  );

  it.effect("keeps a title the user sets while Claude is still answering", () => {
    let answer: (title: CloudTitle) => void = () => {};
    let markAsked = () => {};
    const asked = new Promise<void>((resolve) => (markAsked = resolve));
    const generate = () =>
      new Promise<CloudTitle>((resolve) => {
        answer = resolve;
        markAsked();
      });
    return Effect.gen(function* () {
      const { threads, thread, titleNewThread } = yield* startThread;
      const titling = yield* Effect.forkChild(titleNewThread);
      yield* Effect.promise(() => asked);
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:rename"),
        threadId,
        title: "Named by hand",
      });
      answer({ status: "titled", title: "Generated" });
      yield* Fiber.join(titling);
      expect((yield* thread).title).toBe("Named by hand");
    }).pipe(Effect.provide(layerTitles(generate)));
  });

  it.effect("keeps the title without a warning when there is no session to ask", () => {
    const warnings: Array<unknown> = [];
    const layerWarnings = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn" || logLevel === "Error") warnings.push(message);
      }),
    ]);
    return Effect.gen(function* () {
      const { threads, service, thread, titleNewThread } = yield* startThread;
      yield* titleNewThread;
      const untitled = yield* thread;
      expect(untitled.title).toBe(seed);
      expect(untitled.titleRegeneration ?? null).toBeNull();
      expect(untitled.lastTitleRegeneration ?? null).toBeNull();

      const requestId = CommandId.make("command:regenerate");
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: requestId,
        threadId,
        regenerateTitle: true,
      });
      yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });
      const kept = yield* thread;
      expect(kept.title).toBe(seed);
      // Someone clicked Regenerate, so T3 tells them why nothing changed.
      expect(kept.lastTitleRegeneration).toMatchObject({ requestId, status: "failed" });
      expect(warnings).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerTitles(async () => ({ status: "unavailable" })),
          layerWarnings,
        ),
      ),
    );
  });
});
