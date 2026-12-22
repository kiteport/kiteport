import type { AcpRegistryDriverEnv } from "@t3tools/provider-acp-registry/server/driver";
import type { AntigravityDriver, AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import type { ClaudeDriver, ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import type { CodexDriver, CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import type { CopilotDriver, CopilotDriverEnv } from "@t3tools/provider-copilot/server";
import type { CursorDriver, CursorDriverEnv } from "@t3tools/provider-cursor/server";
import type { FxDriverEnv } from "@t3tools/provider-fx/server";
import type { KiroDriverEnv } from "@t3tools/provider-kiro/server";
import type { MuseDriver, MuseDriverEnv } from "@t3tools/provider-muse/server/driver";
import type { OpenCodeDriver, OpenCodeDriverEnv } from "@t3tools/provider-opencode/server/driver";
import type { PiDriver, PiDriverEnv } from "@t3tools/provider-pi/server/driver";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@t3tools/provider-core/server/driver";
import { ClaudeCloudDriver, type ClaudeCloudDriverEnv } from "../kiteport/ClaudeCloudDriver.ts";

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
> = [ClaudeCloudDriver];
