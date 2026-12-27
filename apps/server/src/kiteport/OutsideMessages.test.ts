// oxlint-disable effecttsgo/node-builtin-import -- test keeps a temporary Kiteport home
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@effect/vitest";
import type { CloudEventEnvelope } from "@kiteport/claude-cloud";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { provideDeterministicTestRuntime } from "../../testkit/DeterministicRuntime.ts";
import { CLAUDE_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { ClaudeSdkFrames } from "../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  layerCloudRegistry,
  makeFakeCloudSession,
  type FakeCloudPrompt,
} from "./CloudSession.testkit.ts";
import { HeldOutsidePrompts } from "./OutsideMessages.ts";
import { getThreadRefreshSignals } from "./ThreadRefreshSignals.ts";

type Cloud = ReturnType<typeof makeFakeCloudSession>;

const threadId = ThreadId.make("thread:outside-messages");

/** The worker names the prompts a frame answers, as recorded from cloud sessions on 2026-12-26. */
const naming = (frame: SDKMessage, ...prompts: ReadonlyArray<FakeCloudPrompt>) => ({
  ...frame,
  user_message_uuids: prompts.map((prompt) => prompt.uuid),
});

let outsideCount = 0;
/** A prompt from claude.ai, a Claude app or another Kiteport. */
const sendFromOutside = (cloud: Cloud, text: string): FakeCloudPrompt => {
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

const answer = (cloud: Cloud, prompt: FakeCloudPrompt, reply: string) => {
  cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
  cloud.push("worker", naming(ClaudeSdkFrames.status("requesting"), prompt));
  cloud.push("worker", naming(ClaudeSdkFrames.assistantText(reply), prompt));
  cloud.push("worker", naming(ClaudeSdkFrames.result({ result: reply }), prompt));
};

/** Claude starts a turn that answers no prompt, such as after a background task. */
const wake = (cloud: Cloud, reply: string) => {
  cloud.push("worker", ClaudeSdkFrames.init());
  cloud.push("worker", ClaudeSdkFrames.assistantText(reply));
  cloud.push("worker", ClaudeSdkFrames.result({ result: reply }));
};

/** What a T3 client shows, one list of lines per run. */
const shownRuns = (projection: OrchestrationV2ThreadProjection) =>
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
const workingSince = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.map(
    (run) => DateTime.toEpochMillis(orchestrationV2RunWorkStartedAt(run)) / 60_000,
  );

const scopes = ["shared", "owned"] as const;

describe.each(scopes)("a prompt sent outside T3 (%s scope)", (scope) => {
  /** Run a thread whose cloud session answers each T3 prompt through `onPrompt`. */
  const withThread = <A, E, R>(
    onPrompt: (cloud: Cloud, prompt: FakeCloudPrompt) => void,
    test: (thread: {
      readonly cloud: Cloud;
      readonly send: (text: string) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
      /** Fetch what happened outside, then wait for this many finished runs. */
      readonly finishedRuns: (
        count: number,
      ) => Effect.Effect<
        OrchestrationV2ThreadProjection,
        Orchestrator.OrchestratorV2Error,
        Scope.Scope
      >;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-outside-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const cloud: Cloud = makeFakeCloudSession((prompt) => onPrompt(cloud, prompt));
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:outside-messages"),
          title: "Outside messages",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        let sent = 0;
        return yield* test({
          cloud,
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
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
            }).pipe(Effect.asVoid),
          finishedRuns: Effect.fnUntraced(function* (count) {
            const finished = (projection: OrchestrationV2ThreadProjection) =>
              projection.runs.length >= count &&
              projection.runs.every((run) => run.status === "completed");
            const later = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) => event.type === "run.updated"),
              Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
              Stream.filter(finished),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            );
            getThreadRefreshSignals(homeDir).threadOpened(threadId)();
            const now = yield* orchestrator.getThreadProjection(threadId);
            return finished(now) ? now : Option.getOrThrow(yield* Fiber.join(later));
          }),
        });
      }).pipe(
        Effect.provide(
          layerWithRegistry(
            { name: "outside-messages", runtimePolicyOverride: { cwd: homeDir } },
            layerCloudRegistry(cloud.client, homeDir, scope),
          ),
        ),
      );
    }).pipe(Effect.scoped, provideDeterministicTestRuntime);

  // regression: #82 the thread showed "Background task completed." instead of the message
  it.effect("opens the run that answers it with its own text", () =>
    withThread(
      (cloud, prompt) => answer(cloud, prompt, "pong"),
      Effect.fnUntraced(function* ({ cloud, send, finishedRuns }) {
        yield* send("ping");
        yield* finishedRuns(1);
        answer(cloud, sendFromOutside(cloud, "from my phone"), "hello phone");

        const projection = yield* finishedRuns(2);

        expect(shownRuns(projection)).toEqual([
          ["user: ping", "claude: pong"],
          ["user: from my phone", "claude: hello phone"],
        ]);

        expect(
          projection.messages.filter((message) => message.role === "user").map(({ text }) => text),
        ).toEqual(["ping", "from my phone"]);
        expect(cloud.prompts.map((prompt) => prompt.text)).toEqual(["ping"]);
      }),
    ),
  );

  it.effect("gives each of several answered prompts a run of its own", () =>
    withThread(
      (cloud, prompt) => answer(cloud, prompt, "pong"),
      Effect.fnUntraced(function* ({ cloud, send, finishedRuns }) {
        yield* send("ping");
        yield* finishedRuns(1);
        for (const name of ["alpha", "beta", "gamma"]) {
          answer(cloud, sendFromOutside(cloud, `say ${name}`), name);
        }

        expect(shownRuns(yield* finishedRuns(4))).toEqual([
          ["user: ping", "claude: pong"],
          ["user: say alpha", "claude: alpha"],
          ["user: say beta", "claude: beta"],
          ["user: say gamma", "claude: gamma"],
        ]);
      }),
    ),
  );

  // regression: #89 "Working for" counted from an earlier run
  it.effect("counts the work from the message, and a background wake from the run before", () =>
    withThread(
      (cloud, prompt) => answer(cloud, prompt, "pong"),
      Effect.fnUntraced(function* ({ cloud, send, finishedRuns }) {
        yield* send("ping");
        let projection = yield* finishedRuns(1);
        for (const next of [
          () => wake(cloud, "the build is done"),
          () => answer(cloud, sendFromOutside(cloud, "say alpha"), "alpha"),
          () => answer(cloud, sendFromOutside(cloud, "say beta"), "beta"),
          () => wake(cloud, "the tests are done"),
        ]) {
          yield* TestClock.adjust("1 minute");
          next();
          projection = yield* finishedRuns(projection.runs.length + 1);
        }

        expect(shownRuns(projection).map(([opening]) => opening)).toEqual([
          "user: ping",
          "notice: Background activity updated",
          "user: say alpha",
          "user: say beta",
          "notice: Background activity updated",
        ]);
        expect(workingSince(projection)).toEqual([0, 0, 2, 3, 3]);
      }),
    ),
  );

  it.effect("shows inside the running turn when Claude reads it there", () =>
    withThread(
      (cloud, prompt) => {
        const tool = { id: "toolu_1", name: "Bash", input: { command: "sleep 8" } };
        cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
        cloud.push("worker", naming(ClaudeSdkFrames.assistantToolUse(tool), prompt));
        const outside = sendFromOutside(cloud, "also say gamma");
        cloud.push("worker", ClaudeSdkFrames.toolResult({ toolUseId: tool.id, content: "" }));
        cloud.push("worker", naming(ClaudeSdkFrames.status("requesting"), prompt, outside));
        cloud.push("worker", ClaudeSdkFrames.assistantText("slow gamma"));
        cloud.push(
          "worker",
          naming(ClaudeSdkFrames.result({ result: "slow gamma" }), prompt, outside),
        );
      },
      Effect.fnUntraced(function* ({ send, finishedRuns }) {
        yield* send("sleep, then say slow");

        expect(shownRuns(yield* finishedRuns(1))).toEqual([
          [
            "user: sleep, then say slow",
            "tool: sleep 8",
            "user: also say gamma",
            "claude: slow gamma",
          ],
        ]);
      }),
    ),
  );

  it.effect("waits for its own turn when the running one ends without reading it", () =>
    withThread(
      (cloud, prompt) => {
        cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
        const outside = sendFromOutside(cloud, "say next");
        cloud.push("worker", naming(ClaudeSdkFrames.assistantText("first"), prompt));
        cloud.push("worker", naming(ClaudeSdkFrames.result({ result: "first" }), prompt));
        answer(cloud, outside, "next");
      },
      Effect.fnUntraced(function* ({ send, finishedRuns }) {
        yield* send("say first");

        expect(shownRuns(yield* finishedRuns(2))).toEqual([
          ["user: say first", "claude: first"],
          ["user: say next", "claude: next"],
        ]);
      }),
    ),
  );

  it.effect("shows with its reply when a T3 message is sent at the same time", () =>
    withThread(
      (cloud, prompt) => {
        if (prompt.text === "ping") {
          answer(cloud, sendFromOutside(cloud, "say alpha"), "alpha");
          answer(cloud, prompt, "pong");
        } else {
          const outside = sendFromOutside(cloud, "say beta");
          cloud.push("worker", naming(ClaudeSdkFrames.init(), outside, prompt));
          cloud.push("worker", naming(ClaudeSdkFrames.assistantText("beta pong"), outside, prompt));
          cloud.push(
            "worker",
            naming(ClaudeSdkFrames.result({ result: "beta pong" }), outside, prompt),
          );
        }
      },
      Effect.fnUntraced(function* ({ send, finishedRuns }) {
        yield* send("ping");
        yield* finishedRuns(1);
        yield* send("ping again");

        expect(shownRuns(yield* finishedRuns(2))).toEqual([
          ["user: ping", "user: say alpha", "claude: alpha", "claude: pong"],
          ["user: ping again", "user: say beta", "claude: beta pong"],
        ]);
      }),
    ),
  );

  it.effect("keeps its text next to a background wake", () =>
    withThread(
      (cloud, prompt) => answer(cloud, prompt, "pong"),
      Effect.fnUntraced(function* ({ cloud, send, finishedRuns }) {
        yield* send("ping");
        yield* finishedRuns(1);
        answer(cloud, sendFromOutside(cloud, "say alpha"), "alpha");
        wake(cloud, "the build is done");
        cloud.push(
          "worker",
          ClaudeSdkFrames.result({
            result: "",
            numTurns: 0,
            origin: { kind: "task-notification" },
          }),
        );
        answer(cloud, sendFromOutside(cloud, "say beta"), "beta");

        expect(shownRuns(yield* finishedRuns(4))).toEqual([
          ["user: ping", "claude: pong"],
          ["user: say alpha", "claude: alpha"],
          ["notice: Background activity updated", "claude: the build is done"],
          ["user: say beta", "claude: beta"],
        ]);
      }),
    ),
  );

  it.effect("leaves the report of a finished background task", () =>
    withThread(
      (cloud, prompt) => {
        const task = { task_id: "bash_1", task_type: "local_bash", description: "build" };
        cloud.push("worker", naming(ClaudeSdkFrames.init(), prompt));
        cloud.push("worker", {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [task],
        });
        cloud.push("worker", naming(ClaudeSdkFrames.assistantText("started"), prompt));
        cloud.push("worker", naming(ClaudeSdkFrames.result({ result: "started" }), prompt));
      },
      Effect.fnUntraced(function* ({ cloud, send, finishedRuns }) {
        yield* send("build in the background");
        yield* finishedRuns(1);
        cloud.push(
          "worker",
          ClaudeSdkFrames.taskNotification({ taskId: "bash_1", summary: "The build finished" }),
        );
        const outside = sendFromOutside(cloud, "how is it going?");
        cloud.push("worker", ClaudeSdkFrames.init());
        cloud.push("worker", ClaudeSdkFrames.assistantText("the build is done"));
        cloud.push("worker", ClaudeSdkFrames.result({ result: "the build is done" }));
        answer(cloud, outside, "all done");

        const projection = yield* finishedRuns(3);

        expect(shownRuns(projection)).toEqual([
          ["user: build in the background", "claude: started"],
          ['notice: Command "build" finished', "claude: the build is done"],
          ["user: how is it going?", "claude: all done"],
        ]);
        expect(projection.messages.map((message) => message.text)).toContain("The build finished");
      }),
    ),
  );

  it.effect("leaves the text of a wake Claude started itself", () =>
    withThread(
      (cloud, prompt) => answer(cloud, prompt, "pong"),
      Effect.fnUntraced(function* ({ cloud, send, finishedRuns }) {
        yield* send("ping");
        yield* finishedRuns(1);
        wake(cloud, "the build is done");

        const projection = yield* finishedRuns(2);

        expect(shownRuns(projection)).toEqual([
          ["user: ping", "claude: pong"],
          ["notice: Background activity updated", "claude: the build is done"],
        ]);

        expect(projection.messages.map((message) => message.text)).toContain(
          "Background task completed.",
        );
      }),
    ),
  );
});

