import {
  CALM_HOST_PRESSURE,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { HostResources } from "../resourceTelemetry/HostResources.ts";

const GIB = 1024 ** 3;

/**
 * CPU and memory: https://code.claude.com/docs/en/cloud-environments#resource-limits (approximate).
 * Disk: that page says 30 GB, but a VM checked on 2027-01-01 had about 60 GB free.
 */
const CLOUD_VM = { cpuCount: 4, memoryBytes: 16 * GIB, diskBytes: 60 * GIB };

/**
 * Threads run in cloud VMs, so the load of the machine Kiteport runs on says nothing about them.
 * This reports what the next thread gets: a fresh, idle VM. Claude does not report the load of a
 * running one. CPU must be a number, because clients never balance work to a machine without one.
 */
export const layer = Layer.succeed(
  HostResources,
  HostResources.of({
    read: Effect.map(DateTime.now, (now): HostResourcesSnapshot => ({
      sampledAt: DateTime.toEpochMillis(now),
      cpuUtilization: 0,
      cpuCount: CLOUD_VM.cpuCount,
      availableMemoryBytes: CLOUD_VM.memoryBytes,
      totalMemoryBytes: CLOUD_VM.memoryBytes,
      diskFreeBytes: CLOUD_VM.diskBytes,
      diskTotalBytes: CLOUD_VM.diskBytes,
    })),
    pressure: Stream.succeed(CALM_HOST_PRESSURE),
    readPressure: Effect.succeed(CALM_HOST_PRESSURE),
  }),
);
