import { describe, expect, it } from "@effect/vitest";
import {
  ClaudeCloudError,
  CloudStore,
  type ClaudeCloudClient,
  type CloudSession,
} from "@kiteport/claude-cloud";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ClientConnectionCoordinator } from "./ClientConnectionCoordinator.ts";
import { CloudSessionArchiver } from "./CloudSessionArchiver.ts";
import * as CloudSettleArchive from "./CloudSettleArchive.ts";

function makeCloud(overrides: Partial<Record<"archive" | "unarchive", () => Promise<void>>> = {}) {
  const store = new CloudStore({ path: ":memory:" });
  store.linkSession("native-1", "cse_1", "thread-1");
  store.linkSession("native-2", "cse_2", "thread-2");
  const calls: Array<string> = [];
  const cloud = { workerStatus: "idle", now: 0 };
  const client: Pick<ClaudeCloudClient, "archiveSession" | "unarchiveSession" | "getSession"> = {
    getSession: async (id) =>
      ({ id, status: "active", workerStatus: cloud.workerStatus, raw: {} }) satisfies CloudSession,
    archiveSession: async (id) => {
      calls.push(`archive ${id}`);
      await overrides.archive?.();
      store.setArchived(id, true);
    },
    unarchiveSession: async (id) => {
      calls.push(`unarchive ${id}`);
      await overrides.unarchive?.();
      store.setArchived(id, false);
    },
  };
  const archiver = new CloudSessionArchiver({ client, store, now: () => cloud.now });
  return { store, calls, cloud, archiver };
}

