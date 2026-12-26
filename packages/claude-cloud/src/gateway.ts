// oxlint-disable effecttsgo/global-timers -- plain async scheduler owns its own timeouts and spacing
import { ClaudeCloudError, errorFromResponse, type ClaudeCloudErrorKind } from "./errors.ts";
import { buildRequestHeaders, ANTHROPIC_API_BASE, type TransportProfile } from "./transport.ts";

export interface GatewayAuth {
  readonly token: string;
  readonly organizationUuid?: string;
  readonly accountUuid?: string;
}

export interface GatewayOptions {
  readonly profile: TransportProfile;
  readonly deviceId: string;
  /** Resolve the bearer token for each request (may read the OS keychain). */
  readonly auth: () => Promise<GatewayAuth | undefined> | GatewayAuth | undefined;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly clientVersion?: string;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxConcurrent?: number;
  /** Minimum spacing between request starts (politeness). */
  readonly minSpacingMs?: number;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
  readonly logCapacity?: number;
  readonly random?: () => number;
  /** Called for every logged request (including cache hits and failures). */
  readonly onRequest?: (entry: RequestLogEntry) => void;
}

export interface GatewayRequest {
  readonly method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  readonly path: string;
  readonly query?: Record<string, string | number | boolean | undefined>;
  readonly body?: unknown;
  readonly beta?: string;
  readonly headers?: Record<string, string>;
  readonly label: string;
  /** GET cache TTL in ms. 0 disables. */
  readonly cacheTtlMs?: number;
  readonly cacheKey?: string;
  /** Skip the single-flight/cache path (e.g. explicit refresh). */
  readonly fresh?: boolean;
  /** Retry a POST too (only for requests safe to duplicate). */
  readonly retryPost?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Issue the request even while the gateway is paused. */
  readonly ignorePause?: boolean;
}

export interface GatewayResponse<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
  readonly fromCache: boolean;
}

export interface RequestLogEntry {
  readonly at: number;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
  readonly label: string;
  readonly fromCache: boolean;
  readonly attempt: number;
  readonly error?: string;
}

export interface RequestStats {
  readonly total: number;
  readonly cached: number;
  readonly errors: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly byLabel: Readonly<Record<string, number>>;
  readonly lastMinute: number;
  readonly lastMinuteByLabel: Readonly<Record<string, number>>;
  readonly paused: boolean;
  readonly cacheEntries: number;
  readonly inFlight: number;
}

interface RawResponse {
  readonly response: Response;
  /** Parsed body. An accepted stream has none: its body is still open on `response`. */
  readonly body: unknown;
  /** Why the body could not be read to its end. */
  readonly bodyError?: unknown;
}

interface CacheEntry {
  readonly expiresAt: number;
  readonly value: GatewayResponse<unknown>;
}

/**
 * How long a stream request waits for its response headers. The API sends them within 0.3 s, even
 * when a session has nothing to replay, so a longer wait means the connection hangs.
 */
export const STREAM_CONNECT_TIMEOUT_MS = 10_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The single owner of every Claude API request: concurrency cap, spacing, single-flight,
 * GET caches with TTLs, Retry-After/backoff, pause gate and a request log ring buffer.
 */
export class ClaudeCloudGateway {
  readonly profile: TransportProfile;
  readonly baseUrl: string;
  private readonly deviceId: string;
  private readonly authProvider: GatewayOptions["auth"];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxConcurrent: number;
  private readonly minSpacingMs: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly logCapacity: number;
  private readonly clientVersion: string | undefined;
  private readonly onRequest: ((entry: RequestLogEntry) => void) | undefined;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<GatewayResponse<unknown>>>();
  private readonly log: RequestLogEntry[] = [];
  private active = 0;
  private waiters: Array<() => void> = [];
  private lastRequestStart = 0;
  private spacingChain: Promise<void> = Promise.resolve();
  private paused = false;
  private pauseWaiters: Array<() => void> = [];
  private totalCount = 0;
  private cachedCount = 0;
  private errorCount = 0;

