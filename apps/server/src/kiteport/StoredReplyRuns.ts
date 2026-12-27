import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { getCloudRuntime, type CloudRuntime } from "./CloudRuntime.ts";
import { openRunWithPrompt, outsidePromptOf } from "./OutsideMessages.ts";
import { readReply, replyItemIds, storedReplyRuns, type StoredReply } from "./StoredReplies.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** T3's recovery cancels every unfinished run; what else ends a run also settles its reply. */
const endedByRestart = ({ commandId, event }: OrchestrationV2StoredEvent): boolean =>
  event.type === "run.updated" &&
  event.payload.status === "cancelled" &&
  commandId?.startsWith("command:runtime-reconcile:") === true;

/** Gives replies that were stored but not shown before a restart a run of their own. */
export const make = Effect.fn("kiteport.StoredReplyRuns.make")(function* ({
  store,
}: Pick<CloudRuntime, "store">) {
  const events = yield* EventSinkV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  /** What the last server left behind, by thread. Later replies reach ClaudeAdapter as they come. */
  const leftovers = new Map<ThreadId, ReadonlyArray<StoredReply>>();

  const stillUnshown = (replies: ReadonlyArray<StoredReply>) => {
    const unshown = new Set(
      store.listUnshownReplies().map(({ sessionId, startSeq }) => `${sessionId}:${startSeq}`),
    );
    return replies.filter(({ sessionId, startSeq }) => unshown.has(`${sessionId}:${startSeq}`));
  };

  /** Whether the run that was to show a reply ended by itself or by Stop, not by the restart. */
  const runSettled = Effect.fn("kiteport.StoredReplyRuns.runSettled")(function* (
    threadId: ThreadId,
    messageId: string,
    throughSequence: number,
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runForMessageId: MessageId.make(messageId),
    });
    const run = runs[0];
    if (run === undefined || !ThreadManagementService.isTerminalRunStatus(run.status)) return false;
    if (run.status === "failed" && run.startedAt === null) return false;
    if (run.status !== "cancelled") return true;
    const ended = yield* events
      .stream({ threadId, eventType: "run.updated", throughSequence })
      .pipe(
        Stream.filter(({ event }) => event.type === "run.updated" && event.payload.id === run.id),
        Stream.runLast,
      );
    return Option.isSome(ended) && !endedByRestart(ended.value);
  });

  /** The Claude item ids a thread has; thinking has the id of its frame with a suffix. */
  const readItemIds = Effect.fn("kiteport.StoredReplyRuns.readItemIds")(function* (
    threadId: ThreadId,
  ) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"]);
    return new Set(turnItems.map(({ nativeItemRef }) => nativeItemRef?.nativeId?.split(":")[0]));
  });

  const readLeftover = Effect.fn("kiteport.StoredReplyRuns.readLeftover")(
    function* (threadId: ThreadId, reply: StoredReply, throughSequence: number) {
      const { frames, finished } = readReply(store, reply, "");
      const itemIds = replyItemIds(frames);
      if (
        // Claude started a turn and left nothing.
        (finished && frames.every((frame) => frame.type === "system")) ||
        (reply.messageId !== undefined &&
          (yield* runSettled(threadId, reply.messageId, throughSequence))) ||
        // The run was cut off, or the reply went into the run of a T3 message.
        !(yield* readItemIds(threadId)).isDisjointFrom(new Set(itemIds))
      ) {
        store.markReplyShown(reply);
      } else {
        leftovers.set(threadId, [...(leftovers.get(threadId) ?? []), reply]);
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not check a reply from before the restart", { threadId, cause }),
        ),
      ),
  );

  /** Queue the run that shows what is left; ClaudeAdapter splits it like wakes it buffered itself. */
  const showLeftovers = Effect.fn("kiteport.StoredReplyRuns.showLeftovers")(
    function* (threadId: ThreadId) {
      const replies = stillUnshown(leftovers.get(threadId) ?? []);
      const first = replies[0];
      if (first === undefined) return;
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      if (thread.archivedAt !== null || thread.deletedAt !== null) return;
      // A provider item id makes `isOutsideWake` count the work from now, not from the last run.
      const messageId = IdAllocator.derive.messageFromProviderItem({
        driver: CLAUDE_DRIVER,
        nativeItemId: `stored-reply:${yield* random.uuidV4()}`,
      });
      const readFrames = (nativeSessionId: string) => {
        const frames = stillUnshown(replies).flatMap(
          (reply) => readReply(store, reply, nativeSessionId).frames,
        );
        if (frames[0] !== undefined) openRunWithPrompt(frames[0], messageId);
        return frames;
      };
      const opening = readReply(store, first, "").frames[0];
      const prompt = opening === undefined ? undefined : outsidePromptOf(opening);
      store.setReplyMessage(first, messageId);
      storedReplyRuns.set(threadId, { messageId, readFrames });
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:${messageId}`),
          threadId,
          messageId,
          text: prompt?.text ?? "Background task completed.",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "provider",
        })
        .pipe(Effect.onError(() => Effect.sync(() => storedReplyRuns.delete(threadId))));
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not show a reply from before the restart", { threadId, cause }),
        ),
      ),
  );

  /** What a run showed is in the thread by the time it ends, and Stop drops what it did not. */
  const runEnded = (stored: OrchestrationV2StoredEvent): Effect.Effect<void> => {
    const { event } = stored;
    if (event.type !== "run.updated") return Effect.void;
    const { threadId, payload: run } = event;
    if (!ThreadManagementService.isTerminalRunStatus(run.status)) return Effect.void;
    const wasPending = storedReplyRuns.get(threadId)?.messageId === run.userMessageId;
    if (wasPending) storedReplyRuns.delete(threadId);
    if (endedByRestart(stored)) return Effect.void;
    // Its reply can still be shown by a later server.
    if (run.status === "failed" && run.startedAt === null) return Effect.void;
    for (const reply of store.listUnshownReplies()) {
      if (reply.messageId === run.userMessageId) store.markReplyShown(reply);
    }
    return wasPending ? showLeftovers(threadId) : Effect.void;
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const threadId of leftovers.keys()) storedReplyRuns.delete(threadId);
    }),
  );
  yield* forkParked(
    Effect.gen(function* () {
      // Read before any session opens: its events continue after what is stored now.
      const unshown = store.listUnshownReplies().flatMap((reply) => {
        const session = store.getSession(reply.sessionId);
        return session?.threadId === undefined
          ? []
          : [{ threadId: ThreadId.make(session.threadId), endSeq: session.lastSeq, reply }];
      });
      const afterSequence = yield* events.latestSequence();
      yield* Effect.forkScoped(
        Stream.runForEach(events.stream({ afterSequence, eventType: "run.updated" }), runEnded),
      );
      for (const { threadId, endSeq, reply } of unshown) {
        yield* readLeftover(threadId, { ...reply, endSeq }, afterSequence);
      }
      yield* Effect.forEach([...leftovers.keys()], showLeftovers, { discard: true });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read the replies from before the restart", { cause }),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* make(getCloudRuntime(config.baseDir));
  }),
);
