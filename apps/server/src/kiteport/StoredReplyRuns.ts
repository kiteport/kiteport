import type { UnshownReply } from "@kiteport/claude-cloud";
import {
  CommandId,
  ProviderDriverKind,
  ThreadId,
  type OrchestrationV2StoredEvent,
  type RunId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { isBufferedProviderNotification } from "../orchestration-v2/NotificationMailbox.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { getCloudRuntime, type CloudRuntime } from "./CloudRuntime.ts";
import { openRunWithPrompt, outsidePromptOf } from "./OutsideMessages.ts";
import { readReply, storedReplyRuns, type StoredReply } from "./StoredReplies.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** The recovery cancels queued wakes on a restart; anything else that cancels one is a decision. */
const cancelledByRestart = ({ commandId }: OrchestrationV2StoredEvent): boolean =>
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
  /** Cancelled runs whose reply was dropped; a run can be updated again after it ended. */
  const dropped = new Set<RunId>();

  const stillUnshown = <Reply extends UnshownReply>(replies: ReadonlyArray<Reply>) => {
    const unshown = new Set(
      store.listUnshownReplies().map(({ sessionId, startSeq }) => `${sessionId}:${startSeq}`),
    );
    return replies.filter(({ sessionId, startSeq }) => unshown.has(`${sessionId}:${startSeq}`));
  };

  const readLeftovers = () => {
    for (const reply of store.listUnshownReplies()) {
      const session = store.getSession(reply.sessionId);
      if (session?.threadId === undefined) continue;
      const stored = { ...reply, endSeq: session.lastSeq };
      const { finished, hasContent } = readReply(store, stored, "");
      if (hasContent) {
        const threadId = ThreadId.make(session.threadId);
        leftovers.set(threadId, [...(leftovers.get(threadId) ?? []), stored]);
      } else if (finished) {
        store.markReplyShown(reply);
      }
    }
  };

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

  /** Stop drops the reply whose run was next, so a later restart must not bring it back. */
  const dropNextReply = (threadId: ThreadId) => {
    const sessions = new Map(
      store.listSessionsByThreadId(threadId).map((session) => [session.sessionId, session]),
    );
    for (const reply of store.listUnshownReplies()) {
      const session = sessions.get(reply.sessionId);
      if (session === undefined) continue;
      store.markReplyShown(reply);
      if (readReply(store, { ...reply, endSeq: session.lastSeq }, "").hasContent) return;
    }
  };

  const runEnded = Effect.fn("kiteport.StoredReplyRuns.runEnded")(
    function* (stored: OrchestrationV2StoredEvent) {
      const { event } = stored;
      if (event.type !== "run.updated") return;
      const { threadId, payload: run } = event;
      if (!ThreadManagementService.isTerminalRunStatus(run.status)) return;
      const wasPending = storedReplyRuns.get(threadId)?.messageId === run.userMessageId;
      if (wasPending) storedReplyRuns.delete(threadId);
      const stopped = run.status === "cancelled" || run.status === "interrupted";
      if (!stopped || run.startedAt !== null || cancelledByRestart(stored)) return;
      if (store.listUnshownReplies().length === 0) return;
      const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
        messageIds: [run.userMessageId],
      });
      const message = messages.find(({ id }) => id === run.userMessageId);
      if (message === undefined || !isBufferedProviderNotification(message)) return;
      if (dropped.has(run.id)) return;
      dropped.add(run.id);
      dropNextReply(threadId);
      if (wasPending) yield* showLeftovers(threadId);
    },
    (effect, { event }) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not follow the run of a stored reply", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const threadId of leftovers.keys()) storedReplyRuns.delete(threadId);
    }),
  );
  yield* forkParked(
    Effect.gen(function* () {
      readLeftovers();
      const afterSequence = yield* events.latestSequence();
      yield* Effect.forkScoped(
        Stream.runForEach(events.stream({ afterSequence, eventType: "run.updated" }), runEnded),
      );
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
