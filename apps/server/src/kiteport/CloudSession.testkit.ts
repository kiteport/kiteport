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
import { ClaudeSettings } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CLAUDE_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import { makeReplayServerConfig } from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import { withCloudCapabilities } from "./ClaudeCloudDriver.ts";
import { cloudClaudeConfigDir, makeCloudQueryRunner } from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";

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
  return { client, prompts, push, sessionsCreated: () => created };
}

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
        archiver: { ensureActive: async () => undefined },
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
