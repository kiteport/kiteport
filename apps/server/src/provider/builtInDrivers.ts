import type { AcpRegistryDriverEnv } from "@t3tools/provider-acp-registry/server/driver";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CopilotDriver, type CopilotDriverEnv } from "@t3tools/provider-copilot/server";
import { CursorDriver, type CursorDriverEnv } from "@t3tools/provider-cursor/server";
import type { FxDriverEnv } from "@t3tools/provider-fx/server";
import type { KiroDriverEnv } from "@t3tools/provider-kiro/server";
import { MuseDriver, type MuseDriverEnv } from "@t3tools/provider-muse/server/driver";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@t3tools/provider-opencode/server/driver";
import { PiDriver, type PiDriverEnv } from "@t3tools/provider-pi/server/driver";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@t3tools/provider-core/server/driver";
import { ClaudeCloudDriver, type ClaudeCloudDriverEnv } from "../kiteport/ClaudeCloudDriver.ts";
import * as Context from "effect/Context";

// The env union keeps the same infrastructure services the upstream drivers needed, so the
// registry hydration types stay unchanged. Only ClaudeCloudDriver is registered: Kiteport ships
// the Claude Code provider only, backed by Claude Code Cloud sessions.
export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeCloudDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CopilotDriverEnv
  | CursorDriverEnv
  | FxDriverEnv
  | KiroDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  ClaudeCloudDriver,
];

/** The drivers the server registers. Tests provide their own to cover drivers Kiteport leaves out. */
export const RegisteredDrivers = Context.Reference<typeof BUILT_IN_DRIVERS>(
  "kiteport/provider/builtInDrivers/RegisteredDrivers",
  { defaultValue: () => BUILT_IN_DRIVERS },
);

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof CopilotDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  PiDriver,
  CopilotDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
  CursorDriver,
];
