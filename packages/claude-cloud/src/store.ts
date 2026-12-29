// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite DatabaseSync is the append-only event log
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  answeredPromptUuids,
  startsTurn,
  type CloudEventEnvelope,
  type CloudSession,
} from "./types.ts";

export interface StoredSession {
  readonly sessionId: string;
  readonly nativeSessionId: string | undefined;
  readonly threadId: string | undefined;
  readonly title: string | undefined;
  readonly model: string | undefined;
  readonly status: string | undefined;
  readonly workerStatus: string | undefined;
  readonly environmentId: string | undefined;
  readonly createdAt: string | undefined;
  readonly updatedAt: string | undefined;
  readonly lastSeq: number;
  readonly archived: boolean;
  readonly metadataJson: string | undefined;
}

/** What a cloud session's archive state should become; kept until Claude confirms it. */
export type ArchiveRequest = "archive" | "unarchive";

export interface IngestResult {
  /** Newly stored events (not seen before). */
  readonly added: ReadonlyArray<CloudEventEnvelope>;
  /** All events from this batch, in ascending sequence order. */
  readonly events: ReadonlyArray<CloudEventEnvelope>;
  /** Cursor after the transaction; advanced only across a gap-free prefix. */
  readonly cursor: number;
  /** True when a sequence gap was seen: the caller should reconcile the session. */
  readonly gap: boolean;
  readonly highestSeq: number;
}

export interface StoredEvent {
  readonly sessionId: string;
  readonly receivedAt: number;
  readonly event: CloudEventEnvelope;
}

/** A reply that is not in its T3 thread yet, named by the event that starts Claude's turn. */
export interface UnshownReply {
  readonly sessionId: string;
  readonly startSeq: number;
  /** The message of the run that is to show it, once there is one. */
  readonly messageId: string | undefined;
}

