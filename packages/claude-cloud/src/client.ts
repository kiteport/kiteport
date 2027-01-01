// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/node-builtin-import -- plain async client: polling timers, ISO timestamps and file paths are intentional
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ClaudeCloudError } from "./errors.ts";
import {
  ClaudeCloudGateway,
  type GatewayAuth,
  type RequestLogEntry,
  type RequestStats,
} from "./gateway.ts";
import {
  readClaudeCliAccount,
  readCliOAuthCredentials,
  readOAuthSession,
  refreshBrowserOAuthRecord,
  writeBrowserOAuthRecord,
  isCredentialExpired,
  type BrowserOAuthRecord,
  type OAuthSessionOptions,
} from "./oauth.ts";
import { parseSse, type SseFrame } from "./sse.ts";
import { CloudStore, type IngestResult, type StoredSession } from "./store.ts";
import {
  BETA,
  resolveTransportProfile,
  type TransportProfile,
  type TransportSetting,
} from "./transport.ts";
import {
  normalizeCloudMessageContent,
  normalizeEnvironment,
  normalizeEvent,
  normalizeSession,
  planLabel,
  type CloudEnvironment,
  type CloudEventAck,
  type CloudEventEnvelope,
  type CloudMessageContent,
  type CloudSession,
  type CloudUserPayload,
  type CreateCloudSessionInput,
} from "./types.ts";

export type PollProfileId = "polite" | "balanced" | "fast";

export interface PollProfile {
  readonly id: PollProfileId;
  readonly runningMs: number;
  readonly requiresActionMs: number;
  readonly idleOpenMs: number;
  readonly idleSettledMs: number;
  readonly listMs: number;
  readonly watchEnabled: boolean;
  readonly presenceMs: number;
}

/** Poll budgets: see docs/api-etiquette.md. Default is `polite`. */
export const POLL_PROFILES: Record<PollProfileId, PollProfile> = {
  polite: {
    id: "polite",
    runningMs: 2_000,
    requiresActionMs: 2_500,
    idleOpenMs: 10_000,
    idleSettledMs: 60_000,
    listMs: 60_000,
    watchEnabled: true,
    presenceMs: 20_000,
  },
  balanced: {
    id: "balanced",
    runningMs: 1_500,
    requiresActionMs: 2_000,
    idleOpenMs: 6_000,
    idleSettledMs: 30_000,
    listMs: 45_000,
    watchEnabled: true,
    presenceMs: 20_000,
  },
  fast: {
    id: "fast",
    runningMs: 1_000,
    requiresActionMs: 1_500,
    idleOpenMs: 4_000,
    idleSettledMs: 15_000,
    listMs: 30_000,
    watchEnabled: true,
    presenceMs: 15_000,
  },
};

export function parsePollProfile(raw: string | undefined): PollProfileId {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "balanced" || value === "fast" ? value : "polite";
}

export interface ClaudeCloudClientOptions {
  readonly transport?: TransportSetting | string;
  readonly homeDir?: string;
  readonly deviceId?: string;
  readonly store?: CloudStore;
  readonly storePath?: string;
  readonly pollProfile?: PollProfileId | string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly baseUrl?: string;
  readonly tokenProvider?: () => Promise<GatewayAuth | undefined> | GatewayAuth | undefined;
  /** Overrides for reading Claude credentials (tests, custom homes). */
  readonly oauthOptions?: Omit<OAuthSessionOptions, "homeDir">;
  readonly maxConcurrent?: number;
  readonly minSpacingMs?: number;
  readonly maxRetries?: number;
  readonly onRequest?: (entry: RequestLogEntry) => void;
}

/** `session_<id>` and `cse_<id>` name the same cloud session; store and link one form. */
export function normalizeCloudSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  const match = /^(?:session|cse)_(.+)$/i.exec(trimmed);
  return match?.[1] === undefined ? trimmed : `session_${match[1]}`;
}

export type CloudSessionImportErrorCode = "missing" | "archived" | "not_cloud";

// oxlint-disable-next-line effecttsgo/extends-native-error -- plain protocol client errors are native Error subclasses
export class CloudSessionImportError extends Error {
  readonly code: CloudSessionImportErrorCode;
  readonly sessionId: string;

  constructor(
    code: CloudSessionImportErrorCode,
    sessionId: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "CloudSessionImportError";
    this.code = code;
    this.sessionId = sessionId;
  }
}

export type CloudTranscriptEntry =
  | {
      readonly type: "user";
      readonly text: string;
      readonly createdAt: string | undefined;
    }
  | {
      readonly type: "assistant";
      readonly text: string;
      readonly createdAt: string | undefined;
    }
  | {
      readonly type: "reasoning";
      readonly text: string;
      readonly createdAt: string | undefined;
    }
  | {
      readonly type: "tool";
      readonly toolUseId: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly output: string | undefined;
      readonly isError: boolean;
      readonly createdAt: string | undefined;
      readonly completedAt: string | undefined;
    };

export interface CloudSessionTranscript {
  readonly entries: ReadonlyArray<CloudTranscriptEntry>;
  readonly nativeSessionId: string | undefined;
}

function contentBlocks(content: unknown): ReadonlyArray<Record<string, unknown>> {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.filter(
    (block): block is Record<string, unknown> =>
      block !== null && typeof block === "object" && !Array.isArray(block),
  );
}

function joinTextBlocks(blocks: ReadonlyArray<Record<string, unknown>>): string {
  return blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n")
    .trim();
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: Array<string> = [];
    for (const block of content) {
      if (block === null || typeof block !== "object") continue;
      const record = block as Record<string, unknown>;
      if (typeof record.text === "string") parts.push(record.text);
      else if (record.type === "image") parts.push("[image]");
      else if (record.content !== undefined) parts.push(toolResultText(record.content));
    }
    return parts.join("\n");
  }
  if (content === undefined || content === null) return "";
  try {
    return JSON.stringify(content) ?? String(content);
  } catch {
    return String(content);
  }
}

