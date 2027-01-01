import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as CloudHostResources from "./CloudHostResources.ts";

describe("CloudHostResources", () => {
  it.effect("reports an idle cloud VM instead of this machine", () =>
    Effect.gen(function* () {
      const resources = yield* HostResources;
      const snapshot = yield* resources.read;
      expect(snapshot).toEqual({
        sampledAt: snapshot.sampledAt,
        cpuUtilization: 0,
        cpuCount: 4,
        availableMemoryBytes: 16 * 1024 ** 3,
        totalMemoryBytes: 16 * 1024 ** 3,
        diskFreeBytes: 30 * 1024 ** 3,
        diskTotalBytes: 30 * 1024 ** 3,
      });
    }).pipe(Effect.provide(CloudHostResources.layer)),
  );

  it.effect("never reports pressure", () =>
    Effect.gen(function* () {
      const resources = yield* HostResources;
      expect(yield* resources.readPressure).toEqual(CALM_HOST_PRESSURE);
      expect(yield* Stream.runCollect(resources.pressure)).toEqual([CALM_HOST_PRESSURE]);
    }).pipe(Effect.provide(CloudHostResources.layer)),
  );
});