export interface CloudStoreOptions {
  readonly path: string;
  readonly now?: () => number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  native_session_id TEXT UNIQUE,
  thread_id TEXT,
  title TEXT,
  model TEXT,
  status TEXT,
  worker_status TEXT,
  environment_id TEXT,
  created_at TEXT,
  updated_at TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT
);
CREATE INDEX IF NOT EXISTS sessions_thread ON sessions(thread_id);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL,
  sequence_num INTEGER NOT NULL,
  event_id TEXT,
  event_type TEXT,
  source TEXT,
  created_at TEXT,
  payload_json TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, sequence_num)
);
CREATE INDEX IF NOT EXISTS events_session_seq ON events(session_id, sequence_num);
CREATE INDEX IF NOT EXISTS events_type_seq ON events(event_type, sequence_num);
CREATE TABLE IF NOT EXISTS archive_requests (
  session_id TEXT PRIMARY KEY,
  action TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shown_prompts (
  session_id TEXT NOT NULL,
  uuid TEXT NOT NULL,
  PRIMARY KEY (session_id, uuid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS unshown_replies (
  session_id TEXT NOT NULL,
  start_seq INTEGER NOT NULL,
  message_id TEXT,
  PRIMARY KEY (session_id, start_seq)
) WITHOUT ROWID;
`;

/**
 * Kiteport's append-only cloud event log (SQLite via node:sqlite).
 * Events are immutable and keyed by (session_id, sequence_num); the per-session cursor advances
 * only after gap-free ingestion, inside the same transaction.
 */
export class CloudStore {
  readonly path: string;
  private readonly db: NodeSqlite.DatabaseSync;
  private readonly now: () => number;
  private closed = false;
  private readonly seenEvents = new Map<string, Set<number>>();
  private readonly sentPrompts = new Set<string>();

  constructor(options: CloudStoreOptions) {
    this.path = options.path;
    this.now = options.now ?? Date.now;
    if (options.path !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(options.path), { recursive: true });
    }
    // The server and the CLI share this file. Without a timeout, one fails when the other writes.
    this.db = new NodeSqlite.DatabaseSync(options.path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private requireOpen(): NodeSqlite.DatabaseSync {
    if (this.closed) throw new Error("CloudStore is closed");
    return this.db;
  }

  private transaction<T>(fn: () => T): T {
    const db = this.requireOpen();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  getKv(key: string): string | undefined {
    const row = this.requireOpen().prepare("SELECT value FROM kv WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setKv(key: string, value: string): void {
    this.requireOpen()
      .prepare(
        "INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  /** Keeps a value that another process saved first. */
  setKvIfAbsent(key: string, value: string): void {
    this.requireOpen()
      .prepare("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO NOTHING")
      .run(key, value);
  }

  deleteKv(key: string): void {
    this.requireOpen().prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  private rowToSession(row: Record<string, unknown>): StoredSession {
    const str = (key: string): string | undefined =>
      typeof row[key] === "string" ? (row[key] as string) : undefined;
    return {
      sessionId: String(row.session_id),
      nativeSessionId: str("native_session_id"),
      threadId: str("thread_id"),
      title: str("title"),
      model: str("model"),
      status: str("status"),
      workerStatus: str("worker_status"),
      environmentId: str("environment_id"),
      createdAt: str("created_at"),
      updatedAt: str("updated_at"),
      lastSeq: Number(row.last_seq ?? 0),
      archived: Number(row.archived ?? 0) === 1,
      metadataJson: str("metadata_json"),
    };
  }

  upsertSession(
    session: CloudSession,
    links: { readonly nativeSessionId?: string; readonly threadId?: string } = {},
  ): void {
    const db = this.requireOpen();
    const existing = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(session.id) as
      | Record<string, unknown>
      | undefined;
    const current = existing === undefined ? undefined : this.rowToSession(existing);
    const metadataJson = JSON.stringify({
      statusBucket: session.statusBucket,
      connectionStatus: session.connectionStatus,
      environmentKind: session.environmentKind,
      sessionUrl: session.sessionUrl,
      tags: session.tags,
      externalMetadata: session.externalMetadata,
      config: session.config,
    });
    const stmt = db.prepare(`
      INSERT INTO sessions(session_id, native_session_id, thread_id, title, model, status, worker_status, environment_id, created_at, updated_at, last_seq, archived, metadata_json)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        native_session_id = COALESCE(excluded.native_session_id, sessions.native_session_id),
        thread_id = COALESCE(excluded.thread_id, sessions.thread_id),
        title = excluded.title,
        model = excluded.model,
        status = excluded.status,
        worker_status = excluded.worker_status,
        environment_id = excluded.environment_id,
        updated_at = excluded.updated_at,
        archived = excluded.archived,
        metadata_json = excluded.metadata_json
    `);
    stmt.run(
      session.id,
      links.nativeSessionId ?? current?.nativeSessionId ?? null,
      links.threadId ?? current?.threadId ?? null,
      session.title ?? null,
      session.config?.model ?? null,
      session.status ?? null,
      session.workerStatus ?? null,
      session.environmentId ?? null,
      session.createdAt ?? null,
      session.updatedAt ?? null,
      // The session API reports `status: "archived"`; `archived_at` is absent from its response.
      session.status === "archived" ||
        (session.raw.archived_at !== undefined && session.raw.archived_at !== null)
        ? 1
        : 0,
      metadataJson,
    );
  }

  getSession(sessionId: string): StoredSession | undefined {
    const row = this.requireOpen()
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : this.rowToSession(row);
  }

  getSessionByNativeId(nativeSessionId: string): StoredSession | undefined {
    const row = this.requireOpen()
      .prepare("SELECT * FROM sessions WHERE native_session_id = ?")
      .get(nativeSessionId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : this.rowToSession(row);
  }

  getSessionByThreadId(threadId: string): StoredSession | undefined {
    const row = this.requireOpen()
      .prepare("SELECT * FROM sessions WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(threadId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : this.rowToSession(row);
  }

  /** Every cloud session a thread has used, newest first. */
  listSessionsByThreadId(threadId: string): ReadonlyArray<StoredSession> {
    const rows = this.requireOpen()
      .prepare("SELECT * FROM sessions WHERE thread_id = ? ORDER BY updated_at DESC")
      .all(threadId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToSession(row));
  }

  setArchived(sessionId: string, archived: boolean): void {
    this.requireOpen()
      .prepare("UPDATE sessions SET archived = ? WHERE session_id = ?")
      .run(archived ? 1 : 0, sessionId);
  }

  setArchiveRequest(sessionId: string, action: ArchiveRequest): void {
    this.requireOpen()
      .prepare(
        "INSERT INTO archive_requests(session_id, action) VALUES(?, ?) ON CONFLICT(session_id) DO UPDATE SET action = excluded.action",
      )
      .run(sessionId, action);
  }

  getArchiveRequest(sessionId: string): ArchiveRequest | undefined {
    const row = this.requireOpen()
      .prepare("SELECT action FROM archive_requests WHERE session_id = ?")
      .get(sessionId) as { action: ArchiveRequest } | undefined;
    return row?.action;
  }

  /** Session ids with an archive or unarchive that Claude has not confirmed yet. */
  listArchiveRequests(): ReadonlyArray<string> {
    const rows = this.requireOpen()
      .prepare("SELECT session_id FROM archive_requests ORDER BY rowid")
      .all() as Array<{ session_id: string }>;
    return rows.map((row) => row.session_id);
  }

  clearArchiveRequest(sessionId: string): void {
    this.requireOpen().prepare("DELETE FROM archive_requests WHERE session_id = ?").run(sessionId);
  }

  /** Remember a prompt that T3 sent or imported, so its event is not shown as a new message. */
  markPromptShown(sessionId: string, uuid: string): void {
    this.requireOpen()
      .prepare("INSERT OR IGNORE INTO shown_prompts(session_id, uuid) VALUES(?, ?)")
      .run(sessionId, uuid);
  }

  /** Remember a prompt before T3 sends it. Its reply is not tracked, because its run shows that. */
  markPromptSent(sessionId: string, uuid: string): void {
    this.sentPrompts.add(uuid);
    this.markPromptShown(sessionId, uuid);
  }

  isPromptShown(sessionId: string, uuid: string): boolean {
    return (
      this.requireOpen()
        .prepare("SELECT 1 AS ok FROM shown_prompts WHERE session_id = ? AND uuid = ?")
        .get(sessionId, uuid) !== undefined
    );
  }

  /** Replies to anything but T3's own prompts that are still to be shown, oldest first per session. */
  listUnshownReplies(): ReadonlyArray<UnshownReply> {
    const rows = this.requireOpen()
      .prepare(
        "SELECT session_id, start_seq, message_id FROM unshown_replies ORDER BY session_id, start_seq",
      )
      .all() as Array<{ session_id: string; start_seq: number; message_id: string | null }>;
    return rows.map((row) => ({
      sessionId: row.session_id,
      startSeq: Number(row.start_seq),
      messageId: row.message_id ?? undefined,
    }));
  }

  /** Remember which run is to show a reply. */
  setReplyMessage(
    { sessionId, startSeq }: Pick<UnshownReply, "sessionId" | "startSeq">,
    messageId: string,
  ): void {
    this.requireOpen()
      .prepare("UPDATE unshown_replies SET message_id = ? WHERE session_id = ? AND start_seq = ?")
      .run(messageId, sessionId, startSeq);
  }

  markReplyShown({ sessionId, startSeq }: Pick<UnshownReply, "sessionId" | "startSeq">): void {
    this.requireOpen()
      .prepare("DELETE FROM unshown_replies WHERE session_id = ? AND start_seq = ?")
      .run(sessionId, startSeq);
  }

  listSessions(): ReadonlyArray<StoredSession> {
    const rows = this.requireOpen()
      .prepare("SELECT * FROM sessions ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToSession(row));
  }

  linkSession(nativeSessionId: string, cloudSessionId: string, threadId?: string): void {
    const db = this.requireOpen();
    const existing = db
      .prepare("SELECT session_id FROM sessions WHERE session_id = ?")
      .get(cloudSessionId) as { session_id: string } | undefined;
    if (existing === undefined) {
      db.prepare(
        "INSERT INTO sessions(session_id, native_session_id, thread_id) VALUES(?, ?, ?)",
      ).run(cloudSessionId, nativeSessionId, threadId ?? null);
    } else {
      db.prepare(
        "UPDATE sessions SET native_session_id = ?, thread_id = COALESCE(?, thread_id) WHERE session_id = ?",
      ).run(nativeSessionId, threadId ?? null, cloudSessionId);
    }
  }

  setThreadId(cloudSessionId: string, threadId: string): void {
    this.requireOpen()
      .prepare("UPDATE sessions SET thread_id = ? WHERE session_id = ?")
      .run(threadId, cloudSessionId);
  }

  getCursor(sessionId: string): number {
    return this.getSession(sessionId)?.lastSeq ?? 0;
  }

  /**
   * Append events and advance the cursor across the gap-free prefix. Everything happens in one
   * transaction: a crash can neither lose events nor skip a sequence number. A new reply that T3
   * did not ask for counts as unshown from here on.
   */
  ingestEvents(sessionId: string, incoming: ReadonlyArray<CloudEventEnvelope>): IngestResult {
    const db = this.requireOpen();
    const sorted = [...incoming]
      .map((event) => ({ event, seq: Number(event.sequenceNum) }))
      .filter((entry) => Number.isFinite(entry.seq) && entry.seq > 0)
      .toSorted((left, right) => left.seq - right.seq);

    return this.transaction(() => {
      const row = db
        .prepare("SELECT last_seq FROM sessions WHERE session_id = ?")
        .get(sessionId) as { last_seq: number } | undefined;
      const previousCursor = row === undefined ? 0 : Number(row.last_seq);
      if (row === undefined) {
        db.prepare("INSERT INTO sessions(session_id, last_seq) VALUES(?, 0)").run(sessionId);
      }
      let seen = this.seenEvents.get(sessionId);
      if (seen === undefined) {
        seen = new Set<number>();
        this.seenEvents.set(sessionId, seen);
      }
      const insert = db.prepare(
        `INSERT OR IGNORE INTO events(session_id, sequence_num, event_id, event_type, source, created_at, payload_json, received_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertUnshown = db.prepare(
        "INSERT OR IGNORE INTO unshown_replies(session_id, start_seq) VALUES(?, ?)",
      );
      const added: CloudEventEnvelope[] = [];
      let gap = false;
      let expectedForGapCheck = previousCursor + 1;
      const now = this.now();
      for (const { event, seq } of sorted) {
        if (!seen.has(seq)) {
          seen.add(seq);
          added.push(event);
        }
        if (seq > expectedForGapCheck) gap = true;
        if (seq >= expectedForGapCheck) expectedForGapCheck = seq + 1;
        const stored = insert.run(
          sessionId,
          seq,
          event.eventId,
          event.eventType,
          event.source ?? null,
          event.createdAt ?? null,
          JSON.stringify(event.payload),
          now,
        );
        if (
          stored.changes > 0 &&
          startsTurn(event) &&
          !answeredPromptUuids(event).some((uuid) => this.sentPrompts.has(uuid))
        ) {
          insertUnshown.run(sessionId, seq);
        }
      }
      // Advance the cursor across contiguous stored rows only.
      let cursor = previousCursor;
      const hasSeq = db.prepare(
        "SELECT 1 AS ok FROM events WHERE session_id = ? AND sequence_num = ?",
      );
      while (hasSeq.get(sessionId, cursor + 1) !== undefined) cursor += 1;
      if (cursor !== previousCursor) {
        db.prepare("UPDATE sessions SET last_seq = ? WHERE session_id = ?").run(cursor, sessionId);
      }
      const highestSeq = sorted.length > 0 ? sorted[sorted.length - 1]!.seq : previousCursor;
      return { added, events: sorted.map((entry) => entry.event), cursor, gap, highestSeq };
    });
  }

  private rowToEvent(row: Record<string, unknown>): CloudEventEnvelope {
    const seq = Number(row.sequence_num);
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    return {
      eventId: String(row.event_id ?? seq),
      eventType: String(row.event_type ?? "unknown"),
      sequenceNum: String(seq),
      ...(typeof row.source === "string" ? { source: row.source } : {}),
      ...(typeof row.created_at === "string" ? { createdAt: row.created_at } : {}),
      payload,
      raw: {},
    } satisfies CloudEventEnvelope;
  }

  getEvents(sessionId: string, afterSeq = 0): ReadonlyArray<CloudEventEnvelope> {
    const rows = this.requireOpen()
      .prepare(
        "SELECT * FROM events WHERE session_id = ? AND sequence_num > ? ORDER BY sequence_num ASC",
      )
      .all(sessionId, afterSeq) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToEvent(row));
  }

  /** Newest stored events of one type across sessions, used to seed the usage-limit cache. */
  getRecentEventsByType(eventType: string, limit = 20): ReadonlyArray<CloudEventEnvelope> {
    const rows = this.requireOpen()
      .prepare(
        "SELECT * FROM events WHERE event_type = ? ORDER BY received_at DESC, sequence_num DESC LIMIT ?",
      )
      .all(eventType, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToEvent(row));
  }

  /** Every stored event of one type, each session's in sequence order. */
  listEventsByType(eventType: string): ReadonlyArray<StoredEvent> {
    const rows = this.requireOpen()
      .prepare("SELECT * FROM events WHERE event_type = ? ORDER BY sequence_num ASC")
      .all(eventType) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      receivedAt: Number(row.received_at),
      event: this.rowToEvent(row),
    }));
  }

  eventCount(sessionId: string): number {
    const row = this.requireOpen()
      .prepare("SELECT COUNT(*) AS count FROM events WHERE session_id = ?")
      .get(sessionId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }
}
