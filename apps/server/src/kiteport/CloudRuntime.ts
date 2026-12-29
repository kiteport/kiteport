// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- plain runtime module joins the event store path and summarizes request timestamps
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";

import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import {
  ClaudeCloudClient,
  CloudStore,
  defaultKiteportHome,
  parsePollProfile,
  unsupportedTransportWarning,
  type CloudEventEnvelope,
  type PollProfileId,
  type RequestLogEntry,
  type TransportSetting,
} from "@kiteport/claude-cloud";
import {
  getClientConnectionCoordinator,
  type ClientConnectionCoordinator,
  type ClientGateTransition,
} from "./ClientConnectionCoordinator.ts";
import { CloudSessionArchiver } from "./CloudSessionArchiver.ts";
import { CloudSessionTitles } from "./CloudSessionTitles.ts";
import { CloudUsageCache } from "./cloudUsageLimits.ts";

interface KiteportRuntimeConfig {
  readonly homeDir: string;
  readonly storePath: string;
  readonly transport: TransportSetting | string;
  readonly pollProfile: PollProfileId;
  readonly environmentId: string | undefined;
  readonly defaultModel: string;
  /** `owned` makes no request for an open session whose run has ended; see `OwnedSessionFollow`. */
  readonly sessionScope: "shared" | "owned";
}

export interface CloudRuntime {
  readonly config: KiteportRuntimeConfig;
  readonly store: CloudStore;
  readonly client: ClaudeCloudClient;
  readonly coordinator: ClientConnectionCoordinator;
  /** Archives and unarchives cloud sessions as their T3 threads settle and un-settle. */
  readonly archiver: CloudSessionArchiver;
  /** Asks a thread's cloud session for the thread title. */
  readonly titles: CloudSessionTitles;
  /** Resolve the cloud environment used for new sessions (env var, stored pick, or first active). */
  resolveEnvironmentId(): Promise<string>;
  /** Pause the gateway while no T3 client is connected (server mode only; CLI stays unpaused). */
  enableClientPauseGate(): ClientGateTransition | undefined;
  /** Cached usage limits for provider snapshots; reads local state without making requests. */
  readUsageLimits(checkedAt: string): ServerProviderUsageLimits;
  observeRateLimitEvent(event: CloudEventEnvelope): void;
  /** Politely refresh cached usage limits, returning whether the reported windows changed. */
  refreshUsageLimits(options?: { readonly fresh?: boolean }): Promise<boolean>;
  onUsageLimitsChanged(listener: () => void): () => void;
  close(): void;
}

export interface RequestLogSummary {
  readonly entries: number;
  readonly lastMinute: number;
  readonly byLabel: Readonly<Record<string, number>>;
  readonly lastMinuteByLabel: Readonly<Record<string, number>>;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly recent: ReadonlyArray<RequestLogEntry>;
}

/** Read Kiteport's own runtime settings. Inherited T3CODE_* variables never change these. */
export function readKiteportRuntimeConfig(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): KiteportRuntimeConfig {
  const homeDir = baseDir.length > 0 ? baseDir : defaultKiteportHome(env);
  const environmentId = env.KITEPORT_ENVIRONMENT_ID?.trim();
  const model = env.KITEPORT_MODEL?.trim();
  return {
    homeDir,
    storePath: NodePath.join(homeDir, "cloud", "state.sqlite"),
    transport: env.KITEPORT_TRANSPORT?.trim() || "auto",
    pollProfile: parsePollProfile(env.KITEPORT_POLL_PROFILE),
    environmentId: environmentId && environmentId.length > 0 ? environmentId : undefined,
    defaultModel: model && model.length > 0 ? model : "claude-sonnet-5-5",
    sessionScope: env.KITEPORT_SESSION_SCOPE?.trim() === "owned" ? "owned" : "shared",
  };
}

function requestLogPath(homeDir: string): string {
  return NodePath.join(homeDir, "cloud", "requests.log");
}

function appendRequestLog(homeDir: string, entry: RequestLogEntry): void {
  const file = requestLogPath(homeDir);
  try {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    // Keep the file bounded: trim to the last 1000 lines when it grows past ~200 KB.
    const stat = NodeFS.statSync(file);
    if (stat.size > 200_000) {
      const lines = NodeFS.readFileSync(file, "utf8").trimEnd().split("\n");
      NodeFS.writeFileSync(file, `${lines.slice(-1000).join("\n")}\n`, { mode: 0o600 });
    }
  } catch {
    // Logging must never break a request.
  }
}

