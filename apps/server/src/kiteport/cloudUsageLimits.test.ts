import { CloudStore } from "@kiteport/claude-cloud";
import { describe, expect, it } from "vite-plus/test";

import {
  CLOUD_USAGE_UNAVAILABLE_MESSAGE,
  CloudUsageCache,
  parseRateLimitInfoWindows,
} from "./cloudUsageLimits.ts";

const checkedAt = "2026-12-23T00:00:00.000Z";

const liveInfo = {
  isUsingOverage: false,
  overageDisabledReason: "org_level_disabled",
  overageStatus: "rejected",
  rateLimitType: "seven_day",
  resetsAt: 1_797_955_200,
  status: "allowed_warning",
  surpassedThreshold: 0.75,
  unifiedWindows: {
    five_hour: { resetsAt: 1_797_916_800, status: "allowed", utilization: 0 },
    seven_day: {
      resetsAt: 1_797_955_200,
      status: "allowed_warning",
      surpassedThreshold: 0.75,
      utilization: 0.99,
    },
  },
  usageScopes: {
    others: { opaque_scope: { at_limit: false, resets_at: 1_797_955_200, utilization: 0 } },
  },
  utilization: 0.99,
};

const liveEvent = {
  eventId: "event-1",
  eventType: "rate_limit_event",
  sequenceNum: "14",
  source: "worker",
  createdAt: "2026-12-22T02:03:50.782763Z",
  payload: { type: "rate_limit_event", rate_limit_info: liveInfo },
  raw: {},
};

describe("parseRateLimitInfoWindows", () => {
  it("maps unifiedWindows utilization and reset epochs into Claude session/weekly windows", () => {
    expect(parseRateLimitInfoWindows(liveInfo)).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 0,
        windowDurationMins: 300,
        resetsAt: "2026-12-22T05:20:00.000Z",
      },
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 99,
        windowDurationMins: 10_080,
        resetsAt: "2026-12-22T16:00:00.000Z",
      },
    ]);
  });

  it("falls back to top-level rateLimitType fields when unifiedWindows is absent", () => {
    expect(
      parseRateLimitInfoWindows({
        status: "allowed_warning",
        rateLimitType: "seven_day",
        utilization: 0.85,
        resetsAt: 1_784_000_000,
      }),
    ).toEqual([
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 85,
        windowDurationMins: 10_080,
        resetsAt: "2026-07-14T03:33:20.000Z",
      },
    ]);
  });

  it("returns no windows when the payload carries no utilization percentage", () => {
    expect(
      parseRateLimitInfoWindows({ status: "allowed_warning", rateLimitType: "seven_day" }),
    ).toEqual([]);
    const cache = new CloudUsageCache();
    expect(cache.snapshot(checkedAt)).toEqual({
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed", message: CLOUD_USAGE_UNAVAILABLE_MESSAGE },
    });
  });
});

describe("CloudUsageCache", () => {
  it("caches live events, ignores older observations, and drops reset windows", () => {
    const cache = new CloudUsageCache();
    expect(cache.observeRateLimitEvent(liveEvent, checkedAt)).toBe(true);
    expect(cache.snapshot(checkedAt)).toMatchObject({
      checkedAt: "2026-12-22T02:03:50.782Z",
    });
    expect(cache.snapshot(checkedAt).windows.map((window) => window.id)).toEqual([
      "five_hour",
      "seven_day",
    ]);

    const staleEvent = {
      ...liveEvent,
      eventId: "event-older",
      createdAt: "2026-12-22T01:00:00.000Z",
      payload: {
        type: "rate_limit_event",
        rate_limit_info: {
          rateLimitType: "five_hour",
          utilization: 0.5,
          resetsAt: 1_797_916_800,
        },
      },
    };
    expect(cache.observeRateLimitEvent(staleEvent, checkedAt)).toBe(false);
    expect(cache.snapshot(checkedAt).windows[0]?.usedPercent).toBe(0);

    const afterReset = {
      ...liveEvent,
      eventId: "event-after-reset",
      createdAt: "2026-12-22T17:00:00.000Z",
      payload: {
        type: "rate_limit_event",
        rate_limit_info: {
          rateLimitType: "five_hour",
          utilization: 0.5,
          resetsAt: 1_797_978_000,
        },
      },
    };
    expect(cache.observeRateLimitEvent(afterReset, checkedAt)).toBe(true);
    expect(cache.snapshot(checkedAt)).toMatchObject({
      checkedAt: "2026-12-22T17:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          usedPercent: 50,
          resetsAt: "2026-12-22T22:20:00.000Z",
        },
      ],
    });
  });

  it("seeds from stored events and session metadata", () => {
    const store = new CloudStore({ path: ":memory:" });
    store.ingestEvents("cse_usage", [liveEvent]);
    store.upsertSession(
      {
        id: "cse_usage",
        updatedAt: "2026-12-22T03:00:00Z",
        externalMetadata: {
          rate_limit_info: {
            rateLimitType: "five_hour",
            utilization: 0.25,
            resetsAt: 1_797_978_000,
          },
        },
        raw: {},
      },
      {},
    );
    const cache = new CloudUsageCache();
    expect(cache.syncFromStore(store)).toBe(true);
    const limits = cache.snapshot(checkedAt);
    expect(limits.checkedAt).toBe("2026-12-22T03:00:00.000Z");
    expect(limits.windows.map((window) => [window.id, window.usedPercent])).toEqual([
      ["five_hour", 25],
      ["seven_day", 99],
    ]);
    store.close();
  });

  it("rate-limits metadata reads with a TTL unless fresh is requested", async () => {
    const cache = new CloudUsageCache({ metadataTtlMs: 60_000 });
    let reads = 0;
    let utilization = 0.25;
    const read = async () => {
      reads += 1;
      return {
        unifiedWindows: {
          five_hour: { resetsAt: 1_797_978_000, utilization },
        },
      };
    };

    await cache.refreshMetadata({ nowMs: 1_000, checkedAt, read });
    expect(reads).toBe(1);
    expect(cache.snapshot(checkedAt).windows[0]?.usedPercent).toBe(25);

    utilization = 0.5;
    await cache.refreshMetadata({ nowMs: 60_999, checkedAt, read });
    expect(reads).toBe(1);
    expect(cache.snapshot(checkedAt).windows[0]?.usedPercent).toBe(25);

    await cache.refreshMetadata({ nowMs: 61_000, checkedAt, read });
    expect(reads).toBe(2);
    expect(cache.snapshot(checkedAt).windows[0]?.usedPercent).toBe(50);

    await cache.refreshMetadata({ fresh: true, nowMs: 61_500, checkedAt, read });
    expect(reads).toBe(3);
  });

  it("consumes the TTL slot on a failed metadata read so failures do not hammer", async () => {
    const cache = new CloudUsageCache({ metadataTtlMs: 60_000 });
    let reads = 0;
    const failing = async () => {
      reads += 1;
      throw new Error("network down");
    };
    await cache.refreshMetadata({ nowMs: 5_000, checkedAt, read: failing });
    expect(reads).toBe(1);
    await cache.refreshMetadata({ nowMs: 6_000, checkedAt, read: failing });
    expect(reads).toBe(1);
    await cache.refreshMetadata({ nowMs: 65_000, checkedAt, read: failing });
    expect(reads).toBe(2);
  });
});
