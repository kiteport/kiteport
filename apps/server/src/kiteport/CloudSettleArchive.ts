import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { getCloudRuntime, type CloudRuntime } from "./CloudRuntime.ts";
import type { ThreadOpenState } from "./CloudSessionArchiver.ts";

/** Pinning a settled thread reopens it without a `thread.unsettled` event. */
const changesOpenState = (event: OrchestrationV2DomainEvent): boolean =>
  event.type === "thread.settled" ||
  event.type === "thread.unsettled" ||
  event.type === "thread.pinned" ||
  event.type === "thread.archived" ||
  event.type === "thread.unarchived" ||
  event.type === "thread.deleted";

const openStateOf = (
  thread: Pick<OrchestrationV2AppThread, "settledOverride" | "archivedAt" | "deletedAt">,
): ThreadOpenState => {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return "closed";
  return thread.settledOverride === "settled" ? "settled" : "open";
};

/**
 * Settling, archiving or deleting a thread in T3 archives its Claude cloud session; once none of
 * them applies, the session is unarchived. Delete archives too, so it can be undone in Claude.
 */
export const make = Effect.fn("kiteport.CloudSettleArchive.make")(function* (
  runtime: Pick<CloudRuntime, "archiver" | "coordinator">,
) {
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const { archiver, coordinator } = runtime;

  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      archiver.setThreadStateReader((threadId) =>
        runPromise(
          projections.findThread(ThreadId.make(threadId)).pipe(
            Effect.map((thread) => (thread === null ? null : openStateOf(thread))),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not read a thread's archive state", {
                threadId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
        ),
      ),
    ),
    () => Effect.sync(() => archiver.setThreadStateReader(undefined)),
  );

  const flush = Effect.gen(function* () {
    // The gateway holds requests while no T3 client is connected; leave them recorded instead.
    if (coordinator.connectedClients === 0) return;
    for (const failure of yield* Effect.promise(() => archiver.flush())) {
      yield* Effect.logWarning("Could not sync a thread's Claude archive state", failure);
    }
  });

  const recordThread = Effect.fn("kiteport.CloudSettleArchive.recordThread")(
    function* (threadId: ThreadId) {
      // Read the live state: the thread may have changed again since the event.
      const thread = yield* projections.getThread(threadId);
      if (openStateOf(thread) === "open") archiver.threadReopened(threadId);
      else archiver.threadClosed(threadId);
      yield* Effect.forkScoped(flush);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record a thread's archive state", { threadId, cause }),
        ),
      ),
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      changesOpenState(event) ? recordThread(event.threadId) : Effect.void,
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Settle archive event stream failed", { cause }),
      ),
    ),
  );
  // Picks up requests left by a restart, a disconnected client or a failed attempt.
  yield* forkParked(flush.pipe(Effect.repeat(Schedule.spaced("1 minute"))));
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* make(getCloudRuntime(config.baseDir));
  }),
);