/** Summarize the on-disk request log for `kiteport status --api-stats` and `doctor`. */
export function summarizeRequestLog(homeDir: string, nowMs = Date.now()): RequestLogSummary {
  let lines: Array<string> = [];
  try {
    lines = NodeFS.readFileSync(requestLogPath(homeDir), "utf8")
      .trimEnd()
      .split("\n")
      .filter((line) => line.length > 0);
  } catch {
    lines = [];
  }
  const entries: RequestLogEntry[] = [];
  for (const line of lines.slice(-5000)) {
    try {
      const parsed = JSON.parse(line) as RequestLogEntry;
      if (typeof parsed.at === "number" && typeof parsed.path === "string") entries.push(parsed);
    } catch {
      // ignore malformed lines
    }
  }
  const cutoff = nowMs - 60_000;
  const byLabel: Record<string, number> = {};
  const lastMinuteByLabel: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  let lastMinute = 0;
  for (const entry of entries) {
    byLabel[entry.label] = (byLabel[entry.label] ?? 0) + 1;
    const statusKey = String(entry.status);
    byStatus[statusKey] = (byStatus[statusKey] ?? 0) + 1;
    if (entry.at >= cutoff) {
      lastMinute += 1;
      lastMinuteByLabel[entry.label] = (lastMinuteByLabel[entry.label] ?? 0) + 1;
    }
  }
  return {
    entries: entries.length,
    lastMinute,
    byLabel,
    lastMinuteByLabel,
    byStatus,
    recent: entries.slice(-20),
  };
}

function latestUsageSessionId(store: CloudStore): string | undefined {
  const sessions = store.listSessions();
  const withUsageInfo = sessions.find((session) =>
    session.metadataJson?.includes('"rate_limit_info"'),
  );
  const active = sessions.find((session) => !session.archived);
  return (withUsageInfo ?? active ?? sessions[0])?.sessionId;
}

/** The cloud environment picked before, in `kiteport up` or as the first active one. */
export const savedEnvironmentId = (store: CloudStore): string | undefined =>
  store.getKv("default-environment-id")?.trim() || undefined;

function createCloudRuntime(baseDir: string, env: NodeJS.ProcessEnv = process.env): CloudRuntime {
  const config = readKiteportRuntimeConfig(baseDir, env);
  // stderr reaches both the terminal and the service log, and keeps `--json` output on stdout clean.
  const transportWarning = unsupportedTransportWarning(config.transport);
  if (transportWarning !== undefined) process.stderr.write(`${transportWarning}\n`);
  const store = new CloudStore({ path: config.storePath });
  const client = new ClaudeCloudClient({
    homeDir: config.homeDir,
    transport: config.transport,
    pollProfile: config.pollProfile,
    store,
    onRequest: (entry) => appendRequestLog(config.homeDir, entry),
  });
  const coordinator = getClientConnectionCoordinator(config.homeDir);
  const usage = new CloudUsageCache();
  const usageListeners = new Set<() => void>();
  const nowIso = () => new Date().toISOString();
  const notifyUsageChanged = () => {
    for (const listener of usageListeners) {
      try {
        listener();
      } catch {
        // A snapshot listener must not break event ingestion.
      }
    }
  };

  const resolveEnvironmentId = async (): Promise<string> => {
    if (config.environmentId !== undefined) return config.environmentId;
    const saved = savedEnvironmentId(store);
    if (saved !== undefined) return saved;
    const environments = await client.listEnvironments();
    // `kiteport up` may have saved one while the list loaded.
    const savedSince = savedEnvironmentId(store);
    if (savedSince !== undefined) return savedSince;
    const active = environments.find((environment) => !environment.archived);
    if (active === undefined) {
      throw new Error(
        "No Claude Code cloud environment found. Create one at https://claude.ai/code or run `kiteport up`.",
      );
    }
    store.setKv("default-environment-id", active.id);
    return active.id;
  };

  return {
    config,
    store,
    client,
    coordinator,
    archiver: new CloudSessionArchiver({ client, store }),
    titles: new CloudSessionTitles({ client, store, coordinator }),
    resolveEnvironmentId,
    enableClientPauseGate: () => coordinator.attachGate(client),
    readUsageLimits: (checkedAt) => {
      usage.syncFromStore(store);
      return usage.snapshot(checkedAt);
    },
    observeRateLimitEvent: (event) => {
      if (usage.observeRateLimitEvent(event, nowIso())) notifyUsageChanged();
    },
    refreshUsageLimits: async (options = {}) => {
      const nowMs = Date.now();
      const checkedAt = new Date(nowMs).toISOString();
      let changed = usage.syncFromStore(store);
      if (!client.accountStatus().authenticated) return changed;
      const sessionId = latestUsageSessionId(store);
      if (sessionId === undefined) return changed;
      const metadataChanged = await usage.refreshMetadata({
        fresh: options.fresh === true,
        nowMs,
        checkedAt,
        read: async () => {
          const session = await client.getSession(sessionId, { fresh: true });
          return session.externalMetadata?.rate_limit_info;
        },
      });
      changed = metadataChanged || changed;
      return changed;
    },
    onUsageLimitsChanged: (listener) => {
      usageListeners.add(listener);
      return () => {
        usageListeners.delete(listener);
      };
    },
    close: () => {
      coordinator.detachGate(client);
      store.close();
    },
  };
}

const runtimes = new Map<string, CloudRuntime>();

/** One runtime (gateway + store) per home directory in this process. */
export function getCloudRuntime(baseDir: string): CloudRuntime {
  const key = NodePath.resolve(baseDir);
  let runtime = runtimes.get(key);
  if (runtime === undefined) {
    runtime = createCloudRuntime(baseDir);
    runtimes.set(key, runtime);
  }
  return runtime;
}
