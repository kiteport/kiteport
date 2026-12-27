import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { getCloudRuntime, type CloudRuntime } from "./CloudRuntime.ts";

/** Pinning a settled thread reopens it without a `thread.unsettled` event. */
const changesSettlement = (event: OrchestrationV2DomainEvent): boolean =>
  event.type === "thread.settled" ||
  event.type === "thread.unsettled" ||
  event.type === "thread.pinned";

/** Settle in T3 archives the thread's Claude cloud session; reopening the thread unarchives it. */
export const make = Effect.fn("kiteport.CloudSettleArchive.make")(function* (
  runtime: Pick<CloudRuntime, "archiver" | "coordinator">,
) {
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const { archiver, coordinator } = runtime;

  const flush = Effect.gen(function* () {
    // The gateway holds requests while no T3 client is connected; leave them recorded instead.
    if (coordinator.connectedClients === 0) return;
    for (const failure of yield* Effect.promise(() => archiver.flush())) {
      yield* Effect.logWarning("Could not sync a settled thread's Claude archive state", failure);
    }
  });

  const recordThread = Effect.fn("kiteport.CloudSettleArchive.recordThread")(
    function* (threadId: ThreadId) {
      // Read the live state: the thread may have changed again since the event.
      const thread = yield* projections.getThread(threadId);
      if (thread.settledOverride === "settled") archiver.threadSettled(threadId);
      else archiver.threadUnsettled(threadId);
      yield* Effect.forkScoped(flush);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record a thread's settle state", { threadId, cause }),
        ),
      ),
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      changesSettlement(event) ? recordThread(event.threadId) : Effect.void,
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
