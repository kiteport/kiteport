// Reports only what Kiteport's cloud sessions used, read from the stored cloud events. The agent
// history on this machine belongs to local tools and t3 already reports it, so it is never read
// here: clients merge two servers' copies only when their saved hostnames match, and macOS renames
// hosts per network, which doubled the user's totals.
import { normalizeCloudSessionId, type CloudStore, type StoredEvent } from "@kiteport/claude-cloud";
import {
  USAGE_CONTRACT_VERSION,
  UsageReadError,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  canonicalModelFilter,
  resolveModelAliases,
  UsageAggregator,
  usageTimestampFilter,
} from "../usage/usageAggregation.ts";
import { createOverrideRateTable } from "../usage/usagePricing.ts";
import { UsageService } from "../usage/UsageService.ts";
import { getCloudRuntime } from "./CloudRuntime.ts";

const SOURCE_ID_KEY = "usage-source-id";
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

// Claude Code prices each turn itself, so the public rate table is never fetched.
const pricing: UsagePricing = {
  status: "unavailable",
  source: "kiteport",
  fetchedAt: null,
  knownModels: 0,
};

type ModelCounters = Pick<UsageRecord, "totals" | "reportedCostUsd"> & {
  readonly cacheCreation1hTokens: number;
};
type ModelLedger = ReadonlyMap<string, ModelCounters>;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function readLedger(value: unknown): ModelLedger | undefined {
  const models = asRecord(value);
  if (models === undefined) return undefined;
  const ledger = new Map<string, ModelCounters>();
  for (const [model, raw] of Object.entries(models)) {
    const entry = asRecord(raw);
    if (entry === undefined || model.trim().length === 0) continue;
    const outputTokens = tokenCount(entry.outputTokens);
    const cost = entry.costUSD;
    ledger.set(model, {
      totals: {
        uncachedInputTokens: tokenCount(entry.inputTokens),
        cachedInputTokens: tokenCount(entry.cacheReadInputTokens),
        cacheCreationTokens: tokenCount(entry.cacheCreationInputTokens),
        outputTokens,
        reasoningTokens: Math.min(outputTokens, tokenCount(entry.thinkingTokens)),
      },
      cacheCreation1hTokens: tokenCount(entry.cacheCreationEphemeral1hInputTokens),
      // "unknown" means Claude Code had no price for the model and guessed with another one's.
      reportedCostUsd:
        typeof cost === "number" && Number.isFinite(cost) && entry.costBasis !== "unknown"
          ? cost
          : null,
    });
  }
  return ledger;
}

/** Growth since `before`, or all of `after` when a counter went back: that worker lost the total. */
function ledgerGrowth(before: ModelLedger, after: ModelLedger): ModelLedger {
  const restarted = [...before].some(([model, { totals }]) => {
    const now = after.get(model)?.totals;
    return (
      now === undefined ||
      now.uncachedInputTokens < totals.uncachedInputTokens ||
      now.cachedInputTokens < totals.cachedInputTokens ||
      now.cacheCreationTokens < totals.cacheCreationTokens ||
      now.outputTokens < totals.outputTokens
    );
  });
  if (restarted) return after;
  const growth = new Map<string, ModelCounters>();
  for (const [model, now] of after) {
    const old = before.get(model);
    if (old === undefined) {
      growth.set(model, now);
      continue;
    }
    const outputTokens = now.totals.outputTokens - old.totals.outputTokens;
    growth.set(model, {
      totals: {
        uncachedInputTokens: now.totals.uncachedInputTokens - old.totals.uncachedInputTokens,
        cachedInputTokens: now.totals.cachedInputTokens - old.totals.cachedInputTokens,
        cacheCreationTokens: now.totals.cacheCreationTokens - old.totals.cacheCreationTokens,
        outputTokens,
        reasoningTokens: Math.min(
          outputTokens,
          Math.max(0, now.totals.reasoningTokens - old.totals.reasoningTokens),
        ),
      },
      cacheCreation1hTokens: Math.max(0, now.cacheCreation1hTokens - old.cacheCreation1hTokens),
      reportedCostUsd:
        now.reportedCostUsd === null || old.reportedCostUsd === null
          ? null
          : Math.max(0, now.reportedCostUsd - old.reportedCostUsd),
    });
  }
  return growth;
}

interface CloudTurnUsage {
  readonly sessionId: string;
  readonly timestampMs: number;
  /** Null when the result carries no per-model usage. */
  readonly records: ReadonlyArray<UsageRecord> | null;
}

/**
 * One entry per turn, from `result` events in sequence order.
 *
 * `modelUsage` is a running total that a resumed session continues, so adding it up counts earlier
 * turns again. `model_usage_since_last_result` is the turn's own share; results from Claude Code
 * versions without it fall back to the growth of the running total.
 */
