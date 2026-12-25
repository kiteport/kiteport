// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- plain runtime module: ids come from Node's CSPRNG and timers bound a cloud reply
import * as NodeCrypto from "node:crypto";

import type { ClaudeCloudClient, CloudStore } from "@kiteport/claude-cloud";

import type { ClientConnectionCoordinator } from "./ClientConnectionCoordinator.ts";

// A new thread may still push its branch and boot its VM. Bounded because T3 generates three titles
// at a time and shows this one as pending meanwhile.
const SESSION_WAIT_MS = 120_000;
// Bounds each exchange with Claude, retries included. Live replies took 1 to 4 seconds.
const ANSWER_TIMEOUT_MS = 30_000;

/** Sends one control request to a cloud session and resolves with the worker's response. */
export type AskCloudSession = (
  request: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

export type CloudTitle =
  | { readonly status: "titled"; readonly title: string }
  /** No session to ask, or one that is archived or has no running VM. */
  | { readonly status: "unavailable" }
  | { readonly status: "unanswered" };

export interface CloudSessionTitlesOptions {
  readonly client: Pick<
    ClaudeCloudClient,
    "getSession" | "sendControlRequest" | "streamSessionEventEnvelopes"
  >;
  readonly store: CloudStore;
  readonly coordinator: Pick<ClientConnectionCoordinator, "paused">;
  readonly sessionWaitMs?: number;
  readonly answerTimeoutMs?: number;
}

/**
 * Asks a thread's own cloud session for a title. It never creates, unarchives or wakes a session.
 */
export class CloudSessionTitles {
  private readonly client: CloudSessionTitlesOptions["client"];
  private readonly store: CloudStore;
  private readonly coordinator: CloudSessionTitlesOptions["coordinator"];
  private readonly sessionWaitMs: number;
  private readonly answerTimeoutMs: number;
  private readonly open = new Map<string, AskCloudSession>();
  private readonly waiting = new Map<string, Set<(ask: AskCloudSession) => void>>();

  constructor(options: CloudSessionTitlesOptions) {
    this.client = options.client;
    this.store = options.store;
    this.coordinator = options.coordinator;
    this.sessionWaitMs = options.sessionWaitMs ?? SESSION_WAIT_MS;
    this.answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  }

  /** The thread's session is open in T3 and its worker is up. */
  sessionOpened(threadId: string, ask: AskCloudSession): void {
    this.open.set(threadId, ask);
    const waiting = this.waiting.get(threadId);
    this.waiting.delete(threadId);
    for (const resolve of waiting ?? []) resolve(ask);
  }

  sessionClosed(threadId: string, ask: AskCloudSession): void {
    if (this.open.get(threadId) === ask) this.open.delete(threadId);
  }

  /** Never rejects. `waitForSession` is for a new thread, whose session is about to open. */
  async generate(input: {
    readonly threadId: string;
    readonly description: string;
    readonly waitForSession: boolean;
  }): Promise<CloudTitle> {
    const ask =
      this.open.get(input.threadId) ??
      (await this.bounded((signal) => this.idleSession(input.threadId, signal))) ??
      (input.waitForSession ? await this.nextOpened(input.threadId) : undefined);
    if (ask === undefined) return { status: "unavailable" };
    const request = {
      subtype: "generate_session_title",
      description: input.description,
      persist: false,
    };
    const reply = await this.bounded((signal) => ask(request, signal));
    const title = (reply as { readonly title?: unknown } | null | undefined)?.title;
    return typeof title === "string" && title.trim().length > 0
      ? { status: "titled", title }
      : { status: "unanswered" };
  }

  /** Resolves with undefined when `work` fails or runs out of time, which also cancels it. */
  private async bounded<A>(work: (signal: AbortSignal) => Promise<A>): Promise<A | undefined> {
    const abort = new AbortController();
    const expired = new Promise<undefined>((resolve) => {
      abort.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    const timer = setTimeout(() => abort.abort(), this.answerTimeoutMs);
    try {
      return await Promise.race([work(abort.signal), expired]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }

  /** Remember the title T3 shows, so the runner can tell it from one the user chose. */
  rememberGenerated(threadId: string, title: string): void {
    this.store.setKv(`generated-title:${threadId}`, title);
  }

  isGenerated(threadId: string, title: string): boolean {
    return this.store.getKv(`generated-title:${threadId}`) === title;
  }

  /** T3 closes an idle session after two minutes while its VM keeps running in Claude. */
  private async idleSession(
    threadId: string,
    signal: AbortSignal,
  ): Promise<AskCloudSession | undefined> {
    const session = this.store.getSessionByThreadId(threadId);
    if (
      session === undefined ||
      session.archived ||
      this.store.getArchiveRequest(session.sessionId) !== undefined ||
      this.coordinator.paused
    ) {
      return undefined;
    }
    const current = await this.client.getSession(session.sessionId, { fresh: true, signal });
    if (current.status !== "active" || current.connectionStatus !== "connected") return undefined;
    return (request, answerSignal) => this.askIdleSession(session.sessionId, request, answerSignal);
  }

  private async askIdleSession(
    sessionId: string,
    request: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const requestId = NodeCrypto.randomUUID();
    const fromSequenceNum = this.store.getCursor(sessionId);
    await this.client.sendControlRequest(sessionId, request, requestId, { signal });
    // Read without storing: messages sent from a Claude app meanwhile must still reach T3's
    // transcript when the thread opens again.
    const events = this.client.streamSessionEventEnvelopes(sessionId, {
      fromSequenceNum,
      signal,
      maxReconnects: 0,
    });
    for await (const { payload } of events) {
      if (payload.type !== "control_response") continue;
      const response = payload.response as Record<string, unknown> | undefined;
      if (response?.request_id === requestId) return response.response;
    }
    return undefined;
  }

  private nextOpened(threadId: string): Promise<AskCloudSession | undefined> {
    const opened = this.open.get(threadId);
    if (opened !== undefined) return Promise.resolve(opened);
    return new Promise((resolve) => {
      const waiting = this.waiting.get(threadId) ?? new Set();
      this.waiting.set(threadId, waiting);
      const settle = (ask: AskCloudSession | undefined) => {
        clearTimeout(timer);
        waiting.delete(settle);
        if (waiting.size === 0 && this.waiting.get(threadId) === waiting) {
          this.waiting.delete(threadId);
        }
        resolve(ask);
      };
      const timer = setTimeout(() => settle(undefined), this.sessionWaitMs);
      timer.unref();
      waiting.add(settle);
    });
  }
}