describe("CloudSessionArchiver", () => {
  it("archives only the settled thread's session, once, and unarchives it on reopen", async () => {
    const { archiver, calls } = makeCloud();
    archiver.threadClosed("thread-1");
    await archiver.flush();
    archiver.threadClosed("thread-1");
    await archiver.flush();
    expect(calls).toEqual(["archive cse_1"]);

    archiver.threadReopened("thread-1");
    archiver.threadReopened("thread-2");
    await archiver.flush();
    expect(calls).toEqual(["archive cse_1", "unarchive cse_1"]);
  });

  it("ends active when the thread reopens while its archive is in flight", async () => {
    let finishArchive = () => {};
    const { archiver, calls, store } = makeCloud({
      archive: () => new Promise<void>((resolve) => (finishArchive = resolve)),
    });
    archiver.threadClosed("thread-1");
    const settling = archiver.flush();
    await expect.poll(() => calls).toEqual(["archive cse_1"]);
    const turn = archiver.ensureActive("cse_1");
    finishArchive();
    await Promise.all([settling, turn]);
    expect(calls).toEqual(["archive cse_1", "unarchive cse_1"]);
    expect(store.getSession("cse_1")?.archived).toBe(false);
    expect(store.listArchiveRequests()).toEqual([]);
  });

  it("waits for a session that is still running in Claude", async () => {
    const { archiver, calls, cloud } = makeCloud();
    cloud.workerStatus = "running";
    archiver.threadClosed("thread-1");
    await archiver.flush();
    cloud.workerStatus = "idle";
    await archiver.flush();
    expect(calls).toEqual([]);
    cloud.now += 60_000;
    await archiver.flush();
    expect(calls).toEqual(["archive cse_1"]);
  });

  it("keeps a request through a network failure and drops one Claude refuses", async () => {
    let failure: Error | undefined = new ClaudeCloudError("network", "offline");
    const { archiver, calls, cloud, store } = makeCloud({
      archive: async () => {
        if (failure !== undefined) throw failure;
      },
    });
    archiver.threadClosed("thread-1");
    expect(await archiver.flush()).toMatchObject([{ sessionId: "cse_1", willRetry: true }]);
    expect(await archiver.flush()).toEqual([]);
    cloud.now += 60_000;
    failure = new ClaudeCloudError("not_found", "gone");
    expect(await archiver.flush()).toMatchObject([{ sessionId: "cse_1", willRetry: false }]);
    expect(calls).toHaveLength(2);
    expect(store.listArchiveRequests()).toEqual([]);
  });

  it("archives a session whose thread was deleted while Claude created it", async () => {
    const { archiver, calls, store } = makeCloud();
    archiver.setThreadStateReader(async () => "closed");
    archiver.threadClosed("thread-3");
    await archiver.linkThread("cse_3", "thread-3", () =>
      store.linkSession("native-3", "cse_3", "thread-3"),
    );
    await archiver.flush();
    expect(calls).toEqual(["archive cse_3"]);
  });

  it("undoes an archive that is in flight when its session moves to a new thread", async () => {
    let finishArchive = () => {};
    const { archiver, calls, store } = makeCloud({
      archive: () => new Promise<void>((resolve) => (finishArchive = resolve)),
    });
    archiver.setThreadStateReader(async (id) => (id === "thread-1" ? "closed" : "open"));
    archiver.threadClosed("thread-1");
    const deleting = archiver.flush();
    await expect.poll(() => calls).toEqual(["archive cse_1"]);
    const linking = archiver.linkThread("cse_1", "thread-3", () =>
      store.linkSession("native-1", "cse_1", "thread-3"),
    );
    finishArchive();
    await Promise.all([deleting, linking]);
    await archiver.flush();
    expect(calls).toEqual(["archive cse_1", "unarchive cse_1"]);
    expect(store.getSession("cse_1")?.archived).toBe(false);
  });

  it("unarchives a moved session even when a slow read hid that it was archived", async () => {
    const { archiver, calls, store } = makeCloud();
    archiver.setThreadStateReader(async (id) => (id === "thread-1" ? "closed" : "open"));
    archiver.threadClosed("thread-1");
    await archiver.flush();
    // The import read the session before the archive, and its answer arrived after it.
    store.setArchived("cse_1", false);
    await archiver.linkThread("cse_1", "thread-3", () =>
      store.linkSession("native-1", "cse_1", "thread-3"),
    );
    await archiver.flush();
    expect(calls).toEqual(["archive cse_1", "unarchive cse_1"]);
  });

  it("keeps a session to sync while its thread's state cannot be read", async () => {
    const { archiver, calls, store } = makeCloud();
    let broken = true;
    archiver.setThreadStateReader(async () => {
      if (broken) throw new Error("database is locked");
      return "closed";
    });
    store.setArchiveRequest("cse_1", "unarchive");
    await archiver.linkThread("cse_3", "thread-3", () =>
      store.linkSession("native-3", "cse_3", "thread-3"),
    );
    expect(await archiver.flush()).toMatchObject([
      { sessionId: "cse_1", willRetry: true },
      { sessionId: "cse_3", willRetry: true },
    ]);
    expect(calls).toEqual([]);
    broken = false;
    await archiver.flush();
    expect(calls).toEqual(["archive cse_1", "archive cse_3"]);
  });

  it("does not let a turn that was waiting reopen a thread deleted since", async () => {
    let finishArchive = () => {};
    const { archiver, calls, store } = makeCloud({
      archive: () => new Promise<void>((resolve) => (finishArchive = resolve)),
    });
    let state: "open" | "closed" = "closed";
    archiver.setThreadStateReader(async () => state);
    archiver.threadClosed("thread-1");
    const archiving = archiver.flush();
    await expect.poll(() => calls).toEqual(["archive cse_1"]);
    state = "open";
    archiver.threadReopened("thread-1");
    const turn = archiver.ensureActive("cse_1");
    state = "closed";
    archiver.threadClosed("thread-1");
    finishArchive();
    await Promise.all([archiving, turn]);
    await archiver.flush();
    expect(calls).toEqual(["archive cse_1"]);
    expect(store.getSession("cse_1")?.archived).toBe(true);
  });

  it("reads the thread again only when that thread changes during the read", async () => {
    const { archiver, calls, store } = makeCloud();
    store.setArchiveRequest("cse_1", "archive");
    let reads = 0;
    archiver.setThreadStateReader(async () => {
      reads += 1;
      archiver.threadClosed(reads === 1 ? "thread-1" : "thread-2");
      return reads === 1 ? "open" : "closed";
    });
    await archiver.flush();
    expect(reads).toBe(2);
    expect(calls).toEqual(["archive cse_1"]);
  });

  it("makes no request for a session that is already active", async () => {
    const { archiver, calls } = makeCloud();
    await archiver.ensureActive("cse_1");
    expect(calls).toEqual([]);
  });
});

interface ThreadState {
  readonly settledOverride: "settled" | "active" | null;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
}
const openThread: ThreadState = { settledOverride: null, archivedAt: null, deletedAt: null };