const isSubagentPayload = (payload: Record<string, unknown>): boolean =>
  typeof payload.parent_tool_use_id === "string" && payload.parent_tool_use_id.length > 0;

/** A prompt someone sent to a cloud session, as its event log stores it. */
export interface CloudPrompt {
  readonly uuid: string;
  readonly text: string;
}

/** The prompt a `source: "client"` user event carries; undefined for every other event. */
export function promptFromEvent(event: CloudEventEnvelope): CloudPrompt | undefined {
  const { payload } = event;
  if (event.source !== "client" || payload.type !== "user" || typeof payload.uuid !== "string") {
    return undefined;
  }
  if (isSubagentPayload(payload) || payload.isReplay === true) return undefined;
  const message = payload.message as Record<string, unknown> | null | undefined;
  const blocks = contentBlocks(message?.content);
  if (blocks.length === 0 || blocks.some((block) => block.type === "tool_result")) return undefined;
  const text = joinTextBlocks(blocks);
  return {
    uuid: payload.uuid,
    text: text.length > 0 ? text : blocks.map((block) => `[${String(block.type)}]`).join(" "),
  };
}

/**
 * Map a Claude Code cloud event log to the conversation shown in an imported T3 thread:
 * user/assistant text, thinking, and tool calls paired with their results. Tool-result user
 * events are folded into their tool entries instead of appearing as user messages.
 */
export function transcriptFromEvents(
  events: ReadonlyArray<CloudEventEnvelope>,
): CloudSessionTranscript {
  const entries: Array<CloudTranscriptEntry> = [];
  const toolIndexById = new Map<string, number>();
  const pendingResults = new Map<
    string,
    { readonly output: string; readonly isError: boolean; readonly completedAt: string | undefined }
  >();
  let nativeSessionId: string | undefined;
  let assistantTextSinceUser = false;
  let syntheticToolId = 0;

  const applyResult = (
    toolUseId: string,
    output: string,
    isError: boolean,
    completedAt: string | undefined,
  ) => {
    const index = toolIndexById.get(toolUseId);
    if (index === undefined) {
      pendingResults.set(toolUseId, { output, isError, completedAt });
      return;
    }
    const existing = entries[index];
    if (existing?.type !== "tool") return;
    entries[index] = { ...existing, output, isError, completedAt };
  };

  for (const event of events) {
    const payload = event.payload;
    const type = typeof payload.type === "string" ? payload.type : event.eventType;
    const createdAt = event.createdAt;
    if (typeof payload.session_id === "string" && payload.session_id.trim().length > 0) {
      nativeSessionId ??= payload.session_id.trim();
    }
    const message =
      payload.message !== null && typeof payload.message === "object"
        ? (payload.message as Record<string, unknown>)
        : undefined;

    if (type === "user") {
      const blocks = contentBlocks(message?.content ?? payload.content);
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
        if (toolUseId === undefined) continue;
        applyResult(toolUseId, toolResultText(block.content), block.is_error === true, createdAt);
      }
      if (isSubagentPayload(payload) || payload.isReplay === true) continue;
      const text = joinTextBlocks(blocks.filter((block) => block.type !== "tool_result"));
      if (text.length === 0) continue;
      entries.push({ type: "user", text, createdAt });
      assistantTextSinceUser = false;
      continue;
    }

    if (type === "assistant") {
      if (isSubagentPayload(payload)) continue;
      const blocks = contentBlocks(message?.content ?? payload.content);
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string") {
          const text = block.text.trim();
          if (text.length === 0) continue;
          entries.push({ type: "assistant", text, createdAt });
          assistantTextSinceUser = true;
        } else if (block.type === "thinking") {
          const raw =
            typeof block.thinking === "string"
              ? block.thinking
              : typeof block.text === "string"
                ? block.text
                : "";
          const text = raw.trim();
          if (text.length === 0) continue;
          entries.push({ type: "reasoning", text, createdAt });
        } else if (block.type === "tool_use") {
          const toolUseId =
            typeof block.id === "string" && block.id.length > 0
              ? block.id
              : `tool_${++syntheticToolId}`;
          const toolName =
            typeof block.name === "string" && block.name.trim().length > 0
              ? block.name.trim()
              : "tool";
          const pending = pendingResults.get(toolUseId);
          if (pending !== undefined) pendingResults.delete(toolUseId);
          entries.push({
            type: "tool",
            toolUseId,
            toolName,
            input: block.input,
            output: pending?.output,
            isError: pending?.isError ?? false,
            createdAt,
            completedAt: pending?.completedAt,
          });
          toolIndexById.set(toolUseId, entries.length - 1);
        }
      }
      continue;
    }

    if (type === "result" && payload.subtype === "success") {
      const result = typeof payload.result === "string" ? payload.result.trim() : "";
      if (!assistantTextSinceUser && result.length > 0) {
        entries.push({ type: "assistant", text: result, createdAt });
        assistantTextSinceUser = true;
      }
    }
  }

  return { entries, nativeSessionId };
}

export interface CloudSessionImport {
  readonly sessionId: string;
  readonly session: CloudSession;
  readonly events: ReadonlyArray<CloudEventEnvelope>;
  readonly transcript: ReadonlyArray<CloudTranscriptEntry>;
  readonly nativeSessionId: string | undefined;
}

