import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { CloudStore, type CloudEventEnvelope } from "@kiteport/claude-cloud";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettingsService from "../serverSettings.ts";
import * as KiteportUsage from "./KiteportUsage.ts";

const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";

/** `modelUsage` for this many equal requests: 100 in, 1000 cache read, 10 written, 20 out, $0.01. */
const requests = (count: number, extra: Record<string, unknown> = {}) => ({
  inputTokens: 100 * count,
  cacheReadInputTokens: 1000 * count,
  cacheCreationInputTokens: 10 * count,
  cacheCreationEphemeral1hInputTokens: 10 * count,
  outputTokens: 20 * count,
  thinkingTokens: 5 * count,
  costUSD: 0.01 * count,
  costBasis: "list",
  ...extra,
});

const result = (
  seq: number,
  fields: {
    readonly total?: Record<string, unknown>;
    readonly turn?: Record<string, unknown>;
    readonly uuid?: string;
    readonly at?: string;
    /** Claude Code's own session id: kept by a resume, changed by `/clear`. */
    readonly claudeSession?: string;
  },
): CloudEventEnvelope => ({
  eventId: fields.uuid ?? `result-${seq}`,
  eventType: "result",
  sequenceNum: String(seq),
  source: "worker",
  createdAt: fields.at ?? "2026-12-22T10:00:00.123456Z",
  payload: {
    type: "result",
    uuid: fields.uuid ?? `result-${seq}`,
    session_id: fields.claudeSession ?? "claude-1",
    ...(fields.total === undefined ? {} : { modelUsage: fields.total }),
    ...(fields.turn === undefined ? {} : { model_usage_since_last_result: fields.turn }),
  },
  raw: {},
});

const december: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-12-01"),
  untilDay: UsageDay.make("2026-12-31"),
  timeZone: "UTC",
};

const encodeSummary = Schema.encodeEffect(UsageSummary);
const decodeSummary = Schema.decodeEffect(UsageSummary);

const read = (
  store: CloudStore,
  input: Partial<UsageSummaryInput> = {},
  settings: Partial<Pick<ServerSettings, "usageModelAliases" | "usagePriceOverrides">> = {},
) =>
  Effect.gen(function* () {
    const usage = yield* KiteportUsage.make(store);
    const summary = yield* usage.readSummary({ ...december, ...input });
    // What a client decodes, so an invalid bucket or source fails here.
    return yield* decodeSummary(yield* encodeSummary(summary));
  }).pipe(
    Effect.provide(
      Layer.merge(ServerSettingsService.layerTest(settings), NodeCrypto.layerSecureRandom),
    ),
  );

const merge = (...summaries: ReadonlyArray<UsageSummary>) =>
  mergeUsage(
    summaries.map((summary, index) => ({
      environmentId: `environment-${index}` as EnvironmentId,
      label: `Environment ${index}`,
      summary,
    })),
    USAGE_CONTRACT_VERSION,
  );

