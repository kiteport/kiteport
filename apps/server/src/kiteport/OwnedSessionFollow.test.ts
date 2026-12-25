import type { CloudEventEnvelope } from "@kiteport/claude-cloud";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";

import { OwnedSessionFollow, type CloudRunState } from "./OwnedSessionFollow.ts";

const event = (payload: Record<string, unknown>, source = "worker"): CloudEventEnvelope => ({
  eventId: "event",
  eventType: String(payload.type),
  sequenceNum: "1",
  source,
  payload,
  raw: {},
});
const init = event({ type: "system", subtype: "init" });
const result = event({ type: "result", subtype: "success" });
const backgroundTasks = (...tasks: ReadonlyArray<Record<string, unknown>>) =>
  event({ type: "system", subtype: "background_tasks_changed", tasks });

function makeFollow() {
  const run: CloudRunState = { workerStatus: "idle", settled: true };
  const pending = { replies: false };
  const onIdle = vi.fn();
  const follow = new OwnedSessionFollow({
    run,
    settleMs: 10_000,
    hasPendingReplies: () => pending.replies,
    onIdle,
  });
  const see = (seen: CloudEventEnvelope) => {
    follow.observe(seen);
    follow.touch();
  };
  return { run, pending, onIdle, follow, see };
}

describe("OwnedSessionFollow", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("goes idle one settle window after the result, however long the run was quiet", () => {
    const { run, follow, onIdle, see } = makeFollow();
    see(init);
    expect(run).toEqual({ workerStatus: "running", settled: false });
    vi.advanceTimersByTime(3_600_000);
    expect(follow.idle).toBe(false);

    see(result);
    expect(run).toEqual({ workerStatus: "idle", settled: true });
    vi.advanceTimersByTime(9_999);
    expect(follow.idle).toBe(false);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(follow.idle).toBe(true);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("follows a message that was queued behind the finished run", () => {
    const { follow, see } = makeFollow();
    see(init);
    see(event({ type: "user", message: { role: "user", content: "next" } }, "client"));
    see(result);
    vi.advanceTimersByTime(5_000);
    see(init);
    vi.advanceTimersByTime(60_000);
    expect(follow.idle).toBe(false);
  });

  it("counts a prompt as running before the worker starts, but not a tool result", () => {
    const { run, see } = makeFollow();
    see(event({ type: "user", message: { role: "user", content: [] } }, "worker"));
    expect(run.settled).toBe(true);
    see(event({ type: "user", message: { role: "user", content: "hi" } }, "client"));
    expect(run).toEqual({ workerStatus: "running", settled: false });
  });

  it("follows background tasks past the result and ignores ambient ones", () => {
    const { follow, see } = makeFollow();
    see(init);
    see(backgroundTasks({ task_id: "build" }, { task_id: "watcher", ambient: true }));
    see(result);
    vi.advanceTimersByTime(3_600_000);
    expect(follow.idle).toBe(false);

    see(backgroundTasks({ task_id: "watcher", ambient: true }));
    vi.advanceTimersByTime(10_000);
    expect(follow.idle).toBe(true);
  });

  it("waits for control replies and follows again after a refresh trigger", () => {
    const { follow, pending, onIdle } = makeFollow();
    pending.replies = true;
    follow.touch();
    vi.advanceTimersByTime(10_000);
    expect(follow.idle).toBe(false);
    pending.replies = false;
    follow.touch();
    vi.advanceTimersByTime(10_000);
    expect(follow.idle).toBe(true);

    follow.touch();
    expect(follow.idle).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(onIdle).toHaveBeenCalledTimes(2);
  });

  it("stops its timer when the session closes", () => {
    const { follow, onIdle } = makeFollow();
    follow.touch();
    follow.close();
    follow.touch();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(onIdle).not.toHaveBeenCalled();
  });
});