export interface CloudAccountStatus {
  readonly authenticated: boolean;
  readonly expired: boolean;
  readonly transport: string;
  readonly transportDescription: string;
  readonly source: "keychain" | "file" | "env" | "browser" | "none";
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly organizationUuid: string | undefined;
  readonly organizationName: string | undefined;
  readonly expiresAt: string | undefined;
}

/** Read (or create, 0600) the persistent random device ID for mobile-profile headers. */
export function readOrCreateDeviceId(homeDir: string): string {
  const file = NodePath.join(homeDir, "device-id");
  try {
    const existing = NodeFS.readFileSync(file, "utf8").trim();
    if (/^[0-9a-f-]{36}$/i.test(existing)) return existing;
  } catch {
    // create below
  }
  const id = NodeCrypto.randomUUID();
  try {
    NodeFS.mkdirSync(homeDir, { recursive: true });
    NodeFS.writeFileSync(file, `${id}\n`, { mode: 0o600 });
    NodeFS.chmodSync(file, 0o600);
  } catch {
    // A read-only home still works with a per-process ID.
  }
  return id;
}

export function defaultKiteportHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.KITEPORT_HOME?.trim();
  if (raw !== undefined && raw.length > 0) {
    if (raw === "~") return NodeOS.homedir();
    if (raw.startsWith("~/") || raw.startsWith("~\\")) {
      return NodePath.join(NodeOS.homedir(), raw.slice(2));
    }
    return NodePath.resolve(raw);
  }
  return NodePath.join(NodeOS.homedir(), ".kiteport");
}

const aborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Sleep that resolves early when the stream is aborted. */
function abortableStreamSleep(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0 || aborted(signal)) return Promise.resolve();
  if (signal === undefined) return sleep(ms);
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => done();
    signal.addEventListener("abort", onAbort, { once: true });
    sleep(ms).then(done, done);
  });
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Parse a per-session event-stream frame. Only `client_event` frames carry persisted events; the
 * payload is the event envelope, or an envelope wrapped under `event`/`client_event`/`data`.
 */
export function parseStreamEventFrame(frame: SseFrame): CloudEventEnvelope | undefined {
  if (frame.event !== "client_event") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data) as unknown;
  } catch {
    return undefined;
  }
  if (!record(parsed)) return undefined;
  const candidates = [parsed];
  for (const key of ["event", "client_event", "data"]) {
    const nested = parsed[key];
    if (record(nested)) candidates.push(nested);
  }
  for (const candidate of candidates) {
    const event = normalizeEvent(candidate);
    if (event !== undefined) return event;
  }
  return undefined;
}

export interface SessionEventStreamOptions {
  readonly fromSequenceNum: number;
  readonly signal?: AbortSignal;
  readonly controlOnly?: boolean;
  /**
   * Extra connection attempts after the stream closes or fails with a retryable error. Default
   * `Infinity`; pass `0` to consume one connection attempt and let the caller decide.
   */
  readonly maxReconnects?: number;
  /** Base reconnect delay in ms (doubles per attempt, capped at 30 s). Default 1000. */
  readonly reconnectDelayMs?: number;
  /** Called each time a connection is accepted, before its first frame. */
  readonly onOpen?: () => void;
}

const sessionCachePrefix = (sessionId: string) => `session ${sessionId}#`;

export class ClaudeCloudClient {
  readonly gateway: ClaudeCloudGateway;
  readonly profile: TransportProfile;
  readonly store: CloudStore | undefined;
  readonly pollProfile: PollProfile;
  readonly homeDir: string;
  private readonly tokenProvider: ClaudeCloudClientOptions["tokenProvider"];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly oauthOptions: Omit<OAuthSessionOptions, "homeDir">;
  private readonly fetchImpl: typeof fetch;
  private refreshInFlight: Promise<BrowserOAuthRecord> | undefined;
  /** The last archive change Claude confirmed per session, newer than any read begun before it. */
  private readonly archiveChanges = new Map<
    string,
    { readonly count: number; readonly archived: boolean }
  >();

  constructor(options: ClaudeCloudClientOptions = {}) {
    this.homeDir = options.homeDir ?? defaultKiteportHome();
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.oauthOptions = options.oauthOptions ?? {};
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    const deviceId = options.deviceId ?? readOrCreateDeviceId(this.homeDir);
    this.profile = resolveTransportProfile(options.transport);
    this.tokenProvider = options.tokenProvider;
    this.pollProfile = POLL_PROFILES[parsePollProfile(options.pollProfile)];
    this.gateway = new ClaudeCloudGateway({
      profile: this.profile,
      deviceId,
      auth: () => this.resolveAuth(),
      fetch: this.fetchImpl,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      sleep: this.sleep,
      ...(options.maxConcurrent !== undefined ? { maxConcurrent: options.maxConcurrent } : {}),
      ...(options.minSpacingMs !== undefined ? { minSpacingMs: options.minSpacingMs } : {}),
      ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      ...(options.onRequest !== undefined ? { onRequest: options.onRequest } : {}),
    });
    this.store =
      options.store ??
      (options.storePath !== undefined
        ? new CloudStore({ path: options.storePath, ...(options.now ? { now: options.now } : {}) })
        : undefined);
  }

  close(): void {
    this.store?.close();
  }

  /** Hold every new API request at the gateway pause gate until resume(). */
  pause(): void {
    this.gateway.pause();
  }

  /** Release requests waiting at the gateway pause gate. */
  resume(): void {
    this.gateway.resume();
  }

  get isPaused(): boolean {
    return this.gateway.isPaused;
  }

  private sessionOptions(): OAuthSessionOptions {
    return { ...this.oauthOptions, homeDir: this.homeDir };
  }

