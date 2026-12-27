import type { CloudEventEnvelope, CloudStore } from "@kiteport/claude-cloud";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/** Re-read session metadata at most this often unless the user asks for a fresh check. */
const CLOUD_USAGE_METADATA_TTL_MS = 60_000;

export const CLOUD_USAGE_UNAVAILABLE_MESSAGE = "Claude has not reported usage limits yet.";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const WINDOWS = {
  five_hour: {
    id: "five_hour",
    kind: "session",
    label: "Session",
    windowDurationMins: SESSION_MINS,
  },
  seven_day: {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: WEEK_MINS,
  },
} as const satisfies Record<
  string,
  Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "windowDurationMins">
>;

type CloudWindowKey = keyof typeof WINDOWS;

interface CachedWindow {
  readonly window: ServerProviderUsageWindow;
  readonly observedAt: string;
  readonly observedAtMs: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function timestampMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : undefined;
}

function isoFromEpochSeconds(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const millis = value * 1_000;
  if (millis >= 8.64e15) return undefined;
  const parsed = DateTime.make(millis);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function isoFromResetsAt(value: unknown): string | undefined {
  if (typeof value === "number") return isoFromEpochSeconds(value);
  return normalizeTimestamp(value);
}

function utilizationToPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return clampPercent(value * 100);
}

function windowFrom(
  key: CloudWindowKey,
  utilization: unknown,
  resetsAt: unknown,
): ServerProviderUsageWindow | undefined {
  const usedPercent = utilizationToPercent(utilization);
  if (usedPercent === undefined) return undefined;
  const definition = WINDOWS[key];
  const resets = isoFromResetsAt(resetsAt);
  return {
    id: definition.id,
    kind: definition.kind,
    label: definition.label,
    windowDurationMins: definition.windowDurationMins,
    usedPercent,
    ...(resets !== undefined ? { resetsAt: resets } : {}),
  };
}

/**
 * Map a Claude `rate_limit_info` object onto T3 usage windows. `unifiedWindows` is the
 * complete account view in observed cloud events; top-level fields cover older/partial events.
 */