  constructor(options: GatewayOptions) {
    this.profile = options.profile;
    this.baseUrl = (options.baseUrl ?? options.profile.baseUrl ?? ANTHROPIC_API_BASE).replace(
      /\/+$/,
      "",
    );
    this.deviceId = options.deviceId;
    this.authProvider = options.auth;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this.minSpacingMs = options.minSpacingMs ?? 120;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.logCapacity = options.logCapacity ?? 500;
    this.clientVersion = options.clientVersion;
    this.onRequest = options.onRequest;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = this.pauseWaiters;
    this.pauseWaiters = [];
    for (const resolve of waiters) resolve();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  invalidateCache(prefix?: string): void {
    if (prefix === undefined) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  recentRequests(limit = 50): ReadonlyArray<RequestLogEntry> {
    return this.log.slice(-limit);
  }

  stats(): RequestStats {
    const cutoff = this.now() - 60_000;
    const byStatus: Record<string, number> = {};
    const byLabel: Record<string, number> = {};
    const lastMinuteByLabel: Record<string, number> = {};
    let lastMinute = 0;
    for (const entry of this.log) {
      const statusKey = String(entry.status);
      byStatus[statusKey] = (byStatus[statusKey] ?? 0) + 1;
      byLabel[entry.label] = (byLabel[entry.label] ?? 0) + 1;
      if (entry.at >= cutoff) {
        lastMinute += 1;
        lastMinuteByLabel[entry.label] = (lastMinuteByLabel[entry.label] ?? 0) + 1;
      }
    }
    return {
      total: this.totalCount,
      cached: this.cachedCount,
      errors: this.errorCount,
      byStatus,
      byLabel,
      lastMinute,
      lastMinuteByLabel,
      paused: this.paused,
      cacheEntries: this.cache.size,
      inFlight: this.inFlight.size,
    };
  }

  resetStats(): void {
    this.log.length = 0;
    this.totalCount = 0;
    this.cachedCount = 0;
    this.errorCount = 0;
  }

  buildUrl(path: string, query?: GatewayRequest["query"]): string {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /**
   * Low-level authorized request with no scheduler. Useful for tests and diagnostics. It reads the
   * body itself so that the timeout and `signal` cover it too. The body of an accepted stream stays
   * open: only `signal` ends it.
   */
  async rawFetch(
    path: string,
    init: {
      readonly method?: string;
      readonly query?: GatewayRequest["query"];
      readonly body?: unknown;
      readonly beta?: string;
      readonly headers?: Record<string, string>;
      readonly accept?: string;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly streaming?: boolean;
    } = {},
  ): Promise<RawResponse> {
    const auth = await this.authProvider();
    if (init.signal?.aborted === true) {
      throw new ClaudeCloudError("aborted", "Request aborted before it was sent");
    }
    const headers = buildRequestHeaders({
      profile: this.profile,
      deviceId: this.deviceId,
      ...(auth?.token !== undefined ? { token: auth.token } : {}),
      ...(auth?.organizationUuid !== undefined ? { organizationUuid: auth.organizationUuid } : {}),
      ...(auth?.accountUuid !== undefined ? { accountUuid: auth.accountUuid } : {}),
      ...(this.clientVersion !== undefined ? { clientVersion: this.clientVersion } : {}),
      ...(init.beta !== undefined ? { beta: init.beta } : {}),
      ...(init.headers !== undefined ? { extra: init.headers } : {}),
    });
    if (init.accept !== undefined) headers.accept = init.accept;
    let body: string | undefined;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["content-type"] = "application/json";
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), init.timeoutMs ?? this.timeoutMs);
    const onAbort = () => controller.abort();
    init.signal?.addEventListener("abort", onAbort, { once: true });
    let streamOpen = false;
    try {
      const response = await this.fetchImpl(this.buildUrl(path, init.query), {
        method: init.method ?? "GET",
        headers,
        ...(body === undefined ? {} : { body }),
        signal: controller.signal,
      });
      streamOpen = init.streaming === true && response.ok;
      return { response, ...(streamOpen ? { body: undefined } : await readJson(response)) };
    } finally {
      clearTimeout(timeout);
      if (!streamOpen) init.signal?.removeEventListener("abort", onAbort);
    }
  }

  async request<T>(request: GatewayRequest): Promise<GatewayResponse<T>> {
    const isGet = request.method === "GET";
    const cacheKey = request.cacheKey ?? this.cacheKey(request);
    const useCache = isGet && (request.cacheTtlMs ?? 0) > 0;
    const useSingleFlight = isGet;

    if (useCache && !request.fresh) {
      const hit = this.cache.get(cacheKey);
      if (hit !== undefined && hit.expiresAt > this.now()) {
        this.cachedCount += 1;
        this.record({
          at: this.now(),
          method: request.method,
          path: request.path,
          status: hit.value.status,
          durationMs: 0,
          label: request.label,
          fromCache: true,
          attempt: 0,
        });
        return { ...(hit.value as GatewayResponse<T>), fromCache: true };
      }
      if (hit !== undefined) this.cache.delete(cacheKey);
    }

    if (useSingleFlight && !request.fresh) {
      const existing = this.inFlight.get(cacheKey);
      if (existing !== undefined) {
        return (await existing) as GatewayResponse<T>;
      }
    }

    const run = this.executeWithRetries<T>(request);
    if (useSingleFlight && !request.fresh) {
      const tracked = run.finally(() => {
        this.inFlight.delete(cacheKey);
      });
      // Prevent an unhandled rejection on the shared promise when the caller aborts first.
      tracked.catch(() => {});
      this.inFlight.set(cacheKey, tracked as Promise<GatewayResponse<unknown>>);
      const response = await tracked;
      if (useCache) {
        this.cache.set(cacheKey, {
          expiresAt: this.now() + (request.cacheTtlMs ?? 0),
          value: response,
        });
      }
      return response;
    }
    const response = await run;
    if (useCache) {
      this.cache.set(cacheKey, {
        expiresAt: this.now() + (request.cacheTtlMs ?? 0),
        value: response,
      });
    }
    return response;
  }

  /**
   * Open an SSE response through the pause gate and log it as a long-lived request. Being accepted
   * or rejected takes at most `STREAM_CONNECT_TIMEOUT_MS`; an accepted stream has no time limit.
   */
  async openStream(
    path: string,
    options: {
      readonly query?: GatewayRequest["query"];
      readonly beta?: string;
      readonly headers?: Record<string, string>;
      readonly label: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<Response> {
    await this.waitForPauseGate(options.signal);
    await this.acquireSlot();
    const started = this.now();
    try {
      const { response, body } = await this.rawFetch(path, {
        method: "GET",
        ...(options.query !== undefined ? { query: options.query } : {}),
        ...(options.beta !== undefined ? { beta: options.beta } : {}),
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        accept: "text/event-stream",
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        timeoutMs: STREAM_CONNECT_TIMEOUT_MS,
        streaming: true,
      }).catch((cause: unknown) => {
        if (cause instanceof ClaudeCloudError) throw cause;
        const error = new ClaudeCloudError(
          options.signal?.aborted === true ? "aborted" : "network",
          `GET ${path} got no response headers (limit ${STREAM_CONNECT_TIMEOUT_MS} ms)`,
          { cause },
        );
        this.errorCount += 1;
        this.record({
          at: this.now(),
          method: "GET",
          path,
          status: 0,
          durationMs: this.now() - started,
          label: options.label,
          fromCache: false,
          attempt: 1,
          error: error.kind,
        });
        throw error;
      });
      if (!response.ok) {
        const error = errorFromResponse({
          status: response.status,
          headers: response.headers,
          body,
          method: "GET",
          path,
        });
        this.record({
          at: this.now(),
          method: "GET",
          path,
          status: response.status,
          durationMs: this.now() - started,
          label: options.label,
          fromCache: false,
          attempt: 1,
          error: error.kind,
        });
        this.errorCount += 1;
        throw error;
      }
      this.totalCount += 1;
      this.record({
        at: this.now(),
        method: "GET",
        path,
        status: response.status,
        durationMs: this.now() - started,
        label: options.label,
        fromCache: false,
        attempt: 1,
      });
      return response;
    } finally {
      this.releaseSlot();
    }
  }

  private cacheKey(request: GatewayRequest): string {
    const query = Object.entries(request.query ?? {})
      .filter(([, value]) => value !== undefined)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${String(value)}`)
      .join("&");
    return `${request.method} ${request.path}${query.length > 0 ? `?${query}` : ""}`;
  }

  private record(entry: RequestLogEntry): void {
    this.log.push(entry);
    if (this.log.length > this.logCapacity) this.log.splice(0, this.log.length - this.logCapacity);
    try {
      this.onRequest?.(entry);
    } catch {
      // Statistics must never break a request.
    }
  }

  private async executeWithRetries<T>(request: GatewayRequest): Promise<GatewayResponse<T>> {
    const retryAllowed = request.method === "GET" || request.retryPost === true;
    const maxAttempts = retryAllowed ? this.maxRetries + 1 : 1;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.waitForPauseGate(request.signal, request.ignorePause === true);
      await this.acquireSlot();
      const started = this.now();
      let retry = attempt < maxAttempts;
      try {
        await this.waitForSpacing(request.signal);
        const { response, body, bodyError } = await this.rawFetch(request.path, {
          method: request.method,
          ...(request.query !== undefined ? { query: request.query } : {}),
          ...(request.body !== undefined ? { body: request.body } : {}),
          ...(request.beta !== undefined ? { beta: request.beta } : {}),
          ...(request.headers !== undefined ? { headers: request.headers } : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        });
        if (response.ok && bodyError !== undefined) {
          // Claude accepted the request, so sending anything but a GET again could run it twice.
          if (request.method !== "GET") retry = false;
          throw bodyError;
        }
        const status = response.status;
        const durationMs = this.now() - started;
        this.totalCount += 1;
        if (response.ok) {
          this.record({
            at: this.now(),
            method: request.method,
            path: request.path,
            status,
            durationMs,
            label: request.label,
            fromCache: false,
            attempt,
          });
          return { status, headers: response.headers, body: body as T, fromCache: false };
        }
        const error = errorFromResponse({
          status,
          headers: response.headers,
          body,
          method: request.method,
          path: request.path,
        });
        this.errorCount += 1;
        this.record({
          at: this.now(),
          method: request.method,
          path: request.path,
          status,
          durationMs,
          label: request.label,
          fromCache: false,
          attempt,
          error: error.kind,
        });
        lastError = error;
        if (!error.retryable || !retry) throw error;
        await this.backoff(error, attempt, request.signal);
      } catch (thrown) {
        if (thrown instanceof ClaudeCloudError) {
          if (!thrown.retryable || !retry) throw thrown;
          lastError = thrown;
        } else {
          const aborted =
            request.signal?.aborted === true ||
            (thrown instanceof Error && thrown.name === "AbortError");
          const wrapped = new ClaudeCloudError(
            aborted ? "aborted" : "network",
            `${request.method} ${request.path} failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
            { cause: thrown },
          );
          this.errorCount += 1;
          this.record({
            at: this.now(),
            method: request.method,
            path: request.path,
            status: 0,
            durationMs: this.now() - started,
            label: request.label,
            fromCache: false,
            attempt,
            error: wrapped.kind,
          });
          lastError = wrapped;
          if (aborted || !retry) throw wrapped;
        }
        await this.backoff(
          lastError instanceof ClaudeCloudError ? lastError : undefined,
          attempt,
          request.signal,
        );
      } finally {
        this.releaseSlot();
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new ClaudeCloudError("unavailable", `${request.method} ${request.path} failed`, {});
  }

  private async backoff(
    error: ClaudeCloudError | undefined,
    attempt: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const retryAfter = error?.retryAfterMs;
    const base =
      retryAfter !== undefined
        ? Math.max(retryAfter, 0)
        : error?.kind === "rate_limit"
          ? 2_000 * 2 ** (attempt - 1)
          : 500 * 2 ** (attempt - 1);
    const jitter = retryAfter !== undefined ? 0 : Math.floor(this.random() * Math.min(1_000, base));
    const delay = Math.min(base + jitter, 60_000);
    if (delay > 0) await abortableSleep(this.sleep, delay, signal);
  }

  private async waitForPauseGate(signal?: AbortSignal, ignorePause = false): Promise<void> {
    while (this.paused && !ignorePause) {
      if (signal?.aborted === true) {
        throw new ClaudeCloudError("aborted", "Request aborted while the gateway is paused");
      }
      await new Promise<void>((resolve) => {
        this.pauseWaiters.push(resolve);
        if (signal !== undefined) {
          signal.addEventListener("abort", () => resolve(), { once: true });
        }
      });
    }
    if (signal?.aborted === true) {
      throw new ClaudeCloudError("aborted", "Request aborted");
    }
  }

  private async acquireSlot(): Promise<void> {
    while (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
  }

  private releaseSlot(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    next?.();
  }

  /** Serialize request starts and enforce minSpacingMs between them. */
  private waitForSpacing(signal?: AbortSignal): Promise<void> {
    const run = this.spacingChain.then(async () => {
      const wait = this.lastRequestStart + this.minSpacingMs - this.now();
      if (wait > 0) await abortableSleep(this.sleep, wait, signal);
      this.lastRequestStart = this.now();
    });
    this.spacingChain = run.catch(() => {});
    return run;
  }
}

async function readJson(response: Response): Promise<Omit<RawResponse, "response">> {
  let text: string;
  try {
    text = await response.text();
  } catch (bodyError) {
    return { body: undefined, bodyError };
  }
  if (text.length === 0) return { body: undefined };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { body: { message: text.slice(0, 500) } };
  }
}

async function abortableSleep(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted === true) return;
  if (signal === undefined) return sleep(ms);
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    const timer = setTimeout(done, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        done();
      },
      { once: true },
    );
  });
}

export type { ClaudeCloudErrorKind };