  private async refreshBrowserOAuth(
    credentials: BrowserOAuthRecord["credentials"],
    account: BrowserOAuthRecord["account"],
  ): Promise<BrowserOAuthRecord> {
    if (this.refreshInFlight !== undefined) return this.refreshInFlight;
    const record: BrowserOAuthRecord = { credentials, account };
    const run = (async () => {
      try {
        const refreshed = await refreshBrowserOAuthRecord(record, {
          fetch: this.fetchImpl,
          now: this.now,
        });
        try {
          writeBrowserOAuthRecord(this.homeDir, refreshed);
        } catch {
          throw new ClaudeCloudError(
            "auth",
            "Could not save the refreshed Claude login. Run `kiteport login` again.",
          );
        }
        return refreshed;
      } catch (cause) {
        if (
          cause instanceof ClaudeCloudError &&
          cause.kind === "auth" &&
          cause.status === undefined
        ) {
          throw cause;
        }
        throw new ClaudeCloudError(
          "auth",
          "The Claude login has expired. Run `kiteport login` (or refresh the Claude Code CLI login) and try again.",
          { cause },
        );
      } finally {
        this.refreshInFlight = undefined;
      }
    })();
    this.refreshInFlight = run;
    return run;
  }

  private async resolveAuth(): Promise<GatewayAuth | undefined> {
    if (this.tokenProvider !== undefined) return this.tokenProvider();
    const now = this.now();
    const live = readOAuthSession(now, this.sessionOptions());
    const credentials = live.credentials;
    if (credentials === undefined) {
      throw new ClaudeCloudError(
        "auth",
        "No Claude login found. Run `kiteport login` (browser sign-in) or log in with the Claude Code CLI, then try again.",
      );
    }
    if (isCredentialExpired(credentials, now)) {
      if (
        credentials.source === "browser" &&
        credentials.refreshToken !== undefined &&
        credentials.refreshToken.length > 0
      ) {
        const refreshed = await this.refreshBrowserOAuth(
          credentials as BrowserOAuthRecord["credentials"],
          live.account,
        );
        const organizationUuid =
          refreshed.credentials.organizationUuid ??
          refreshed.account.organizationUuid ??
          live.organizationUuid;
        const accountUuid =
          refreshed.credentials.accountUuid ??
          refreshed.account.accountUuid ??
          live.account.accountUuid;
        return {
          token: refreshed.credentials.accessToken,
          ...(organizationUuid !== undefined ? { organizationUuid } : {}),
          ...(accountUuid !== undefined ? { accountUuid } : {}),
        };
      }
      throw new ClaudeCloudError(
        "auth",
        "The Claude login has expired. Run `kiteport login` (or refresh the Claude Code CLI login) and try again.",
      );
    }
    const accountUuid = credentials.accountUuid ?? live.account.accountUuid;
    return {
      token: credentials.accessToken,
      ...(live.organizationUuid !== undefined ? { organizationUuid: live.organizationUuid } : {}),
      ...(accountUuid !== undefined ? { accountUuid } : {}),
    };
  }

  /** Login/account status without making any network request. */
  accountStatus(): CloudAccountStatus {
    const live = readOAuthSession(this.now(), this.sessionOptions());
    const credentials = live.credentials;
    const plan = planLabel(credentials?.subscriptionType ?? live.account.subscriptionType);
    return {
      authenticated: credentials !== undefined && !live.expired,
      expired: credentials !== undefined && live.expired,
      transport: this.profile.id,
      transportDescription: this.profile.description,
      source: credentials?.source ?? "none",
      email: live.account.emailAddress,
      plan,
      organizationUuid: live.organizationUuid,
      organizationName: live.account.organizationName,
      expiresAt:
        credentials?.expiresAt !== undefined
          ? new Date(credentials.expiresAt).toISOString()
          : undefined,
    };
  }

  // Environments & sessions

  async listEnvironments(
    options: { fresh?: boolean } = {},
  ): Promise<ReadonlyArray<CloudEnvironment>> {
    const rows: Array<Record<string, unknown>> = [];
    // All pages or an error: an environment missing from the list counts as deleted.
    let afterId: string | undefined;
    for (;;) {
      const { body } = await this.gateway.request<{
        data?: Array<Record<string, unknown>>;
        has_more?: boolean;
        last_id?: string | null;
      }>({
        method: "GET",
        path: "/v1/environments",
        ...(afterId !== undefined ? { query: { after_id: afterId } } : {}),
        beta: BETA.environments,
        label: "environments.list",
        cacheTtlMs: 10 * 60_000,
        ...(options.fresh === true ? { fresh: true } : {}),
      });
      const page = body.data ?? [];
      const lastId = body.last_id ?? undefined;
      const hasMore = body.has_more === true;
      const repeated = rows.some((row) => page.some(({ id }) => id === row.id));
      if (repeated || (hasMore && lastId === undefined)) {
        throw new Error("GET /v1/environments did not return its next page");
      }
      rows.push(...page);
      if (!hasMore) break;
      afterId = lastId;
    }
    return rows.map(normalizeEnvironment).filter((env) => env.id.length > 0);
  }

