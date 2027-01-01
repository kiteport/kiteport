// oxlint-disable effecttsgo/node-builtin-import -- plain fake joins paths in a temporary Kiteport home
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  CloudStore,
  normalizeSession,
  type ClaudeCloudClient,
  type CloudEventEnvelope,
  type CreateCloudSessionInput,
} from "@kiteport/claude-cloud";
import {
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CLAUDE_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import { makeReplayServerConfig } from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { ClaudeSdkFrames } from "../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import { withCloudCapabilities } from "./ClaudeCloudDriver.ts";
import { cloudClaudeConfigDir, makeCloudQueryRunner } from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";
import { CloudSessionArchiver } from "./CloudSessionArchiver.ts";

const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
export const cloudTestNodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

export interface FakeCloudPrompt {
  readonly uuid: string;
  readonly text: string;
}

/** One Claude cloud session that outlives the Kiteport servers connected to it. */
export function makeFakeCloudSession(onPrompt: (prompt: FakeCloudPrompt) => void) {
  const events: Array<CloudEventEnvelope> = [];
  const prompts: Array<FakeCloudPrompt> = [];
  let created = 0;
  let read = 0;
  const storedAll: Array<() => void> = [];
  let notify: Array<() => void> = [];
  const push = (source: "client" | "worker", payload: SDKMessage | Record<string, unknown>) => {
    const sequence = events.length + 1;
    events.push({
      eventId: `event-${sequence}`,
      eventType: String(payload.type),
      sequenceNum: String(sequence),
      source,
      payload: payload as Record<string, unknown>,
      raw: {},
    });
    for (const wake of notify.splice(0)) wake();
  };
  const client = {
    createSession: async ({ sources = [], outcomes = [] }: CreateCloudSessionInput) => {
      created += 1;
      return normalizeSession({ id: "session_fake", session_context: { sources, outcomes } });
    },
    sendSdkUserMessage: async (_sessionId: string, message: Record<string, unknown>) => {
      const { content } = message.message as { content: ReadonlyArray<{ text?: string }> };
      const prompt = {
        uuid: String(message.uuid),
        text: content.map((block) => block.text ?? "").join("\n"),
      };
      prompts.push(prompt);
      push("client", message);
      onPrompt(prompt);
      return [];
    },
    streamSessionEventEnvelopes: async function* (
      _sessionId: string,
      options: { fromSequenceNum: number; signal?: AbortSignal; onOpen?: () => void },
    ) {
      options.onOpen?.();
      let next = options.fromSequenceNum;
      while (options.signal?.aborted !== true) {
        while (next < events.length) yield events[next++]!;
        // The server stores an event before it asks for the next one.
        for (const done of storedAll.splice(0)) done();
        read = next;
        await new Promise<void>((resolve) => {
          notify.push(resolve);
          options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
    fetchEvents: async (_sessionId: string, afterSequence: number) => ({
      events: events.slice(afterSequence),
    }),
    pollIntervalMs: () => 60_000,
    renameSession: async () => undefined,
    setModel: async () => undefined,
    setPermissionMode: async () => undefined,
    applyFlagSettings: async () => undefined,
  } as unknown as ClaudeCloudClient;
  /** Resolves once the connected server has stored everything the session has sent so far. */
  const stored = () =>
    new Promise<void>((resolve) => {
      if (read === events.length) resolve();
      else storedAll.push(resolve);
    });
  return { client, prompts, push, stored, sessionsCreated: () => created };
}

export type FakeCloud = ReturnType<typeof makeFakeCloudSession>;

/** The worker names the prompts a frame answers, as recorded from cloud sessions on 2026-12-26. */
export const naming = (frame: SDKMessage, ...prompts: ReadonlyArray<FakeCloudPrompt>) => ({
  ...frame,
  user_message_uuids: prompts.map((prompt) => prompt.uuid),
});

let outsideCount = 0;
/** A prompt from claude.ai, a Claude app or another Kiteport. */
export const sendFromOutside = (cloud: FakeCloud, text: string): FakeCloudPrompt => {
  outsideCount += 1;
  const uuid = `0a75de00-0000-4000-8000-${String(outsideCount).padStart(12, "0")}`;
  cloud.push("client", {
    type: "user",
    uuid,
    parent_tool_use_id: null,
    client_platform: "web_claude_ai",
    message: { role: "user", content: [{ type: "text", text }] },
  });
  return { uuid, text };
};

export const answer = (cloud: FakeCloud, prompt: FakeCloudPrompt, reply: string) => {
  cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
  cloud.push("worker", naming(ClaudeSdkFrames.status("requesting"), prompt));
  cloud.push("worker", naming(ClaudeSdkFrames.assistantText(reply), prompt));
  cloud.push("worker", naming(ClaudeSdkFrames.result({ result: reply }), prompt));
};

/** Claude starts a turn that answers no prompt, such as after a background task. */
export const wake = (cloud: FakeCloud, reply: string) => {
  cloud.push("worker", ClaudeSdkFrames.init());
  cloud.push("worker", ClaudeSdkFrames.assistantText(reply));
  cloud.push("worker", ClaudeSdkFrames.result({ result: reply }));
};

/** What a T3 client shows, one list of lines per run. */
export const shownRuns = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.map((run) =>
    projection.turnItems
      .filter((item) => item.runId === run.id)
      .toSorted((left, right) => left.ordinal - right.ordinal)
      .flatMap((item) => {
        switch (item.type) {
          case "user_message":
            return [`${item.createdBy}: ${item.text}`];
          case "assistant_message":
            return [`claude: ${item.text}`];
          case "notification":
            return [`notice: ${item.summary}`];
          case "command_execution":
            return [`tool: ${item.input}`];
          default:
            return [];
        }
      }),
  );

/** The minute "Working for" counts from, one per run. The test clock starts at 0. */
export const workingSince = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.map(
    (run) => DateTime.toEpochMillis(orchestrationV2RunWorkStartedAt(run)) / 60_000,
  );

/** The adapter registry of one server lifetime, over the home and cloud session it shares. */
export const layerCloudRegistry = (
  client: ClaudeCloudClient,
  homeDir: string,
  sessionScope: CloudRuntime["config"]["sessionScope"] = "shared",
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const store = yield* Effect.acquireRelease(
        Effect.sync(() => new CloudStore({ path: NodePath.join(homeDir, "cloud.sqlite") })),
        (opened) => Effect.sync(() => opened.close()),
      );
      const runtime = {
        config: { homeDir, defaultModel: CLAUDE_MODEL_SELECTION.model, sessionScope },
        store,
        client: {
          ...client,
          // The real client stores every session Claude returns.
          createSession: async (input: CreateCloudSessionInput) => {
            const session = await client.createSession(input);
            store.upsertSession(session);
            return session;
          },
        },
        coordinator: { paused: false, subscribe: () => () => undefined },
        archiver: new CloudSessionArchiver({ client, store }),
        titles: {
          sessionOpened: () => undefined,
          sessionClosed: () => undefined,
          isGenerated: () => false,
        },
        resolveEnvironmentId: async () => "env_test",
        observeRateLimitEvent: () => undefined,
      } as unknown as CloudRuntime;
      return ProviderAdapterRegistry.layerFromAdaptersEffect(
        ClaudeAdapter.createClaudeAdapter(
          {
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            displayName: undefined,
            environment: [
              { name: "CLAUDE_CONFIG_DIR", value: cloudClaudeConfigDir(homeDir), sensitive: false },
            ],
            enabled: true,
            config: CLAUDE_SETTINGS,
          },
          {},
        ).pipe(Effect.map((adapter) => [withCloudCapabilities(adapter)])),
      ).pipe(
        Layer.provide(
          Layer.succeed(
            ClaudeAdapter.ClaudeAgentSdkQueryRunner,
            makeCloudQueryRunner(runtime, { ownedSettleMs: 50 }),
          ),
        ),
      );
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        ProviderInstallationGate.layer,
        Layer.effect(
          ServerConfig.ServerConfig,
          makeReplayServerConfig("cloud-session").pipe(Effect.orDie),
        ),
      ).pipe(Layer.provideMerge(cloudTestNodeLayer)),
    ),
  );
