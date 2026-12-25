// Kiteport threads run in cloud VMs; the agent history on this machine belongs to local tools and
// t3 already reports it. Clients merge two servers' copies only when their saved hostnames match,
// and macOS renames hosts per network, so reporting it here doubled the user's totals.
import { USAGE_CONTRACT_VERSION, type UsagePricing } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { UsageService } from "../usage/UsageService.ts";

// Nothing is priced here, so the rate table is never fetched.
const pricing: UsagePricing = {
  status: "unavailable",
  source: "kiteport",
  fetchedAt: null,
  knownModels: 0,
};

export const layer = Layer.succeed(UsageService, {
  readSummary: Effect.fn("KiteportUsage.readSummary")(function* (input) {
    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(yield* DateTime.now),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: [],
      sources: [],
      pricing,
      scanDurationMs: 0,
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    };
  }),
  refreshRates: Effect.succeed(pricing),
});
