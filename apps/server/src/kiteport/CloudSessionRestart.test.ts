// oxlint-disable effecttsgo/node-builtin-import -- test keeps one Kiteport home across two server lifetimes
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CloudStore,
  type ClaudeCloudClient,
  type CloudEventEnvelope,
} from "@kiteport/claude-cloud";
import { ClaudeSettings, ProviderDriverKind } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { provideDeterministicTestRuntime } from "../../testkit/DeterministicRuntime.ts";
import { CLAUDE_MODEL_SELECTION, materializeFixtureInput } from "../../testkit/fixtures/shared.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStep,
} from "../../testkit/OrchestratorScenario.ts";
import { layerWithRegistry, makeReplayServerConfig } from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { ClaudeSdkFrames } from "../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import { withCloudCapabilities } from "./ClaudeCloudDriver.ts";
import { cloudClaudeConfigDir, makeCloudQueryRunner } from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";

const CLOUD_SESSION_ID = "session_restart";
/** Claude Code in the VM names its session itself; Kiteport never learns this id up front. */
const VM_SESSION_ID = "b8249cc8-f171-5637-bd7b-0a04c8e826a3";
const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** One Claude cloud session that outlives the Kiteport servers connected to it. */
function makeCloud() {
  const events: Array<CloudEventEnvelope> = [];
  const prompts: Array<string> = [];
  let created = 0;
  let notify: Array<() => void> = [];
  const push = (payload: Record<string, unknown>) => {
    const sequence = events.length + 1;
    events.push({
      eventId: `event-${sequence}`,
      eventType: String(payload.type),
      sequenceNum: String(sequence),
      source: "worker",
      payload,
      raw: {},
    });
  };
  const client = {
    createSession: async () => {
      created += 1;
      return { id: CLOUD_SESSION_ID, raw: {} };
    },
    sendSdkUserMessage: async (_sessionId: string, message: Record<string, unknown>) => {
      prompts.push(JSON.stringify(message.message));
      const reply = `reply ${prompts.length}`;
      for (const frame of [
        ClaudeSdkFrames.init({ session_id: VM_SESSION_ID }),
        ClaudeSdkFrames.assistantText(reply, { sessionId: VM_SESSION_ID }),
        ClaudeSdkFrames.result({ sessionId: VM_SESSION_ID, result: reply }),
      ]) {
        push(frame as unknown as Record<string, unknown>);
      }
      for (const wake of notify.splice(0)) wake();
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
    fetchEvents: async () => ({ events: [] }),
    pollIntervalMs: () => 60_000,
    renameSession: async () => undefined,
    setModel: async () => undefined,
    setPermissionMode: async () => undefined,
    applyFlagSettings: async () => undefined,
  } as unknown as ClaudeCloudClient;
  return { client, events, prompts, sessionsCreated: () => created };
}

/** The adapter registry of one server lifetime, over the home and cloud session it shares. */
const layerCloudRegistry = (client: ClaudeCloudClient, homeDir: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const store = yield* Effect.acquireRelease(
        Effect.sync(() => new CloudStore({ path: NodePath.join(homeDir, "cloud.sqlite") })),
        (opened) => Effect.sync(() => opened.close()),
      );
      const runtime = {
        config: { homeDir, defaultModel: CLAUDE_MODEL_SELECTION.model, sessionScope: "shared" },
        store,
        client,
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
          Layer.succeed(ClaudeAdapter.ClaudeAgentSdkQueryRunner, makeCloudQueryRunner(runtime)),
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
          makeReplayServerConfig("cloud-session-restart").pipe(Effect.orDie),
        ),
      ).pipe(Layer.provideMerge(nodeLayer)),
    ),
  );

describe("a thread after a Kiteport restart", () => {
  // regression: #72 the first message after a restart handed off the context instead of resuming
  it.effect("resumes its cloud session without a context handoff", () =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-cloud-restart-")),
        ),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const cloud = makeCloud();
      const { steps, projectionThreadIds } = yield* materializeFixtureInput({
        scenario: "cloud-session-restart",
        fixtureInput: {
          steps: [
            { type: "message", text: "first question" },
            { type: "message", text: "second question" },
          ],
        },
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: CLAUDE_MODEL_SELECTION,
      }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(nodeLayer))));
      const runServer = Effect.fn("runServer")(function* (
        serverSteps: ReadonlyArray<OrchestratorV2ScenarioStep>,
        recoverOnStartup: boolean,
      ) {
        const result = yield* runOrchestratorV2Scenario({
          name: "cloud-session-restart",
          commands: serverSteps.flatMap((step) => (step.type === "dispatch" ? [step.command] : [])),
          steps: serverSteps,
          projectionThreadIds,
        }).pipe(
          Effect.provide(
            layerWithRegistry(
              { name: "cloud-session-restart", runtimePolicyOverride: { cwd: homeDir } },
              layerCloudRegistry(cloud.client, homeDir),
              {
                recoverOnStartup,
                databaseLayer: SqlitePersistence.layerFromPath(
                  NodePath.join(homeDir, "state.sqlite"),
                ).pipe(Layer.provide(nodeLayer)),
              },
            ),
          ),
        );
        return result.projections.get(projectionThreadIds[0]!)!;
      });

      const restartAt = steps.findIndex((step) => step.type === "await_thread_idle") + 1;
      const before = yield* runServer(steps.slice(0, restartAt), false);
      const after = yield* runServer(steps.slice(restartAt), true);

      expect(after.runs.map((run) => run.status)).toEqual(["completed", "completed"]);
      expect(after.contextHandoffs.map((handoff) => handoff.strategy)).toEqual([]);
      expect(after.providerThreads.map((thread) => thread.nativeThreadRef?.nativeId)).toEqual(
        before.providerThreads.map((thread) => thread.nativeThreadRef?.nativeId),
      );
      expect(cloud.sessionsCreated()).toBe(1);
      expect(cloud.prompts).toHaveLength(2);
      expect(cloud.prompts[1]).not.toContain("first question");
    }).pipe(Effect.scoped, provideDeterministicTestRuntime),
  );
});
