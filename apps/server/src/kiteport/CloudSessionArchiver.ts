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

/** `closed` is archived or deleted in T3. A settled thread reopens by itself when it is messaged. */
export type ThreadOpenState = "open" | "settled" | "closed";

/** A thread's state in T3 right now, or null when T3 does not know the thread. Rejects when unread. */
export type ReadThreadState = (threadId: string) => Promise<ThreadOpenState | null>;

const isRetryable = (cause: unknown): boolean =>
  !(cause instanceof ClaudeCloudError) ||
  cause.retryable ||
  cause.kind === "auth" ||
  cause.kind === "aborted";

/**
 * Keeps a thread's cloud sessions archived in Claude while it is settled, archived or deleted in T3.
 * Requests live in the store until Claude confirms them, so they survive a restart. One can be older
 * than the thread's last change, so the live thread state decides what is sent. Work on one session
 * runs in order, so a quick close and reopen cannot cross.
 */
export class CloudSessionArchiver {
  private readonly client: CloudSessionArchiverOptions["client"];
  private readonly store: CloudStore;
  private readonly now: () => number;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly retries = new Map<string, { readonly failures: number; readonly at: number }>();
  private readThreadState: ReadThreadState | undefined;
  /** Thread states being read now; a change to the thread makes its read stale. */
  private readonly reads = new Set<{ readonly threadId: string; stale: boolean }>();

  constructor(options: CloudSessionArchiverOptions) {
    this.client = options.client;
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  /** Set how thread states are read, or stop reading them. */
  setThreadStateReader(read: ReadThreadState | undefined): void {
    this.readThreadState = read;
  }

  /** Record that a closed thread's cloud sessions should be archived. Makes no request. */
  threadClosed(threadId: string): void {
    this.markReadsStale(threadId);
    for (const session of this.store.listSessionsByThreadId(threadId)) {
      this.wantArchived(session.sessionId);
    }
  }

  /** Record that a reopened thread's cloud sessions should be active. Makes no request. */
  threadReopened(threadId: string): void {
    this.markReadsStale(threadId);
    for (const session of this.store.listSessionsByThreadId(threadId)) {
      this.wantActive(session.sessionId);
    }
  }

  /**
   * Link a session to a thread, which may have closed while the session was being created or
   * imported. An archive already on its way for the session's previous thread finishes first and is
   * then undone. Makes no request of its own.
   */
  async linkThread(sessionId: string, threadId: string, link: () => void): Promise<void> {
    const previous = this.store.getSession(sessionId)?.threadId;
    if (previous === threadId) {
      link();
      return;
    }
    await this.inOrder(sessionId, async () => {
      link();
      try {
        await this.withThreadState(sessionId, (state) => {
          if (state === "settled" || state === "closed") this.wantArchived(sessionId);
          // A slow session read can hide that the previous thread's archive went through.
          else if (previous !== undefined) this.request(sessionId, "unarchive");
          else this.wantActive(sessionId);
        });
      } catch {
        // Unarchiving an active session changes nothing, and `flush` reads the state again first.
        this.request(sessionId, "unarchive");
      }
    });
  }

  /** Send every recorded request that is due. Never rejects. */
  async flush(): Promise<ReadonlyArray<ArchiveFailure>> {
    const failures: Array<ArchiveFailure> = [];
    for (const sessionId of this.store.listArchiveRequests()) {
      try {
        await this.inOrder(sessionId, async () => {
          if ((this.retries.get(sessionId)?.at ?? 0) > this.now()) return;
          await this.withThreadState(sessionId, (state) => {
            const request = this.store.getArchiveRequest(sessionId);
            if (state === null || request === undefined) return;
            const wanted = state === "open" ? "unarchive" : "archive";
            if (request !== wanted) this.request(sessionId, wanted);
          });
          await this.apply(sessionId);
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

  /**
   * Unarchive a session before a turn uses it. Makes no request when it is already active, or when
   * its thread was archived or deleted since the turn was asked for.
   */
  async ensureActive(sessionId: string): Promise<void> {
    await this.inOrder(sessionId, async () => {
      if (
        this.store.getArchiveRequest(sessionId) === undefined &&
        this.store.getSession(sessionId)?.archived !== true
      ) {
        return;
      }
      await this.withThreadState(sessionId, (state) => {
        if (state === "closed") this.wantArchived(sessionId);
        else this.request(sessionId, "unarchive");
      });
      if (this.store.getArchiveRequest(sessionId) === "unarchive") await this.apply(sessionId);
    });
  }

  private wantArchived(sessionId: string): void {
    const request = this.store.getArchiveRequest(sessionId);
    // T3 repeats the settled event for an already settled thread.
    if (request === "archive") return;
    if (request === undefined && this.store.getSession(sessionId)?.archived === true) return;
    this.request(sessionId, "archive");
  }

  private wantActive(sessionId: string): void {
    if (
      this.store.getArchiveRequest(sessionId) === "archive" ||
      this.store.getSession(sessionId)?.archived === true
    ) {
      this.request(sessionId, "unarchive");
    }
  }

  /** Decide on the session's thread state; `decide` runs before any later change is recorded. */
  private async withThreadState(
    sessionId: string,
    decide: (state: ThreadOpenState | null) => void,
  ): Promise<void> {
    const threadId = this.store.getSession(sessionId)?.threadId;
    if (threadId === undefined || this.readThreadState === undefined) {
      decide(null);
      return;
    }
    for (;;) {
      const read = { threadId, stale: false };
      this.reads.add(read);
      try {
        const state = await this.readThreadState(threadId);
        if (read.stale) continue;
        decide(state);
        return;
      } finally {
        this.reads.delete(read);
      }
    }
  }

  private markReadsStale(threadId: string): void {
    for (const read of this.reads) if (read.threadId === threadId) read.stale = true;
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