  async listSessions(
    options: {
      readonly statuses?: "active" | "archived" | "all";
      readonly limit?: number;
      readonly cursor?: string;
      readonly fresh?: boolean;
      readonly ttlMs?: number;
    } = {},
  ): Promise<{
    readonly sessions: ReadonlyArray<CloudSession>;
    readonly nextCursor: string | undefined;
    readonly resumeToken: string | undefined;
  }> {
    const statuses = options.statuses ?? "active";
    const response = await this.gateway.request<{
      data?: Array<Record<string, unknown>>;
      next_cursor?: string;
      resume_token?: string;
    }>({
      method: "GET",
      path: "/v1/code/sessions",
      query: {
        ...(statuses !== "all" ? { statuses } : {}),
        limit: options.limit ?? 100,
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
      label: "sessions.list",
      cacheTtlMs: options.ttlMs ?? 15_000,
      ...(options.fresh === true ? { fresh: true } : {}),
    });
    const byId = new Map<string, CloudSession>();
    for (const raw of response.body.data ?? []) {
      const session = normalizeSession(raw);
      if (session.id.length === 0) continue;
      const existing = byId.get(session.id);
      // The list can return a cloud session and a bridge row for the same id; keep the cloud one.
      if (
        existing === undefined ||
        (existing.environmentKind !== "anthropic_cloud" &&
          session.environmentKind === "anthropic_cloud")
      ) {
        byId.set(session.id, session);
      }
    }
    return {
      sessions: [...byId.values()],
      nextCursor: response.body.next_cursor,
      resumeToken: response.body.resume_token,
    };
  }

  async getSession(
    sessionId: string,
    options: { fresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<CloudSession> {
    const changesKey = normalizeCloudSessionId(sessionId);
    const change = this.archiveChanges.get(changesKey);
    // A cached or shared read from before an archive change must not answer a call made after it.
    const cacheKey = `${sessionCachePrefix(changesKey)}${change?.count ?? 0}`;
    const response = await this.gateway.request<Record<string, unknown>>({
      method: "GET",
      path: `/v1/code/sessions/${encodeURIComponent(sessionId)}`,
      label: "sessions.get",
      cacheTtlMs: 3_000,
      cacheKey,
      ...(options.fresh === true ? { fresh: true } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const normalized = normalizeSession(response.body);
    const session = { ...normalized, id: normalizeCloudSessionId(normalized.id) };
    const latest = this.archiveChanges.get(changesKey);
    if (latest === undefined || latest === change) {
      this.store?.upsertSession(session);
      return session;
    }
    this.gateway.invalidateCache(cacheKey);
    // What is stored now is newer than this answer: the change itself, or a read made after it.
    const archived = this.store?.getSession(session.id)?.archived ?? latest.archived;
    this.store?.upsertSession(session);
    this.store?.setArchived(session.id, archived);
    return session;
  }

  /** Fetch a session for import, with clear errors for missing, archived and non-cloud sessions. */
  async getSessionForImport(
    sessionId: string,
    options: { fresh?: boolean } = {},
  ): Promise<{ readonly sessionId: string; readonly session: CloudSession }> {
    const requestedId = normalizeCloudSessionId(sessionId);
    let session: CloudSession;
    try {
      session = await this.getSession(requestedId, { fresh: options.fresh ?? true });
    } catch (error) {
      if (
        error instanceof ClaudeCloudError &&
        (error.kind === "not_found" || error.status === 404 || error.status === 410)
      ) {
        throw new CloudSessionImportError(
          "missing",
          requestedId,
          `Cloud session ${requestedId} was not found.`,
          error,
        );
      }
      throw error;
    }
    const resolvedId =
      session.id.trim().length > 0 ? normalizeCloudSessionId(session.id) : requestedId;
    if (
      session.status === "archived" ||
      (session.raw.archived_at !== undefined &&
        session.raw.archived_at !== null &&
        session.raw.archived_at !== false)
    ) {
      throw new CloudSessionImportError(
        "archived",
        resolvedId,
        `Cloud session ${resolvedId} is archived. Unarchive it in Claude before importing.`,
      );
    }
    if (session.environmentKind !== "anthropic_cloud") {
      const kind =
        typeof session.environmentKind === "string" && session.environmentKind.trim().length > 0
          ? session.environmentKind.trim()
          : "unknown";
      throw new CloudSessionImportError(
        "not_cloud",
        resolvedId,
        `Session ${resolvedId} is not a Claude Code cloud session (environment kind: ${kind}).`,
      );
    }
    return { sessionId: resolvedId, session: { ...session, id: resolvedId } };
  }

  /** Walk the full ascending event log from the start, ingesting each page into the store. */
  async fetchAllEvents(
    sessionId: string,
    options: { limit?: number; maxPages?: number } = {},
  ): Promise<ReadonlyArray<CloudEventEnvelope>> {
    const limit = options.limit ?? 200;
    const maxPages = options.maxPages ?? 100;
    const all: Array<CloudEventEnvelope> = [];
    let cursor = 0;
    for (let page = 0; page < maxPages; page++) {
      const fetched = await this.fetchEvents(sessionId, cursor, { limit });
      if (fetched.events.length === 0) break;
      all.push(...fetched.events);
      if (this.store !== undefined) this.store.ingestEvents(sessionId, fetched.events);
      const lastSeq = Number(fetched.events[fetched.events.length - 1]!.sequenceNum);
      if (!Number.isFinite(lastSeq) || lastSeq <= cursor) break;
      cursor = lastSeq;
      if (fetched.events.length < limit) break;
    }
    return all;
  }

  /** Fetch and ingest the session history, then map it to transcript entries. */
  async readSessionHistory(
    sessionId: string,
    options: { limit?: number; maxPages?: number } = {},
  ): Promise<{
    readonly events: ReadonlyArray<CloudEventEnvelope>;
    readonly transcript: ReadonlyArray<CloudTranscriptEntry>;
    readonly nativeSessionId: string | undefined;
  }> {
    const events = await this.fetchAllEvents(sessionId, options);
    const mapped = transcriptFromEvents(events);
    return {
      events,
      transcript: mapped.entries,
      nativeSessionId: mapped.nativeSessionId,
    };
  }

  async loadSessionForImport(
    sessionId: string,
    options: { fresh?: boolean; limit?: number; maxPages?: number } = {},
  ): Promise<CloudSessionImport> {
    const { sessionId: canonical, session } = await this.getSessionForImport(sessionId, {
      fresh: options.fresh ?? true,
    });
    const history = await this.readSessionHistory(canonical, {
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
    });
    return { sessionId: canonical, session, ...history };
  }

  async createSession(input: CreateCloudSessionInput): Promise<CloudSession> {
    const sessionContext = {
      sources: input.sources ?? [],
      outcomes: input.outcomes ?? [],
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...input.sessionContext,
    };
    const response = await this.gateway.request<Record<string, unknown>>({
      method: "POST",
      path: "/v1/sessions",
      query: { beta: "true" },
      beta: BETA.ccrByoc,
      label: "sessions.create",
      body: {
        title: input.title ?? "Kiteport thread",
        events: input.events ?? [],
        session_context: sessionContext,
        environment_id: input.environmentId,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
      },
    });
    const session = normalizeSession(response.body);
    if (session.id.length === 0) {
      throw new ClaudeCloudError("protocol", "POST /v1/sessions returned no session id", {
        detail: response.body,
      });
    }
    if (this.store !== undefined) this.store.upsertSession(session);
    return session;
  }

  // Events

  async fetchEvents(
    sessionId: string,
    afterSeq: number,
    options: { limit?: number | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<{
    readonly events: ReadonlyArray<CloudEventEnvelope>;
    readonly resumeCursor: number | undefined;
    readonly nextCursor: string | undefined;
  }> {
    const response = await this.gateway.request<{
      data?: Array<Record<string, unknown>>;
      resume_cursor?: string | number;
      next_cursor?: string;
    }>({
      method: "GET",
      path: `/v1/code/sessions/${encodeURIComponent(sessionId)}/events`,
      query: {
        limit: options.limit ?? 200,
        sort_order: "asc",
        ...(afterSeq > 0 ? { cursor: afterSeq } : {}),
      },
      label: "events.list",
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const events = (response.body.data ?? [])
      .map(normalizeEvent)
      .filter((event): event is CloudEventEnvelope => event !== undefined)
      .toSorted((left, right) => Number(left.sequenceNum) - Number(right.sequenceNum));
    const resume = response.body.resume_cursor;
    return {
      events,
      resumeCursor: resume === undefined ? undefined : Number(resume),
      nextCursor: response.body.next_cursor,
    };
  }

  /**
   * Fetch the next page after the persisted cursor and append it to the store. On a sequence gap
   * the caller should call `reconcileEvents`.
   */
  async ingestEvents(sessionId: string, options: { limit?: number } = {}): Promise<IngestResult> {
    const store = this.requireStore();
    const cursor = store.getCursor(sessionId);
    const page = await this.fetchEvents(sessionId, cursor, { limit: options.limit });
    return store.ingestEvents(sessionId, page.events);
  }

  /** Walk the session from the beginning (ascending) and fill any gaps. Used rarely. */
  async reconcileEvents(
    sessionId: string,
    options: { limit?: number } = {},
  ): Promise<IngestResult> {
    const store = this.requireStore();
    const limit = options.limit ?? 200;
    let cursor = 0;
    const allEvents: CloudEventEnvelope[] = [];
    for (let page = 0; page < 100; page++) {
      const fetched = await this.fetchEvents(sessionId, cursor, { limit });
      if (fetched.events.length === 0) break;
      for (const item of fetched.events) allEvents.push(item);
      const maxSeq = Number(fetched.events[fetched.events.length - 1]!.sequenceNum);
      if (maxSeq <= cursor) break;
      cursor = maxSeq;
    }
    return store.ingestEvents(sessionId, allEvents);
  }

  async sendEvents(
    sessionId: string,
    payloads: ReadonlyArray<Record<string, unknown>>,
    options: { signal?: AbortSignal } = {},
  ): Promise<ReadonlyArray<CloudEventAck>> {
    const response = await this.gateway.request<{
      results?: Array<{ event_id?: string; sequence_num?: string; duplicate?: boolean }>;
    }>({
      method: "POST",
      path: `/v1/code/sessions/${encodeURIComponent(sessionId)}/events`,
      label: "events.send",
      retryPost: true,
      body: {
        session_id: sessionId,
        events: payloads.map((payload) => ({ payload })),
      },
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    return (response.body.results ?? []).map((result) => ({
      eventId: result.event_id ?? "",
      sequenceNum: result.sequence_num ?? "",
      duplicate: result.duplicate === true,
    }));
  }

  async sendUserMessage(
    sessionId: string,
    content: string | CloudMessageContent,
    options: { uuid?: string; parentToolUseId?: string | null } = {},
  ): Promise<ReadonlyArray<CloudEventAck>> {
    const uuid = options.uuid ?? NodeCrypto.randomUUID();
    const payload: CloudUserPayload = {
      type: "user",
      uuid,
      message: {
        role: "user",
        content: normalizeCloudMessageContent(content),
      },
      parent_tool_use_id: options.parentToolUseId ?? null,
    };
    return this.sendEvents(sessionId, [payload as unknown as Record<string, unknown>]);
  }

  /** Post a user message built from an Agent SDK stream-json user message. */
  async sendSdkUserMessage(
    sessionId: string,
    message: Record<string, unknown>,
  ): Promise<ReadonlyArray<CloudEventAck>> {
    const rawMessage = message.message;
    if (rawMessage === null || typeof rawMessage !== "object" || Array.isArray(rawMessage)) {
      throw new ClaudeCloudError("protocol", "Agent SDK user message has no message object.");
    }
    const sdkMessage = rawMessage as Record<string, unknown>;
    const payload: Record<string, unknown> = {
      type: "user",
      uuid: typeof message.uuid === "string" ? message.uuid : NodeCrypto.randomUUID(),
      message: {
        ...sdkMessage,
        role: "user",
        content: normalizeCloudMessageContent(sdkMessage.content),
      },
    };
    if (typeof message.parent_tool_use_id === "string" || message.parent_tool_use_id === null) {
      payload.parent_tool_use_id = message.parent_tool_use_id;
    }
    return this.sendEvents(sessionId, [payload]);
  }

  async sendControlRequest(
    sessionId: string,
    request: Record<string, unknown>,
    requestId = NodeCrypto.randomUUID(),
    options: { signal?: AbortSignal } = {},
  ): Promise<string> {
    await this.sendEvents(
      sessionId,
      [{ type: "control_request", request_id: requestId, request }],
      options,
    );
    return requestId;
  }

  async sendControlResponse(
    sessionId: string,
    requestId: string,
    response: Record<string, unknown>,
  ): Promise<void> {
    await this.sendEvents(sessionId, [
      {
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
      },
    ]);
  }

  async answerCanUseTool(
    sessionId: string,
    requestId: string,
    decision:
      | { readonly behavior: "allow"; readonly updatedInput?: Record<string, unknown> }
      | { readonly behavior: "deny"; readonly message?: string },
  ): Promise<void> {
    await this.sendControlResponse(sessionId, requestId, decision);
  }

  async interrupt(sessionId: string): Promise<string> {
    return this.sendControlRequest(sessionId, { subtype: "interrupt" });
  }

  async setModel(sessionId: string, model: string | null): Promise<string> {
    return this.sendControlRequest(sessionId, { subtype: "set_model", model });
  }

  async setPermissionMode(sessionId: string, mode: string): Promise<string> {
    return this.sendControlRequest(sessionId, { subtype: "set_permission_mode", mode });
  }

  async applyFlagSettings(sessionId: string, settings: Record<string, unknown>): Promise<string> {
    return this.sendControlRequest(sessionId, { subtype: "apply_flag_settings", settings });
  }

  // Session management

  /** Archive a session. Claude accepts a repeat for a session that is already archived. */
  async archiveSession(sessionId: string): Promise<void> {
    await this.gateway.request({
      method: "POST",
      path: `/v1/code/sessions/${encodeURIComponent(sessionId)}/archive`,
      label: "sessions.archive",
      body: {},
    });
    this.confirmArchived(sessionId, true);
  }

  /** Make a session active again. Claude answers 409 when it already is, which counts as done. */
  async unarchiveSession(sessionId: string): Promise<void> {
    try {
      await this.gateway.request({
        method: "POST",
        path: `/v1/code/sessions/${encodeURIComponent(sessionId)}/unarchive`,
        label: "sessions.unarchive",
        body: {},
      });
    } catch (error) {
      if (!(error instanceof ClaudeCloudError && error.kind === "conflict")) throw error;
    }
    this.confirmArchived(sessionId, false);
  }

  private confirmArchived(sessionId: string, archived: boolean): void {
    const key = normalizeCloudSessionId(sessionId);
    const count = (this.archiveChanges.get(key)?.count ?? 0) + 1;
    this.archiveChanges.set(key, { count, archived });
    this.gateway.invalidateCache(sessionCachePrefix(key));
    this.store?.setArchived(sessionId, archived);
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.gateway.request({
      method: "PUT",
      path: `/v1/code/sessions/${encodeURIComponent(sessionId)}`,
      label: "sessions.rename",
      body: { title },
    });
  }

  async updateTags(
    sessionId: string,
    change: { add?: ReadonlyArray<string>; remove?: ReadonlyArray<string> },
  ): Promise<void> {
    await this.gateway.request({
      method: "PUT",
      path: `/v1/code/sessions/${encodeURIComponent(sessionId)}`,
      label: "sessions.tags",
      body: {
        ...(change.add !== undefined ? { add_tags: change.add } : {}),
        ...(change.remove !== undefined ? { remove_tags: change.remove } : {}),
      },
    });
  }

  async sendPresence(
    sessionId: string,
    state: { visible?: boolean; typing?: boolean } = { visible: true },
  ): Promise<number | undefined> {
    const response = await this.gateway.request<{ refresh_after_seconds?: number }>({
      method: "POST",
      path: `/v1/code/sessions/${encodeURIComponent(sessionId)}/client/presence`,
      label: "sessions.presence",
      body: state,
    });
    const seconds = response.body.refresh_after_seconds;
    return typeof seconds === "number" ? seconds : undefined;
  }

  // SSE feeds

  /** Account-wide watch feed (resume_token from the last list call). Yields parsed frames. */
  async *watchSessions(options: {
    readonly resumeToken: string;
    readonly signal?: AbortSignal;
    readonly onReconnectToken?: (token: string) => void;
  }): AsyncGenerator<SseFrame, void, void> {
    let lastId = options.resumeToken;
    while (!aborted(options.signal)) {
      let response: Response;
      try {
        response = await this.gateway.openStream("/v1/code/sessions/watch", {
          query: { resume_token: options.resumeToken },
          headers: { "last-event-id": lastId },
          label: "sessions.watch",
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (error instanceof ClaudeCloudError && (error.status === 404 || error.status === 410)) {
          throw error;
        }
        // Network/5xx: back off and retry the same resume token.
        if (aborted(options.signal)) return;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        continue;
      }
      try {
        for await (const frame of parseSse(
          response.body as ReadableStream<Uint8Array>,
          options.signal,
        )) {
          if (frame.id !== undefined && frame.id.length > 0) {
            lastId = frame.id;
            options.onReconnectToken?.(frame.id);
          }
          yield frame;
        }
      } catch {
        if (aborted(options.signal)) return;
      }
      if (aborted(options.signal)) return;
      // Reconnect with the last seen id (or the original resume token) after a short pause.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      if (lastId === options.resumeToken) {
        // Nothing new arrived; keep the original resume token so we do not miss changes.
        lastId = options.resumeToken;
      }
    }
  }

  /**
   * Per-session event stream (raw SSE frames). Replays persisted events after `fromSequenceNum`,
   * then follows live. Reconnects after close/retryable errors using the last seen sequence number
   * as `from_sequence_num` and `Last-Event-ID`; rejects immediately on non-retryable HTTP errors.
   */
  async *streamSessionEvents(
    sessionId: string,
    options: SessionEventStreamOptions,
  ): AsyncGenerator<SseFrame, void, void> {
    const maxReconnects = options.maxReconnects ?? Number.POSITIVE_INFINITY;
    const reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    let from = options.fromSequenceNum;
    let lastEventId = String(from);
    let reconnects = 0;
    const retryDelay = (error?: unknown): number => {
      if (error instanceof ClaudeCloudError && error.retryAfterMs !== undefined) {
        return error.retryAfterMs;
      }
      return Math.min(reconnectDelayMs * 2 ** Math.min(reconnects, 5), 30_000);
    };

    while (!aborted(options.signal)) {
      let response: Response;
      try {
        response = await this.gateway.openStream(
          `/v1/code/sessions/${encodeURIComponent(sessionId)}/events/stream`,
          {
            query: {
              from_sequence_num: from,
              ...(options.controlOnly === true ? { control_only: 1 } : {}),
            },
            headers: { "last-event-id": lastEventId },
            label: "events.stream",
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          },
        );
      } catch (error) {
        if (aborted(options.signal)) return;
        if (error instanceof ClaudeCloudError && !error.retryable) throw error;
        if (reconnects >= maxReconnects) throw error;
        const delay = retryDelay(error);
        reconnects += 1;
        await abortableStreamSleep(this.sleep, delay, options.signal);
        continue;
      }
      options.onOpen?.();
      let streamError: unknown;
      try {
        for await (const frame of parseSse(
          response.body as ReadableStream<Uint8Array>,
          options.signal,
        )) {
          if (frame.id !== undefined && frame.id.length > 0) {
            lastEventId = frame.id;
          }
          if (frame.event === "client_event") {
            const event = parseStreamEventFrame(frame);
            if (event !== undefined) {
              const seq = Number(event.sequenceNum);
              if (Number.isFinite(seq) && seq > from) {
                from = seq;
                if (frame.id === undefined || frame.id.length === 0) {
                  lastEventId = String(seq);
                }
              }
            }
          }
          yield frame;
        }
      } catch (error) {
        streamError = error;
      }
      if (aborted(options.signal)) return;
      if (reconnects >= maxReconnects) {
        if (streamError !== undefined) throw streamError;
        return;
      }
      const delay = retryDelay(streamError);
      reconnects += 1;
      await abortableStreamSleep(this.sleep, delay, options.signal);
    }
  }

  /**
   * Consume the per-session SSE stream as normalized persisted `client_event` envelopes in
   * ascending sequence order. Reconnect replays already seen sequences are skipped.
   */
  async *streamSessionEventEnvelopes(
    sessionId: string,
    options: SessionEventStreamOptions,
  ): AsyncGenerator<CloudEventEnvelope, void, void> {
    let lastSeq = options.fromSequenceNum;
    for await (const frame of this.streamSessionEvents(sessionId, options)) {
      const event = parseStreamEventFrame(frame);
      if (event === undefined) continue;
      const seq = Number(event.sequenceNum);
      if (!Number.isFinite(seq) || seq <= lastSeq) continue;
      lastSeq = seq;
      yield event;
    }
  }

  /** Adaptive poll interval for a viewed thread. */
  pollIntervalMs(state: {
    readonly workerStatus?: string;
    readonly idleSettled?: boolean;
    readonly watchLive?: boolean;
  }): number {
    const profile = this.pollProfile;
    if (state.workerStatus === "running") return profile.runningMs;
    if (state.workerStatus === "requires_action") return profile.requiresActionMs;
    if (state.idleSettled === true) {
      // Settle-then-backoff: with a live watch feed an idle, locally-started session needs no polls.
      return profile.idleSettledMs;
    }
    return profile.idleOpenMs;
  }

  stats(): RequestStats {
    return this.gateway.stats();
  }

  private requireStore(): CloudStore {
    if (this.store === undefined) {
      throw new ClaudeCloudError("protocol", "This client was created without an event store");
    }
    return this.store;
  }
}

export function storedSessionToCloudSession(stored: StoredSession): CloudSession {
  let metadata: Record<string, unknown> = {};
  if (stored.metadataJson !== undefined) {
    try {
      metadata = JSON.parse(stored.metadataJson) as Record<string, unknown>;
    } catch {
      metadata = {};
    }
  }
  return {
    id: stored.sessionId,
    ...(stored.title !== undefined ? { title: stored.title } : {}),
    ...(stored.status !== undefined ? { status: stored.status } : {}),
    ...(stored.workerStatus !== undefined ? { workerStatus: stored.workerStatus } : {}),
    ...(stored.environmentId !== undefined ? { environmentId: stored.environmentId } : {}),
    ...(stored.createdAt !== undefined ? { createdAt: stored.createdAt } : {}),
    ...(stored.updatedAt !== undefined ? { updatedAt: stored.updatedAt } : {}),
    ...(stored.model !== undefined ? { config: { model: stored.model } } : {}),
    raw: metadata,
  };
}

export { readCliOAuthCredentials, readClaudeCliAccount };