const orchestration = (
  events: Stream.Stream<OrchestrationV2DomainEvent>,
  thread: (threadId: string) => ThreadState,
) =>
  Layer.mergeAll(
    Layer.succeed(OrchestratorV2, {
      streamDomainEvents: events,
    } as unknown as OrchestratorV2["Service"]),
    Layer.succeed(ProjectionStoreV2, {
      getThread: (id: string) => Effect.sync(() => thread(id)),
      findThread: (id: string) => Effect.sync(() => thread(id)),
    } as unknown as ProjectionStoreV2["Service"]),
  );

describe("CloudSettleArchive", () => {
  it.live("sends what a thread needs now for a request recorded before a restart", () =>
    Effect.gen(function* () {
      const { archiver, calls, store } = makeCloud();
      store.setArchiveRequest("cse_1", "archive");
      store.setArchiveRequest("cse_2", "archive");
      const coordinator = new ClientConnectionCoordinator();
      coordinator.clientConnected();
      yield* CloudSettleArchive.make({ archiver, coordinator }).pipe(
        Effect.provide(
          orchestration(Stream.never, (threadId) =>
            threadId === "thread-1" ? { ...openThread, settledOverride: "settled" } : openThread,
          ),
        ),
      );
      yield* Effect.promise(() =>
        expect.poll(() => calls).toEqual(["archive cse_1", "unarchive cse_2"]),
      );
    }).pipe(Effect.scoped),
  );

  it.live("follows settle, pin and reopen events, and waits for a T3 client", () =>
    Effect.gen(function* () {
      const { archiver, calls, store } = makeCloud();
      const coordinator = new ClientConnectionCoordinator();
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      let settledOverride: "settled" | "active" | null = null;
      const emit = (type: string, next: typeof settledOverride) => {
        settledOverride = next;
        Queue.offerUnsafe(events, { type, threadId: "thread-1" } as never);
      };
      const until = (expected: ReadonlyArray<string>) =>
        Effect.promise(() => expect.poll(() => calls).toEqual(expected));

      yield* CloudSettleArchive.make({ archiver, coordinator }).pipe(
        Effect.provide(
          orchestration(Stream.fromQueue(events), () => ({ ...openThread, settledOverride })),
        ),
      );

      emit("thread.settled", "settled");
      yield* Effect.promise(() =>
        expect.poll(() => store.listArchiveRequests()).toEqual(["cse_1"]),
      );
      expect(calls).toEqual([]);

      coordinator.clientConnected();
      emit("thread.settled", "settled");
      yield* until(["archive cse_1"]);
      emit("thread.pinned", "active");
      yield* until(["archive cse_1", "unarchive cse_1"]);
      emit("thread.settled", "settled");
      yield* until(["archive cse_1", "unarchive cse_1", "archive cse_1"]);
      emit("thread.unsettled", null);
      yield* until(["archive cse_1", "unarchive cse_1", "archive cse_1", "unarchive cse_1"]);
    }).pipe(Effect.scoped),
  );

  it.live(
    "closes a settled, archived or deleted thread and reopens it once it is none of them",
    () =>
      Effect.gen(function* () {
        const decisions: Array<string> = [];
        const archiver = {
          threadClosed: () => void decisions.push("closed"),
          threadReopened: () => void decisions.push("reopened"),
          setThreadStateReader: () => undefined,
          flush: async () => [],
        } as unknown as CloudSessionArchiver;
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        let thread = openThread;
        yield* CloudSettleArchive.make({
          archiver,
          coordinator: new ClientConnectionCoordinator(),
        }).pipe(Effect.provide(orchestration(Stream.fromQueue(events), () => thread)));

        const steps: ReadonlyArray<readonly [string, Partial<ThreadState>, string]> = [
          ["thread.archived", { archivedAt: "now" }, "closed"],
          ["thread.unarchived", { archivedAt: null }, "reopened"],
          ["thread.settled", { settledOverride: "settled" }, "closed"],
          ["thread.archived", { archivedAt: "now" }, "closed"],
          ["thread.unarchived", { archivedAt: null }, "closed"],
          ["thread.unsettled", { settledOverride: "active" }, "reopened"],
          ["thread.deleted", { deletedAt: "now" }, "closed"],
        ];
        const expected: Array<string> = [];
        for (const [type, change, decision] of steps) {
          thread = Object.assign({}, thread, change);
          expected.push(decision);
          Queue.offerUnsafe(events, { type, threadId: "thread-1" } as never);
          yield* Effect.promise(() => expect.poll(() => decisions).toEqual(expected));
        }
      }).pipe(Effect.scoped),
  );
});