describe("KiteportUsage", () => {
  it.effect("counts each turn once when a resumed session continues its running total", () =>
    Effect.gen(function* () {
      const store = new CloudStore({ path: ":memory:" });
      store.ingestEvents("session_a", [
        result(1, { total: { [SONNET]: requests(1) }, turn: { [SONNET]: requests(1) } }),
        result(2, {
          total: { [SONNET]: requests(3), [HAIKU]: requests(1) },
          turn: { [SONNET]: requests(2), [HAIKU]: requests(1) },
        }),
        // A new worker resumed the session: its first total already holds the earlier turns.
        result(3, {
          total: { [SONNET]: requests(4), [HAIKU]: requests(1) },
          turn: { [SONNET]: requests(1) },
        }),
      ]);

      const summary = yield* read(store);
      expect(summary.buckets).toMatchObject([
        { day: "2026-12-22", provider: "claude", model: HAIKU, records: 1, sessions: 1 },
        {
          day: "2026-12-22",
          provider: "claude",
          model: SONNET,
          totals: {
            uncachedInputTokens: 400,
            cachedInputTokens: 4000,
            cacheCreationTokens: 40,
            outputTokens: 80,
            reasoningTokens: 20,
          },
          costSource: "providerReported",
          records: 3,
          unpricedRecords: 0,
          sessions: 1,
        },
      ]);
      expect(summary.buckets[1]!.costUsd).toBeCloseTo(0.04);
      expect(summary.sources).toMatchObject([{ status: "ok", distinctSessions: 1, message: null }]);
    }),
  );

  it.effect("splits the running total when results carry no per-turn usage", () =>
    Effect.gen(function* () {
      const store = new CloudStore({ path: ":memory:" });
      store.ingestEvents("session_a", [
        result(1, { total: { [SONNET]: requests(2) }, at: "2026-12-20T10:00:00Z" }),
        result(2, { total: { [SONNET]: requests(5) }, at: "2026-12-21T10:00:00Z" }),
        // A crashed worker reports nothing or zeros; the next one goes on from the saved total.
        result(3, { total: {}, at: "2026-12-21T11:00:00Z" }),
        result(4, { total: { [SONNET]: requests(0) }, at: "2026-12-21T12:00:00Z" }),
        result(5, { total: { [SONNET]: requests(6) }, at: "2026-12-22T10:00:00Z" }),
        // `/clear` starts the total over, here with a turn larger than everything before it.
        result(6, {
          total: { [SONNET]: requests(9) },
          at: "2026-12-23T10:00:00Z",
          claudeSession: "claude-2",
        }),
        // A worker that lost the saved total starts over too.
        result(7, {
          total: { [SONNET]: requests(4) },
          at: "2026-12-24T10:00:00Z",
          claudeSession: "claude-2",
        }),
      ]);

      const summary = yield* read(store);
      expect(
        summary.buckets.map(({ day, totals }) => [day, totals.uncachedInputTokens / 100]),
      ).toEqual([
        ["2026-12-20", 2],
        ["2026-12-21", 3],
        ["2026-12-22", 1],
        ["2026-12-23", 9],
        ["2026-12-24", 4],
      ]);
      expect(summary.buckets.reduce((sum, { costUsd }) => sum + costUsd, 0)).toBeCloseTo(0.19);
    }),
  );

  it.effect("counts a session once after another import or under its other id", () =>
    Effect.gen(function* () {
      const store = new CloudStore({ path: ":memory:" });
      const history = [
        result(1, { total: { [SONNET]: requests(1) }, turn: { [SONNET]: requests(1) } }),
        result(2, { total: { [SONNET]: requests(2) }, turn: { [SONNET]: requests(1) } }),
      ];
      store.ingestEvents("session_a", history);
      const once = yield* read(store);

      store.ingestEvents("session_a", history);
      store.ingestEvents("cse_a", history);
      const again = yield* read(store);

      expect(once.buckets).toMatchObject([{ records: 2, sessions: 1 }]);
      expect(again.buckets).toEqual(once.buckets);
      expect(again.sources).toEqual(once.sources);
    }),
  );

  it.effect("leaves the totals t3 reports for this machine unchanged", () =>
    Effect.gen(function* () {
      const store = new CloudStore({ path: ":memory:" });
      store.ingestEvents("session_a", [
        result(1, { total: { [SONNET]: requests(1) }, turn: { [SONNET]: requests(1) } }),
      ]);
      const cloud = yield* read(store);
      const local: UsageSummary = {
        ...cloud,
        // An older scan than Kiteport's: the newer of two copies of one source wins a merge.
        readAt: "2020-01-01T00:00:00.000Z",
        buckets: [
          {
            ...cloud.buckets[0]!,
            sourcePath: "/Users/me/.claude",
            costUsd: 5,
            records: 7,
            sessions: 2,
          },
        ],
        sources: [
          {
            ...cloud.sources[0]!,
            fingerprint: {
              hostId: "my-mac.lan",
              provider: "claude",
              resolvedHomePath: "/Users/me/.claude",
              volumeId: "1:2",
            },
            distinctSessions: 2,
          },
        ],
      };

      const alone = merge(local);
      const both = merge(local, cloud);
      const cloudAlone = merge(cloud);
      expect(both.duplicateSources).toEqual([]);
      expect(both.costUsd - cloudAlone.costUsd).toBeCloseTo(alone.costUsd);
      expect(both.totalTokens - cloudAlone.totalTokens).toBe(alone.totalTokens);
      expect(both.sessions - cloudAlone.sessions).toBe(alone.sessions);

      const unused = yield* read(new CloudStore({ path: ":memory:" }));
      expect(unused.buckets).toEqual([]);
      expect(merge(local, unused)).toMatchObject({
        costUsd: alone.costUsd,
        totalTokens: alone.totalTokens,
        sessions: alone.sessions,
        duplicateSources: [],
      });

      // One server saved under two addresses is the same source, so it still counts once.
      const secondRead = yield* read(store);
      expect(merge(cloud, secondRead).costUsd).toBeCloseTo(cloudAlone.costUsd);
      expect(unused.sources[0]!.fingerprint.volumeId).not.toBe(
        cloud.sources[0]!.fingerprint.volumeId,
      );
    }),
  );

  it.effect("places turns in the requested days and hours by when they ended", () =>
    Effect.gen(function* () {
      const store = new CloudStore({ path: ":memory:" });
      const turn = { [SONNET]: requests(1) };
      store.ingestEvents("session_a", [
        result(1, { turn, at: "2026-12-21T23:30:00Z" }),
        result(2, { turn, at: "2026-12-22T01:10:00Z" }),
        result(3, { turn, at: "2026-12-22T01:50:00Z" }),
      ]);

      const warsaw = yield* read(store, {
        sinceDay: UsageDay.make("2026-12-22"),
        untilDay: UsageDay.make("2026-12-22"),
        timeZone: "Europe/Warsaw",
      });
      expect(warsaw.buckets).toMatchObject([{ day: "2026-12-22", records: 3 }]);

      const hourly = {
        resolution: "hour",
        sinceTime: "2026-12-22T00:00:00.000Z",
        untilTime: "2026-12-22T02:00:00.000Z",
      } as const;
      expect((yield* read(store, hourly)).buckets).toMatchObject([
        { hourStart: "2026-12-22T01:00:00.000Z", records: 2 },
      ]);

      const { untilTime: _untilTime, ...unbounded } = hourly;
      expect(yield* read(store, unbounded).pipe(Effect.flip)).toMatchObject({
        reason: "invalidWindow",
      });
    }),
  );

  it.effect("applies this server's model names, prices and filter", () =>
    Effect.gen(function* () {
      const store = new CloudStore({ path: ":memory:" });
      store.ingestEvents("session_a", [
        result(1, {
          turn: {
            [SONNET]: requests(1),
            // Claude Code guessed this cost from another model's price.
            "claude-next": requests(1, { costBasis: "unknown" }),
          },
        }),
      ]);

      expect((yield* read(store)).buckets).toMatchObject([
        { model: "claude-next", costUsd: 0, costSource: "unpriced", unpricedRecords: 1 },
        { model: SONNET, costSource: "providerReported" },
      ]);

      const priced = yield* read(
        store,
        { modelFilter: { include: [{ model: "claude-next" }] } },
        {
          usageModelAliases: { "claude-next": "my-model" },
          usagePriceOverrides: {
            "my-model": {
              inputCostPerMillionTokens: 1000,
              outputCostPerMillionTokens: 0,
              cacheReadCostPerMillionTokens: 0,
              cacheWriteCostPerMillionTokens: 0,
            },
          },
        },
      );
      expect(priced.buckets).toMatchObject([{ model: "my-model", costSource: "modelPriced" }]);
      expect(priced.buckets[0]!.costUsd).toBeCloseTo(0.1);
      expect(priced.modelFilter).toEqual({ include: [{ model: "claude-next" }] });
    }),
  );

  it.effect("says so when a result carries no usage it can read", () =>
    Effect.gen(function* () {
      const store = new CloudStore({ path: ":memory:" });
      store.ingestEvents("session_a", [
        result(1, { turn: { [SONNET]: requests(1) } }),
        result(2, {}),
        result(3, { at: "2026-11-01T10:00:00Z" }),
      ]);
      const summary = yield* read(store);
      expect(summary.buckets).toMatchObject([{ records: 1 }]);
      expect(summary.sources).toMatchObject([{ status: "partial", malformedRecords: 1 }]);

      store.close();
      expect(yield* read(store).pipe(Effect.flip)).toMatchObject({ reason: "scanFailed" });
    }),
  );
});
