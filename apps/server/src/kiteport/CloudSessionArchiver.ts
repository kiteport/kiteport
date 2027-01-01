import { ClaudeCloudError, type ClaudeCloudClient, type CloudStore } from "@kiteport/claude-cloud";

const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;

export interface ArchiveFailure {
  readonly sessionId: string;
  readonly message: string;
  /** False when Claude refused for good and the request was dropped. */
  readonly willRetry: boolean;
}

export interface CloudSessionArchiverOptions {
  readonly client: Pick<ClaudeCloudClient, "archiveSession" | "unarchiveSession" | "getSession">;
  readonly store: CloudStore;
  readonly now?: () => number;
}

const isRetryable = (cause: unknown): boolean =>
  !(cause instanceof ClaudeCloudError) ||
  cause.retryable ||
  cause.kind === "auth" ||
  cause.kind === "aborted";

/**
 * Keeps a thread's cloud sessions archived in Claude while the thread is closed (settled, archived
 * or deleted) in T3. Requests live in the store until Claude confirms them, so a change made offline
 * or right before a restart still lands. Work on one session runs in order, so a quick close and
 * reopen cannot cross.
 */
export class CloudSessionArchiver {
  private readonly client: CloudSessionArchiverOptions["client"];
  private readonly store: CloudStore;
  private readonly now: () => number;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly retries = new Map<string, { readonly failures: number; readonly at: number }>();

  constructor(options: CloudSessionArchiverOptions) {
    this.client = options.client;
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  /** Record that a closed thread's cloud sessions should be archived. Makes no request. */
  threadClosed(threadId: string): void {
    for (const session of this.store.listSessionsByThreadId(threadId)) {
      const request = this.store.getArchiveRequest(session.sessionId);
      // T3 repeats the settled event for an already settled thread.
      if (request === "archive" || (request === undefined && session.archived)) continue;
      this.request(session.sessionId, "archive");
    }
  }

  /** Record that a reopened thread's cloud sessions should be active. Makes no request. */
  threadReopened(threadId: string): void {
    for (const session of this.store.listSessionsByThreadId(threadId)) {
      const request = this.store.getArchiveRequest(session.sessionId);
      if (request === "archive" || session.archived) this.request(session.sessionId, "unarchive");
    }
  }

  /** Send every recorded request that is due. Never rejects. */
  async flush(): Promise<ReadonlyArray<ArchiveFailure>> {
    const failures: Array<ArchiveFailure> = [];
    for (const sessionId of this.store.listArchiveRequests()) {
      try {
        await this.inOrder(sessionId, async () => {
          if ((this.retries.get(sessionId)?.at ?? 0) <= this.now()) await this.apply(sessionId);
        });
      } catch (cause) {
        failures.push({
          sessionId,
          message: cause instanceof Error ? cause.message : String(cause),
          willRetry: isRetryable(cause),
        });
      }
    }
    return failures;
  }

  /** Unarchive a session before a turn uses it. Makes no request when it is already active. */
  async ensureActive(sessionId: string): Promise<void> {
    await this.inOrder(sessionId, async () => {
      if (
        this.store.getArchiveRequest(sessionId) === undefined &&
        this.store.getSession(sessionId)?.archived !== true
      ) {
        return;
      }
      this.request(sessionId, "unarchive");
      await this.apply(sessionId);
    });
  }

  private request(sessionId: string, action: "archive" | "unarchive"): void {
    this.store.setArchiveRequest(sessionId, action);
    this.retries.delete(sessionId);
  }

  private inOrder(sessionId: string, work: () => Promise<void>): Promise<void> {
    const run = (this.tails.get(sessionId) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => undefined);
    this.tails.set(sessionId, tail);
    void tail.then(() => {
      if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId);
    });
    return run;
  }

  private async apply(sessionId: string): Promise<void> {
    const action = this.store.getArchiveRequest(sessionId);
    if (action === undefined) return;
    try {
      if (action === "archive") {
        // Archiving ends the worker. Someone may be using the session in Claude, so let it finish.
        const session = await this.client.getSession(sessionId, { fresh: true });
        if (session.workerStatus === "running") {
          this.retryLater(sessionId);
          return;
        }
        // The thread may have been reopened during that read.
        if (this.store.getArchiveRequest(sessionId) !== "archive") return;
        await this.client.archiveSession(sessionId);
      } else {
        await this.client.unarchiveSession(sessionId);
      }
    } catch (cause) {
      if (isRetryable(cause)) this.retryLater(sessionId);
      else this.clear(sessionId, action);
      throw cause;
    }
    this.clear(sessionId, action);
  }

  /** Drop a finished request, unless the thread changed again while it was in flight. */
  private clear(sessionId: string, action: "archive" | "unarchive"): void {
    if (this.store.getArchiveRequest(sessionId) !== action) return;
    this.store.clearArchiveRequest(sessionId);
    this.retries.delete(sessionId);
  }

  private retryLater(sessionId: string): void {
    const failures = (this.retries.get(sessionId)?.failures ?? 0) + 1;
    const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
    this.retries.set(sessionId, { failures, at: this.now() + delay });
  }
}