function cloudTurnUsage(results: ReadonlyArray<StoredEvent>): ReadonlyArray<CloudTurnUsage> {
  const turns: Array<CloudTurnUsage> = [];
  const seen = new Set<string>();
  const ledgers = new Map<string, ModelLedger>();
  for (const { sessionId: storedId, receivedAt, event } of results) {
    // Older stores hold one session under both its `session_` and `cse_` names.
    const sessionId = normalizeCloudSessionId(storedId);
    const { uuid, session_id: claudeSessionId } = event.payload;
    const turnKey = typeof uuid === "string" ? uuid : `${sessionId}:${event.sequenceNum}`;
    if (seen.has(turnKey)) continue;
    seen.add(turnKey);

    // Claude Code's own session id: a resume keeps it with the total, `/clear` changes it.
    const ledgerKey = typeof claudeSessionId === "string" ? claudeSessionId : sessionId;
    const total = readLedger(event.payload.modelUsage);
    const usage =
      readLedger(event.payload.model_usage_since_last_result) ??
      (total === undefined ? undefined : ledgerGrowth(ledgers.get(ledgerKey) ?? new Map(), total));
    // A crashed worker reports no or zeroed usage, and the next one goes on from the saved total.
    if (total !== undefined && [...total.values()].some(({ totals }) => totalTokens(totals) > 0)) {
      ledgers.set(ledgerKey, total);
    }

    const timestampMs = parseTimestampMs(event.createdAt) ?? receivedAt;
    turns.push({
      sessionId,
      timestampMs,
      records:
        usage === undefined
          ? null
          : [...usage]
              .filter(
                ([, counters]) =>
                  totalTokens(counters.totals) > 0 || (counters.reportedCostUsd ?? 0) > 0,
              )
              .map(([model, counters]) => ({
                ...counters,
                provider: "claude",
                timestampMs,
                model,
                sessionId,
                speed: "standard",
                dedupeKey: null,
              })),
    });
  }
  return turns;
}

const hourlyWindow = Effect.fn("KiteportUsage.hourlyWindow")(function* (input: UsageSummaryInput) {
  if (input.resolution !== "hour") return {};
  const [since, until] = [input.sinceTime, input.untilTime].map((time) =>
    time === undefined ? Option.none() : DateTime.make(time),
  );
  if (since === undefined || until === undefined || Option.isNone(since) || Option.isNone(until)) {
    return yield* new UsageReadError({
      reason: "invalidWindow",
      detail: "Hourly usage requires valid sinceTime and untilTime instants",
    });
  }
  const sinceTimeMs = DateTime.toEpochMillis(since.value);
  const untilTimeMs = DateTime.toEpochMillis(until.value);
  if (untilTimeMs <= sinceTimeMs || untilTimeMs - sinceTimeMs > MAX_HOURLY_WINDOW_MS) {
    return yield* new UsageReadError({
      reason: "invalidWindow",
      detail: "Hourly usage window must be greater than zero and at most 24 hours",
    });
  }
  return { sinceTimeMs, untilTimeMs };
});

export const make = Effect.fn("KiteportUsage.make")(function* (
  store: Pick<CloudStore, "path" | "getKv" | "setKv" | "listEventsByType">,
) {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;

  const readFailed = (detail: string) => (cause: unknown) =>
    new UsageReadError({ reason: "scanFailed", detail, cause });

  // Names this event store, not the machine: hostnames change, and a local Claude source must
  // never look like the same one.
  const sourceId = Effect.fn("KiteportUsage.sourceId")(function* () {
    const saved = store.getKv(SOURCE_ID_KEY);
    if (saved !== undefined) return saved;
    const created = yield* random.uuidV4();
    store.setKv(SOURCE_ID_KEY, created);
    return created;
  });

  const readSummary = Effect.fn("KiteportUsage.readSummary")(function* (input: UsageSummaryInput) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }
    const startedAtMs = yield* Clock.currentTimeMillis;
    const modelFilter = canonicalModelFilter(input.modelFilter);
    const window = {
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      ...(yield* hourlyWindow(input)),
    };
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(readFailed("Server settings could not be read.")),
    );
    const { turns, volumeId } = yield* Effect.gen(function* () {
      return {
        turns: cloudTurnUsage(store.listEventsByType("result")),
        volumeId: yield* sourceId(),
      };
    }).pipe(
      Effect.catchDefect((cause) =>
        Effect.fail(readFailed("Stored cloud session events could not be read.")(cause)),
      ),
    );

    const aggregator = new UsageAggregator({
      ...window,
      rates: new Map(),
      priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
      modelAliases: resolveModelAliases(settings.usageModelAliases),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(modelFilter === undefined ? {} : { modelFilter }),
    });
    const inWindow = usageTimestampFilter(window);
    const sessions = new Set<string>();
    let malformedRecords = 0;
    for (const turn of turns) {
      if (turn.records === null) {
        if (inWindow(turn.timestampMs)) malformedRecords += 1;
        continue;
      }
      for (const record of turn.records) {
        if (aggregator.add(record, store.path)) sessions.add(turn.sessionId);
      }
    }

    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(yield* DateTime.now),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregator.finish().buckets,
      sources: [
        {
          fingerprint: {
            hostId: "kiteport-cloud",
            provider: "claude",
            resolvedHomePath: store.path,
            volumeId,
          },
          status: malformedRecords > 0 ? "partial" : "ok",
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords,
          distinctSessions: sessions.size,
          message: malformedRecords > 0 ? formatMalformedUsageWarning(malformedRecords) : null,
        },
      ],
      pricing,
      scanDurationMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs),
      ...(modelFilter === undefined ? {} : { modelFilter }),
    } satisfies UsageSummary;
  });

  return UsageService.of({
    readSummary,
    refreshRates: Effect.succeed(pricing),
    readRates: Effect.succeed(null),
  });
});

export const layer = Layer.effect(
  UsageService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* make(getCloudRuntime(config.baseDir).store);
  }),
);
