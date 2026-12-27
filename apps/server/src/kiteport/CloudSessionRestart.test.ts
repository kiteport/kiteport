// oxlint-disable effecttsgo/node-builtin-import -- test keeps one Kiteport home across two server lifetimes
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { provideDeterministicTestRuntime } from "../../testkit/DeterministicRuntime.ts";
import { CLAUDE_MODEL_SELECTION, materializeFixtureInput } from "../../testkit/fixtures/shared.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStep,
} from "../../testkit/OrchestratorScenario.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { ClaudeSdkFrames } from "../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  cloudTestNodeLayer,
  layerCloudRegistry,
  makeFakeCloudSession,
} from "./CloudSession.testkit.ts";

/** Claude Code in the VM names its session itself; Kiteport never learns this id up front. */
const VM_SESSION_ID = "b8249cc8-f171-5637-bd7b-0a04c8e826a3";

/** A cloud session that answers every prompt with "reply <n>". */
function makeCloud() {
  const cloud = makeFakeCloudSession(() => {
    const reply = `reply ${cloud.prompts.length}`;
    cloud.push("worker", ClaudeSdkFrames.init({ session_id: VM_SESSION_ID }));
    cloud.push("worker", ClaudeSdkFrames.assistantText(reply, { sessionId: VM_SESSION_ID }));
    cloud.push("worker", ClaudeSdkFrames.result({ sessionId: VM_SESSION_ID, result: reply }));
  });
  return cloud;
}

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
      }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(cloudTestNodeLayer))));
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
                ).pipe(Layer.provide(cloudTestNodeLayer)),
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
      expect(cloud.prompts[1]?.text).not.toContain("first question");
    }).pipe(Effect.scoped, provideDeterministicTestRuntime),
  );
});