export function parseRateLimitInfoWindows(info: unknown): ReadonlyArray<ServerProviderUsageWindow> {
  const record = asRecord(info);
  if (record === undefined) return [];
  const windows = new Map<string, ServerProviderUsageWindow>();

  const unified = asRecord(record.unifiedWindows);
  if (unified !== undefined) {
    for (const key of Object.keys(WINDOWS) as Array<CloudWindowKey>) {
      const entry = asRecord(unified[key]);
      if (entry === undefined) continue;
      const window = windowFrom(key, entry.utilization, entry.resetsAt);
      if (window !== undefined) windows.set(window.id, window);
    }
  }

  const rateLimitType = record.rateLimitType;
  if (
    typeof rateLimitType === "string" &&
    Object.hasOwn(WINDOWS, rateLimitType) &&
    !windows.has(WINDOWS[rateLimitType as CloudWindowKey].id)
  ) {
    const window = windowFrom(rateLimitType as CloudWindowKey, record.utilization, record.resetsAt);
    if (window !== undefined) windows.set(window.id, window);
  }

  return [...windows.values()];
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    a.resetsAt === b.resetsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

function metadataRateLimitInfo(metadataJson: string | undefined): unknown {
  if (metadataJson === undefined || metadataJson.length === 0) return undefined;
  try {
    const metadata = asRecord(JSON.parse(metadataJson));
    return asRecord(asRecord(metadata?.externalMetadata)?.rate_limit_info);
  } catch {
    return undefined;
  }
}

/**
 * In-memory cache for Claude Cloud plan usage windows. It is seeded from the append-only
 * event/session store, updated by live rate-limit events, and only re-reads session metadata
 * when its TTL lapses or the user requests a fresh check.
 */
export class CloudUsageCache {
  private readonly windows = new Map<string, CachedWindow>();
  private metadataCheckedAtMs: number | undefined;
  private readonly metadataTtlMs: number;

  constructor(options: { readonly metadataTtlMs?: number } = {}) {
    this.metadataTtlMs = options.metadataTtlMs ?? CLOUD_USAGE_METADATA_TTL_MS;
  }

  observeRateLimitInfo(info: unknown, checkedAtInput: string): boolean {
    const checkedAt = normalizeTimestamp(checkedAtInput);
    const observedAtMs = timestampMs(checkedAt);
    if (checkedAt === undefined || observedAtMs === undefined) return false;
    const windows = parseRateLimitInfoWindows(info);
    if (windows.length === 0) return false;

    let changed = false;
    for (const [id, entry] of this.windows) {
      const resetsAtMs = timestampMs(entry.window.resetsAt);
      if (resetsAtMs !== undefined && resetsAtMs <= observedAtMs) {
        this.windows.delete(id);
        changed = true;
      }
    }

    for (const window of windows) {
      const previous = this.windows.get(window.id);
      if (previous !== undefined && previous.observedAtMs > observedAtMs) continue;
      if (
        previous === undefined ||
        !usageWindowEquals(previous.window, window) ||
        previous.observedAt !== checkedAt
      ) {
        this.windows.set(window.id, { window, observedAt: checkedAt, observedAtMs });
        changed = true;
      }
    }
    return changed;
  }

  observeRateLimitEvent(event: CloudEventEnvelope, fallbackCheckedAt: string): boolean {
    const payload = asRecord(event.payload);
    if (event.eventType !== "rate_limit_event" && payload?.type !== "rate_limit_event") {
      return false;
    }
    const info = asRecord(payload?.rate_limit_info);
    if (info === undefined) return false;
    return this.observeRateLimitInfo(
      info,
      normalizeTimestamp(event.createdAt) ?? fallbackCheckedAt,
    );
  }

  syncFromStore(store: CloudStore): boolean {
    let changed = false;
    for (const event of store.getRecentEventsByType("rate_limit_event")) {
      if (this.observeRateLimitEvent(event, event.createdAt ?? "")) changed = true;
    }
    for (const session of store.listSessions()) {
      const info = metadataRateLimitInfo(session.metadataJson);
      if (info === undefined) continue;
      const observedAt =
        normalizeTimestamp(session.updatedAt) ?? normalizeTimestamp(session.createdAt);
      if (observedAt !== undefined && this.observeRateLimitInfo(info, observedAt)) {
        changed = true;
      }
    }
    return changed;
  }

  /** Fetch session metadata if the TTL allows it; failures keep the cached windows. */
  async refreshMetadata(input: {
    readonly fresh?: boolean;
    readonly nowMs: number;
    readonly checkedAt: string;
    readonly read: () => Promise<unknown>;
  }): Promise<boolean> {
    if (!this.takeMetadataRefreshSlot({ fresh: input.fresh === true, nowMs: input.nowMs })) {
      return false;
    }
    try {
      return this.observeRateLimitInfo(await input.read(), input.checkedAt);
    } catch {
      return false;
    }
  }

  takeMetadataRefreshSlot(input: { readonly fresh: boolean; readonly nowMs: number }): boolean {
    if (input.fresh) {
      this.metadataCheckedAtMs = input.nowMs;
      return true;
    }
    if (
      this.metadataCheckedAtMs !== undefined &&
      input.nowMs - this.metadataCheckedAtMs < this.metadataTtlMs
    ) {
      return false;
    }
    this.metadataCheckedAtMs = input.nowMs;
    return true;
  }

  snapshot(fallbackCheckedAt: string): ServerProviderUsageLimits {
    if (this.windows.size === 0) {
      return makeUnavailableUsageLimits({
        checkedAt: fallbackCheckedAt,
        reason: "probeFailed",
        message: CLOUD_USAGE_UNAVAILABLE_MESSAGE,
      });
    }
    let checkedAt = "";
    let checkedAtMs = Number.NEGATIVE_INFINITY;
    for (const entry of this.windows.values()) {
      if (entry.observedAtMs > checkedAtMs) {
        checkedAt = entry.observedAt;
        checkedAtMs = entry.observedAtMs;
      }
    }
    return makeUsageLimits({
      checkedAt,
      windows: [...this.windows.values()].map((entry) => entry.window),
    });
  }
}
