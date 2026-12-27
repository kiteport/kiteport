// oxlint-disable effecttsgo/node-builtin-import -- test keeps one Kiteport home across several server lifetimes
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { CloudStore } from "@kiteport/claude-cloud";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { provideDeterministicTestRuntime } from "../../testkit/DeterministicRuntime.ts";
import { CLAUDE_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { ClaudeSdkFrames } from "../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ProviderRuntimeRecoveryService } from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  answer,
  cloudTestNodeLayer,
  layerCloudRegistry,
  makeFakeCloudSession,
  naming,
  sendFromOutside,
  shownRuns,
  wake,
  workingSince,
  type FakeCloud,
} from "./CloudSession.testkit.ts";
import * as StoredReplyRuns from "./StoredReplyRuns.ts";
import { getThreadRefreshSignals } from "./ThreadRefreshSignals.ts";

const threadId = ThreadId.make("thread:stored-replies");

/** What a T3 client shows; a run cancelled before it started shows nothing. */
const shown = (projection: OrchestrationV2ThreadProjection) =>
  shownRuns(projection).filter((lines) => lines.length > 0);

const statuses = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.map((run) => run.status);

interface Server {
  readonly dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"];
  /** Send a T3 message; the cloud answers "re: <text>", but only starts on a "long task". */
  readonly send: (text: string) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  readonly until: (
    done: (projection: OrchestrationV2ThreadProjection) => boolean,
  ) => Effect.Effect<
    OrchestrationV2ThreadProjection,
    Orchestrator.OrchestratorV2Error,
    Scope.Scope
  >;
}

const showing =
  (...lines: ReadonlyArray<string>) =>
  (projection: OrchestrationV2ThreadProjection) =>
    projection.runs.every((run) => !["queued", "starting", "running"].includes(run.status)) &&
    lines.every((line) => shown(projection).flat().includes(line));