describe("HeldOutsidePrompts", () => {
  const event = (source: string, payload: Record<string, unknown>): CloudEventEnvelope => ({
    eventId: "event",
    eventType: String(payload.type),
    sequenceNum: "1",
    source,
    payload,
    raw: {},
  });
  const prompt = (uuid: string, content: unknown) =>
    event("client", { type: "user", uuid, message: { role: "user", content } });

  it("holds only prompts the thread does not show yet", () => {
    const held = new HeldOutsidePrompts((uuid) => uuid === "from-t3");
    expect(held.hold(prompt("from-t3", "hi"))).toBe(false);
    expect(held.hold(event("worker", prompt("worker", "hi").payload))).toBe(false);
    expect(held.hold(prompt("tool", [{ type: "tool_result", tool_use_id: "toolu_1" }]))).toBe(
      false,
    );
    expect(held.hold(prompt("outside", "hi"))).toBe(true);
  });

  it("releases a prompt once, with the event that answers it", () => {
    const held = new HeldOutsidePrompts(() => false);
    held.hold(prompt("first", "one"));
    held.hold(prompt("second", [{ type: "image", source: {} }]));
    const answers = (...uuids: ReadonlyArray<string>) =>
      held
        .release(event("worker", { type: "system", user_message_uuids: uuids }))
        .map(([, { text }]) => text);
    expect(answers("other")).toEqual([]);
    expect(answers("first", "second")).toEqual(["one", "[image]"]);
    expect(answers("first", "second")).toEqual([]);
  });
});
