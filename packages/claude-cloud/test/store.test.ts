// oxlint-disable t3code/no-wall-clock-in-tests, effecttsgo/global-date, effecttsgo/global-random, effecttsgo/node-builtin-import -- small async unit test for node:sqlite store
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CloudStore } from "../src/store.ts";
import type { CloudEventEnvelope } from "../src/types.ts";

function event(
  seq: number,
  payload: Record<string, unknown> = { type: "assistant" },
): CloudEventEnvelope {
  return {
    eventId: `event-${seq}`,
    eventType: String(payload.type ?? "unknown"),
    sequenceNum: String(seq),
    source: "worker",
    payload,
    raw: {},
  };
}

describe("CloudStore", () => {
  it("waits while another process writes", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-store-"));
    const path = NodePath.join(dir, "state.sqlite");
    const store = new CloudStore({ path });
    const writer = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
         db.exec("BEGIN IMMEDIATE");
         console.log("locked");
         setTimeout(() => db.exec("COMMIT"), 300);`,
        path,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise((resolve) => writer.stdout.once("data", resolve));
      store.setKv("default-environment-id", "env_1");
      expect(store.getKv("default-environment-id")).toBe("env_1");
    } finally {
      writer.kill();
      store.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps an append-only event log with gap-free cursor advancement", () => {
    const store = new CloudStore({ path: ":memory:", now: () => 123 });
    store.linkSession("native-1", "cse_abc", "thread-1");

    // Events 1,2 arrive; cursor advances to 2.
    const first = store.ingestEvents("cse_abc", [event(1), event(2)]);
    expect(first.cursor).toBe(2);
    expect(first.gap).toBe(false);
    expect(first.added.map((e) => e.sequenceNum)).toEqual(["1", "2"]);

    // Sequence 4 arrives without 3: stored, but the cursor stops at 2 and gap is reported.
    const second = store.ingestEvents("cse_abc", [event(4)]);
    expect(second.cursor).toBe(2);
    expect(second.gap).toBe(true);
    expect(second.added.map((e) => e.sequenceNum)).toEqual(["4"]);

    // Re-ingesting a page is idempotent: nothing added, no duplicate rows.
    const duplicate = store.ingestEvents("cse_abc", [event(2), event(4)]);
    expect(duplicate.added).toEqual([]);
    expect(store.eventCount("cse_abc")).toBe(3);

    // The gap fills: cursor advances through the already-stored 4 as well.
    const filled = store.ingestEvents("cse_abc", [event(3)]);
    expect(filled.cursor).toBe(4);
    expect(store.getSession("cse_abc")?.lastSeq).toBe(4);
    expect(store.getEvents("cse_abc").map((e) => e.sequenceNum)).toEqual(["1", "2", "3", "4"]);
    store.close();
  });

  it("lists one event type across sessions in sequence order", () => {
    const store = new CloudStore({ path: ":memory:", now: () => 123 });
    store.ingestEvents("cse_a", [event(3, { type: "result" }), event(1), event(2)]);
    store.ingestEvents("cse_b", [event(1, { type: "result" })]);
    expect(
      store
        .listEventsByType("result")
        .map(({ sessionId, receivedAt, event: { sequenceNum } }) => [
          sessionId,
          sequenceNum,
          receivedAt,
        ]),
    ).toEqual([
      ["cse_b", "1", 123],
      ["cse_a", "3", 123],
    ]);
    store.close();
  });

  it("stores session links and metadata", () => {
    const store = new CloudStore({ path: ":memory:" });
    store.linkSession("native-1", "cse_abc", "thread-1");
    store.setKv("device-id", "dev");
    expect(store.getSessionByNativeId("native-1")?.sessionId).toBe("cse_abc");
    expect(store.getSessionByThreadId("thread-1")?.sessionId).toBe("cse_abc");
    expect(store.getKv("device-id")).toBe("dev");
    expect(store.getCursor("cse_abc")).toBe(0);
    store.close();
  });

  it("upserts session metadata without losing links", () => {
    const store = new CloudStore({ path: ":memory:" });
    store.linkSession("native-1", "cse_abc", "thread-1");
    store.upsertSession(
      {
        id: "cse_abc",
        title: "Hello",
        status: "active",
        workerStatus: "idle",
        config: { model: "claude-sonnet-5-5" },
        raw: {},
      },
      {},
    );
    const stored = store.getSession("cse_abc");
    expect(stored?.title).toBe("Hello");
    expect(stored?.model).toBe("claude-sonnet-5-5");
    expect(stored?.nativeSessionId).toBe("native-1");
    expect(stored?.threadId).toBe("thread-1");
    store.close();
  });

  it("marks a session archived from the API's status field", () => {
    const store = new CloudStore({ path: ":memory:" });
    store.upsertSession({ id: "cse_abc", status: "archived", raw: {} });
    expect(store.getSession("cse_abc")?.archived).toBe(true);
    store.upsertSession({ id: "cse_abc", status: "active", raw: {} });
    expect(store.getSession("cse_abc")?.archived).toBe(false);
    store.close();
  });

  it("returns recent events of one type across sessions", () => {
    const store = new CloudStore({ path: ":memory:", now: () => 1 });
    store.ingestEvents("cse_a", [
      event(1, { type: "rate_limit_event", rate_limit_info: { status: "allowed" } }),
      event(2),
    ]);
    store.ingestEvents("cse_b", [
      event(1, { type: "rate_limit_event", rate_limit_info: { status: "allowed" } }),
    ]);
    expect(store.getRecentEventsByType("rate_limit_event").map((item) => item.eventType)).toEqual([
      "rate_limit_event",
      "rate_limit_event",
    ]);
    expect(store.getRecentEventsByType("rate_limit_event", 1)).toHaveLength(1);
    store.close();
  });

  it("counts a reply T3 did not ask for as unshown until it is marked", () => {
    const store = new CloudStore({ path: ":memory:", now: () => 1 });
    const init = (seq: number, ...uuids: ReadonlyArray<string>) =>
      event(seq, { type: "system", subtype: "init", user_message_uuids: uuids });
    store.markPromptSent("cse_a", "from-t3");
    // An imported prompt is in the thread already, but its reply can still be to come.
    store.markPromptShown("cse_a", "imported");
    store.ingestEvents("cse_a", [
      init(1, "from-t3"),
      init(2, "outside"),
      init(3, "outside-too", "from-t3"),
      init(4),
      event(5),
      init(6, "imported"),
    ]);
    const starts = () => store.listUnshownReplies().map(({ startSeq }) => startSeq);
    expect(starts()).toEqual([2, 4, 6]);

    store.setReplyMessage({ sessionId: "cse_a", startSeq: 4 }, "message-1");
    expect(store.listUnshownReplies().map(({ messageId }) => messageId)).toEqual([
      undefined,
      "message-1",
      undefined,
    ]);

    store.markReplyShown({ sessionId: "cse_a", startSeq: 2 });
    // Reconciling a gap reads the whole log again.
    store.ingestEvents("cse_a", [init(2, "outside"), init(4)]);
    expect(starts()).toEqual([4, 6]);
    store.close();
  });

  it("persists events and session links to disk across opens", async () => {
    const fs = await import("node:fs");
    const dir = `${process.env.TMPDIR ?? "/tmp"}/kiteport-store-test-${Date.now()}-${Math.random()}`;
    const path = `${dir}/state.sqlite`;
    const first = new CloudStore({ path });
    first.linkSession("native-persist", "session_persist", "thread-persist");
    first.ingestEvents("session_persist", [event(1), event(2)]);
    first.close();
    const second = new CloudStore({ path });
    expect(second.getCursor("session_persist")).toBe(2);
    expect(second.getEvents("session_persist").length).toBe(2);
    expect(second.getSessionByNativeId("native-persist")).toMatchObject({
      sessionId: "session_persist",
      nativeSessionId: "native-persist",
      threadId: "thread-persist",
      lastSeq: 2,
    });
    expect(second.getSessionByThreadId("thread-persist")?.sessionId).toBe("session_persist");
    second.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