describe("a reply left by a restart", () => {
  const withHome = <A, E, R>(
    test: (home: {
      readonly cloud: FakeCloud;
      /**
       * One server lifetime. A `busy` one never captures the checkpoint of a finished turn, which
       * keeps the next run queued. It ends like a crash, or in the order `serverRuntimeStartup` uses.
       */
      readonly server: <A1, E1, R1>(
        options: {
          readonly busy?: boolean;
          readonly end?: "crash" | "shutdown";
          /** Without them, this server ends before they can act on what happened last. */
          readonly replyRuns?: boolean;
        },
        use: (server: Server) => Effect.Effect<A1, E1, R1>,
      ) => Effect.Effect<A1, never, Exclude<R1, Scope.Scope>>;
    }) => Effect.Effect<A, E, R>,
    scope: "shared" | "owned" = "shared",
  ) =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-stored-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const cloud: FakeCloud = makeFakeCloudSession((prompt) => {
        if (prompt.text !== "long task") return answer(cloud, prompt, `re: ${prompt.text}`);
        cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
        cloud.push("worker", naming(ClaudeSdkFrames.assistantText("part one"), prompt));
      });
      let sent = 0;
      let started = 0;
      return yield* test({
        cloud,
        server: ({ busy = false, end = "crash", replyRuns = true }, use) =>
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const recovery = yield* ProviderRuntimeRecoveryService;
            const sessions = yield* ProviderSessionManagerV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            started += 1;
            if (busy) {
              if (started > 1) yield* recovery.recover;
              yield* worker.runOnce({ lane: "turns" }).pipe(
                Effect.flatMap((worked) => (worked ? Effect.void : worker.awaitWork("turns"))),
                Effect.forever,
                Effect.forkScoped,
              );
            }
            if (replyRuns) {
              const store = yield* Effect.acquireRelease(
                Effect.sync(() => new CloudStore({ path: NodePath.join(homeDir, "cloud.sqlite") })),
                (opened) => Effect.sync(() => opened.close()),
              );
              yield* StoredReplyRuns.make({ store }).pipe(Effect.provide(cloudTestNodeLayer));
            }
            if (started === 1) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make("create"),
                threadId,
                projectId: ProjectId.make("project:stored-replies"),
                title: "Stored replies",
                modelSelection: CLAUDE_MODEL_SELECTION,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
              });
            }
            const result = yield* use({
              dispatch: orchestrator.dispatch,
              send: (text) =>
                Effect.suspend(() => {
                  sent += 1;
                  return orchestrator.dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make(`send:${sent}`),
                    threadId,
                    messageId: MessageId.make(`message:t3:${sent}`),
                    text,
                    attachments: [],
                    dispatchMode: { type: "queue_after_active" },
                    createdBy: "user",
                    creationSource: "web",
                  });
                }).pipe(Effect.asVoid),
              until: Effect.fnUntraced(function* (done) {
                const later = yield* orchestrator.streamDomainEvents.pipe(
                  Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
                  Stream.filter(done),
                  Stream.runHead,
                  Effect.forkScoped({ startImmediately: true }),
                );
                // Opening the thread refreshes a session that `owned` scope no longer follows.
                getThreadRefreshSignals(homeDir).threadOpened(threadId)();
                const now = yield* orchestrator.getThreadProjection(threadId);
                return done(now) ? now : Option.getOrThrow(yield* Fiber.join(later));
              }),
            });
            if (end === "shutdown") {
              yield* sessions.shutdown;
              yield* recovery.reconcile("shutdown");
              // The process lives on for a moment, so its workers see the runs that were cancelled.
              yield* Effect.repeat(orchestrator.getThreadProjection(threadId), { times: 50 });
            }
            return result;
          }).pipe(
            Effect.scoped,
            Effect.provide(
              layerWithRegistry(
                { name: "stored-replies", runtimePolicyOverride: { cwd: homeDir } },
                layerCloudRegistry(cloud.client, homeDir, scope),
                {
                  runEffectWorker: !busy,
                  recoverOnStartup: started > 0,
                  databaseLayer: SqlitePersistence.layerFromPath(
                    NodePath.join(homeDir, "state.sqlite"),
                  ).pipe(Layer.provide(cloudTestNodeLayer)),
                },
              ),
            ),
            Effect.orDie,
          ),
      });
    }).pipe(Effect.scoped, provideDeterministicTestRuntime);

  // regression: #88 the queued run was cancelled and nothing showed what Claude had said
  it.effect.each([
    ["crash", "shared"],
    ["crash", "owned"],
    ["shutdown", "shared"],
    ["shutdown", "owned"],
  ] as const)("appears once after a %s (%s scope)", ([end, scope]) =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true, end },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            answer(cloud, sendFromOutside(cloud, "from my phone"), "hello phone");
            yield* until((projection) => statuses(projection).join() === "completed,queued");
          }),
        );
        const expected = [
          ["user: ping", "claude: re: ping"],
          ["user: from my phone", "claude: hello phone"],
        ];

        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            expect(shown(yield* until(showing("claude: hello phone")))).toEqual(expected);
          }),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("anything else?");
            expect(shown(yield* until(showing("claude: re: anything else?")))).toEqual([
              ...expected,
              ["user: anything else?", "claude: re: anything else?"],
            ]);
          }),
        );

        expect(cloud.sessionsCreated()).toBe(1);
        expect(cloud.prompts.map((prompt) => prompt.text)).toEqual(["ping", "anything else?"]);
      }),
      scope,
    ),
  );

  it.effect("appears once when the server restarts again before its new run starts", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            answer(cloud, sendFromOutside(cloud, "from my phone"), "hello phone");
            yield* until((projection) => statuses(projection).join() === "completed,queued");
          }),
        );
        yield* server({ busy: true, end: "shutdown" }, ({ until }) =>
          until((projection) => statuses(projection).join() === "completed,cancelled,queued"),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            expect(shown(yield* until(showing("claude: hello phone")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["user: from my phone", "claude: hello phone"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("gets a run for each prompt, also next to a background wake", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            answer(cloud, sendFromOutside(cloud, "say alpha"), "alpha");
            wake(cloud, "the build is done");
            answer(cloud, sendFromOutside(cloud, "say beta"), "beta");
            yield* until((projection) => statuses(projection).join() === "completed,queued");
          }),
        );
        // These come in while no server is running.
        wake(cloud, "the lint is clean");
        answer(cloud, sendFromOutside(cloud, "say gamma"), "gamma");
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* until(showing("claude: gamma"));
            yield* send("anything else?");
            expect(shown(yield* until(showing("claude: re: anything else?")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["user: say alpha", "claude: alpha"],
              ["notice: Background activity updated", "claude: the build is done"],
              ["user: say beta", "claude: beta"],
              ["notice: Background activity updated", "claude: the lint is clean"],
              ["user: say gamma", "claude: gamma"],
              ["user: anything else?", "claude: re: anything else?"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("does not come back when a run had shown it", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        const before = yield* server(
          { end: "shutdown" },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until(showing("claude: re: ping"));
            answer(cloud, sendFromOutside(cloud, "say alpha"), "alpha");
            yield* until(showing("claude: alpha"));
            wake(cloud, "the build is done");
            return shown(yield* until(showing("claude: the build is done")));
          }),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("anything else?");
            expect(shown(yield* until(showing("claude: re: anything else?")))).toEqual([
              ...before,
              ["user: anything else?", "claude: re: anything else?"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("counts the work of its new run from the restart", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            wake(cloud, "the build is done");
            yield* until((projection) => statuses(projection).join() === "completed,queued");
          }),
        );
        yield* TestClock.adjust("8 hours");
        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            const projection = yield* until(showing("claude: the build is done"));
            expect(shown(projection)).toEqual([
              ["user: ping", "claude: re: ping"],
              ["notice: Background activity updated", "claude: the build is done"],
            ]);
            expect(workingSince(projection).at(-1)).toBe(8 * 60);
          }),
        );
      }),
    ),
  );

  it.effect("goes on when Claude was still writing it", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            const outside = sendFromOutside(cloud, "from my phone");
            cloud.push("worker", naming(ClaudeSdkFrames.init(), outside));
            cloud.push("worker", naming(ClaudeSdkFrames.assistantText("one moment"), outside));
            yield* until((projection) => statuses(projection).join() === "completed,queued");
          }),
        );
        cloud.push("worker", ClaudeSdkFrames.assistantText("hello phone"));
        cloud.push("worker", ClaudeSdkFrames.result({ result: "hello phone" }));
        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            expect(shown(yield* until(showing("claude: hello phone")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["user: from my phone", "claude: one moment", "claude: hello phone"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("is not lost when the server stops right after its run started", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        const outside = yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until(showing("claude: re: ping"));
            const prompt = sendFromOutside(cloud, "from my phone");
            cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
            yield* until((projection) => shown(projection).flat().includes("user: from my phone"));
            return prompt;
          }),
        );
        cloud.push("worker", naming(ClaudeSdkFrames.assistantText("hello phone"), outside));
        cloud.push("worker", naming(ClaudeSdkFrames.result({ result: "hello phone" }), outside));
        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            expect(shown(yield* until(showing("claude: hello phone")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["user: from my phone"],
              ["user: from my phone", "claude: hello phone"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("does not repeat the part that a run had shown", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        const outside = yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until(showing("claude: re: ping"));
            const prompt = sendFromOutside(cloud, "from my phone");
            cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
            cloud.push("worker", naming(ClaudeSdkFrames.assistantText("one moment"), prompt));
            yield* until((projection) => shown(projection).flat().includes("claude: one moment"));
            return prompt;
          }),
        );
        cloud.push("worker", naming(ClaudeSdkFrames.assistantText("hello phone"), outside));
        cloud.push("worker", naming(ClaudeSdkFrames.result({ result: "hello phone" }), outside));
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("anything else?");
            const lines = shown(
              yield* until(showing("claude: hello phone", "claude: re: anything else?")),
            ).flat();
            for (const line of ["user: from my phone", "claude: one moment", "claude: hello phone"])
              expect(lines.filter((candidate) => candidate === line)).toHaveLength(1);
          }),
        );
      }),
    ),
  );

  it.effect.each(["before", "after"] as const)(
    "ends when Claude had given it up and went on %s the restart",
    (time) =>
      withHome(
        Effect.fnUntraced(function* ({ cloud, server }) {
          // The VM went away, and a new one goes on with the next prompt.
          const goOn = () => answer(cloud, sendFromOutside(cloud, "still there?"), "yes");
          yield* server(
            { busy: true },
            Effect.fnUntraced(function* ({ send, until }) {
              yield* send("ping");
              yield* until((projection) => statuses(projection).join() === "completed");
              cloud.push("worker", ClaudeSdkFrames.init());
              cloud.push("worker", ClaudeSdkFrames.assistantText("building"));
              if (time === "before") goOn();
              yield* until((projection) => statuses(projection).join() === "completed,queued");
              yield* Effect.promise(cloud.stored);
            }),
          );
          if (time === "after") goOn();
          yield* server(
            {},
            Effect.fnUntraced(function* ({ until }) {
              expect(shown(yield* until(showing("claude: yes")))).toEqual([
                ["user: ping", "claude: re: ping"],
                ["notice: Background activity updated", "claude: building"],
                ["user: still there?", "claude: yes"],
              ]);
            }),
          );
        }),
      ),
  );

  it.effect("does not keep the thread working when Claude never goes on", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            cloud.push("worker", ClaudeSdkFrames.init());
            cloud.push("worker", ClaudeSdkFrames.assistantText("building"));
            yield* until((projection) => statuses(projection).join() === "completed,queued");
            yield* Effect.promise(cloud.stored);
          }),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* until((projection) => shown(projection).flat().includes("claude: building"));
            yield* send("anything else?");
            yield* until(
              (projection) => statuses(projection).join() === "completed,cancelled,running,queued",
            );
            yield* TestClock.adjust("2 minutes");
            expect(shown(yield* until(showing("claude: re: anything else?")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["notice: Background activity updated", "claude: building"],
              ["user: anything else?", "claude: re: anything else?"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("does not keep the thread working behind another reply either", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            answer(cloud, sendFromOutside(cloud, "say alpha"), "alpha");
            cloud.push("worker", ClaudeSdkFrames.init());
            cloud.push("worker", ClaudeSdkFrames.assistantText("building"));
            yield* until((projection) => statuses(projection).join() === "completed,queued");
            yield* Effect.promise(cloud.stored);
          }),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* until((projection) => shown(projection).flat().includes("claude: building"));
            yield* send("anything else?");
            yield* until(
              (projection) => statuses(projection).slice(-2).join() === "running,queued",
            );
            yield* TestClock.adjust("2 minutes");
            expect(shown(yield* until(showing("claude: re: anything else?")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["user: say alpha", "claude: alpha"],
              ["notice: Background activity updated", "claude: building"],
              ["user: anything else?", "claude: re: anything else?"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("goes on behind a wake that Claude had given up", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            for (const text of ["building", "building again"]) {
              cloud.push("worker", ClaudeSdkFrames.init());
              cloud.push("worker", ClaudeSdkFrames.assistantText(text));
            }
            yield* until((projection) => statuses(projection).join() === "completed,queued");
            yield* Effect.promise(cloud.stored);
          }),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            yield* until(
              (projection) =>
                shown(projection).flat().includes("claude: building again") &&
                statuses(projection).at(-1) === "running",
            );
            cloud.push("worker", ClaudeSdkFrames.assistantText("the build is done"));
            cloud.push("worker", ClaudeSdkFrames.result({ result: "the build is done" }));
            expect(shown(yield* until(showing("claude: the build is done")))).toEqual([
              ["user: ping", "claude: re: ping"],
              [
                "notice: Background activity updated",
                "claude: building",
                "claude: building again",
                "claude: the build is done",
              ],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("shows the rest of a T3 turn that the restart cut off", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("long task");
            yield* until((projection) => shown(projection).flat().includes("claude: part one"));
          }),
        );
        const [longTask] = cloud.prompts;
        cloud.push("worker", naming(ClaudeSdkFrames.assistantText("part two"), longTask!));
        cloud.push("worker", naming(ClaudeSdkFrames.result({ result: "part two" }), longTask!));
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("anything else?");
            const lines = shown(
              yield* until(showing("claude: part two", "claude: re: anything else?")),
            ).flat();
            expect(lines.filter((line) => line === "claude: part two")).toHaveLength(1);
          }),
        );
      }),
    ),
  );

  it.effect("shows a reply from while no server ran next to a new T3 message", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until(showing("claude: re: ping"));
          }),
        );
        answer(cloud, sendFromOutside(cloud, "from my phone"), "hello phone");
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("anything else?");
            const lines = shown(
              yield* until(showing("claude: hello phone", "claude: re: anything else?")),
            ).flat();
            for (const line of ["user: from my phone", "claude: hello phone"])
              expect(lines.filter((candidate) => candidate === line)).toHaveLength(1);
          }),
        );
      }),
    ),
  );

  it.effect("appears when only the start of a background wake was stored", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            cloud.push("worker", ClaudeSdkFrames.init());
            yield* until((projection) => statuses(projection).join() === "completed,queued");
          }),
        );
        cloud.push("worker", ClaudeSdkFrames.assistantText("the build is done"));
        cloud.push("worker", ClaudeSdkFrames.result({ result: "the build is done" }));
        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            expect(shown(yield* until(showing("claude: the build is done")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["notice: Background activity updated", "claude: the build is done"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("stays away when the server stops right after Stop", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true, replyRuns: false },
          Effect.fnUntraced(function* ({ dispatch, send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            answer(cloud, sendFromOutside(cloud, "from my phone"), "hello phone");
            const { runs } = yield* until(
              (projection) => statuses(projection).join() === "completed,queued",
            );
            yield* dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("cancel"),
              threadId,
              runId: runs[1]!.id,
            });
          }),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ send, until }) {
            yield* send("anything else?");
            expect(shown(yield* until(showing("claude: re: anything else?")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["user: anything else?", "claude: re: anything else?"],
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("stays away when Stop had cancelled its run", () =>
    withHome(
      Effect.fnUntraced(function* ({ cloud, server }) {
        yield* server(
          { busy: true },
          Effect.fnUntraced(function* ({ dispatch, send, until }) {
            yield* send("ping");
            yield* until((projection) => statuses(projection).join() === "completed");
            answer(cloud, sendFromOutside(cloud, "from my phone"), "hello phone");
            const { runs } = yield* until(
              (projection) => statuses(projection).join() === "completed,queued",
            );
            yield* dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("cancel"),
              threadId,
              runId: runs[1]!.id,
            });
            // Its run is queued only once the first one was dropped.
            answer(cloud, sendFromOutside(cloud, "say beta"), "beta");
            yield* until(
              (projection) => statuses(projection).join() === "completed,cancelled,queued",
            );
          }),
        );
        yield* server(
          {},
          Effect.fnUntraced(function* ({ until }) {
            expect(shown(yield* until(showing("claude: beta")))).toEqual([
              ["user: ping", "claude: re: ping"],
              ["user: say beta", "claude: beta"],
            ]);
          }),
        );
      }),
    ),
  );
});
