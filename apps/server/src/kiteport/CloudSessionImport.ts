import {
  CommandId,
  EventId,
  ThreadId,
  TurnItemId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  CloudSessionImportError,
  promptFromEvent,
  type CloudEventEnvelope,
  type CloudTranscriptEntry,
} from "@kiteport/claude-cloud";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ensureCloudTranscript } from "./CloudQueryRunner.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";

const IMPORT_EVENT_PREFIX = "cloud-session-import:v1";
const CLOUD_DRIVER = ProviderDriverKind.make("claudeAgent");
const CLOUD_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

export interface ImportCloudSessionInput {
  readonly runtime: CloudRuntime;
  readonly projectId: ProjectId;
  readonly cloudSessionId: string;
  readonly title?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}

export interface ImportCloudSessionResult {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly cloudSessionId: string;
  readonly title: string;
  readonly created: boolean;
  readonly transcriptEntries: number;
}

const failure = (code: "invalid_request" | "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });

const messageFor = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const validDateTime = (value: string | undefined, fallback: DateTime.Utc): DateTime.Utc => {
  if (value === undefined || value.trim().length === 0) return fallback;
  return Option.getOrElse(DateTime.make(value), () => fallback);
};

const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

const isThreadNotFound = (cause: unknown): boolean => isProjectionStoreThreadNotFoundError(cause);

/**
 * Build the run-less T3 events for an imported cloud session. Messages use the shared
 * imported-history shape; tool calls become run-less dynamic_tool or command_execution items.
 */
export function buildImportedCloudTranscriptEvents(input: {
  readonly threadId: ThreadId;
  readonly transcript: ReadonlyArray<CloudTranscriptEntry>;
  readonly fallbackTime: DateTime.Utc;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const events: Array<OrchestrationV2DomainEvent> = [];
  for (const [index, entry] of input.transcript.entries()) {
    const suffix = String(index).padStart(6, "0");
    const at = validDateTime(entry.createdAt, input.fallbackTime);
    if (entry.type === "user" || entry.type === "assistant" || entry.type === "reasoning") {
      events.push(
        ...ImportedHistory.importedMessageEvents({
          prefix: IMPORT_EVENT_PREFIX,
          threadId: input.threadId,
          index,
          message: {
            role: entry.type,
            text: entry.text,
            createdAt: DateTime.formatIso(at),
          },
        }),
      );
      continue;
    }
    const turnItemId = TurnItemId.make(
      `${IMPORT_EVENT_PREFIX}:turn-item:${input.threadId}:${suffix}`,
    );
    const completedAt = validDateTime(entry.completedAt ?? entry.createdAt, at);
    const normalizedToolName = entry.toolName.toLowerCase().replaceAll(/[\s_-]/g, "");
    const isCommand = normalizedToolName === "bash" || normalizedToolName === "powershell";
    const toolInput =
      entry.input !== null && typeof entry.input === "object" && !Array.isArray(entry.input)
        ? (entry.input as Record<string, unknown>)
        : undefined;
    const commandText =
      (typeof toolInput?.command === "string" && toolInput.command.trim().length > 0
        ? toolInput.command
        : undefined) ??
      (typeof toolInput?.cmd === "string" && toolInput.cmd.trim().length > 0
        ? toolInput.cmd
        : undefined) ??
      (typeof toolInput?.script === "string" && toolInput.script.trim().length > 0
        ? toolInput.script
        : undefined) ??
      `${entry.toolName}: ${JSON.stringify(entry.input ?? null)}`;
    const common = {
      id: turnItemId,
      threadId: input.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: entry.isError ? ("failed" as const) : ("completed" as const),
      title: entry.toolName,
      startedAt: at,
      completedAt,
      updatedAt: completedAt,
    };
    const turnItem: OrchestrationV2TurnItem = isCommand
      ? {
          ...common,
          type: "command_execution",
          input: commandText,
          ...(entry.output === undefined ? {} : { output: entry.output }),
          ...(entry.isError ? { outputIndicatesFailure: true } : {}),
        }
      : {
          ...common,
          type: "dynamic_tool",
          toolName: entry.toolName,
          input: entry.input ?? null,
          ...(entry.output === undefined ? {} : { output: entry.output }),
        };
    events.push({
      id: EventId.make(turnItemId),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: completedAt,
      payload: turnItem,
    });
  }
  return events;
}

interface SessionHistory {
  readonly events: ReadonlyArray<CloudEventEnvelope>;
  readonly transcript: ReadonlyArray<CloudTranscriptEntry>;
}

interface LoadedThreadRecords {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly deleted: boolean;
}

/** Two imports of one session at once would both try to create its thread. */
const importPermit = Semaphore.makeUnsafe(1);

/**
 * Import a Claude Code cloud session as a T3 thread with its transcript. The cloud session id
 * is linked to the thread in the CloudStore so the next turn continues the same cloud session.
 * Re-importing the same session returns the existing thread and writes nothing.
 */
export const importCloudSession = Effect.fn("kiteport.CloudSessionImport.importCloudSession")(
  function* (input: ImportCloudSessionInput) {
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const imports = yield* ThreadImportService.ThreadImportService;
    const random = yield* SecureRandom.SecureRandom;

    const projectOption = yield* projects
      .getById(input.projectId)
      .pipe(
        Effect.mapError((cause) =>
          failure(
            "orchestration_error",
            `Could not read project ${input.projectId}: ${messageFor(cause)}`,
          ),
        ),
      );
    const project = Option.getOrUndefined(projectOption);
    if (project === undefined) {
      return yield* failure("invalid_request", `Project '${input.projectId}' was not found.`);
    }

    const { runtime } = input;
    const validated = yield* Effect.tryPromise({
      try: () => runtime.client.getSessionForImport(input.cloudSessionId),
      catch: (cause) =>
        cause instanceof CloudSessionImportError
          ? failure("invalid_request", cause.message)
          : failure("orchestration_error", messageFor(cause)),
    });
    const cloudSessionId = validated.sessionId;
    const session = validated.session;
    const stored = runtime.store.getSession(cloudSessionId);
    const title = input.title?.trim() || session.title?.trim() || "Imported cloud session";
    const model = session.config?.model?.trim() || runtime.config.defaultModel;
    const fallbackTime = validDateTime(
      session.updatedAt ?? session.createdAt,
      DateTime.nowUnsafe(),
    );

    const readThread = Effect.fn("kiteport.CloudSessionImport.readThread")(function* (
      threadId: ThreadId,
    ) {
      const result = yield* threads
        .getThreadRecords(threadId, ["runs", "providerThreads"])
        .pipe(Effect.result);
      if (Result.isFailure(result)) {
        if (
          result.failure._tag === "OrchestratorProjectionError" &&
          isThreadNotFound(result.failure.cause)
        ) {
          return null;
        }
        return yield* failure("orchestration_error", messageFor(result.failure));
      }
      const records = result.success;
      return {
        thread: records.thread,
        runs: records.runs,
        providerThreads: records.providerThreads,
        deleted: records.thread.deletedAt !== null,
      } satisfies LoadedThreadRecords;
    });

    let existingThreadId =
      stored?.threadId === undefined || stored.threadId.length === 0
        ? undefined
        : ThreadId.make(stored.threadId);
    let existing = existingThreadId === undefined ? null : yield* readThread(existingThreadId);
    // Deleted threads keep their ids, so each import after a delete takes the next fixed id. Fixed
    // ids let a retry find a thread whose import stopped before the store linked it.
    const importThreadId = `import:${CLOUD_INSTANCE_ID}:${cloudSessionId}`;
    let newThreadId = ThreadId.make(importThreadId);
    for (let attempt = 2; existing === null || existing.deleted; attempt += 1) {
      existingThreadId = newThreadId;
      existing = yield* readThread(newThreadId);
      if (existing === null) break;
      newThreadId = ThreadId.make(`${importThreadId}:${attempt}`);
    }

    const linkSession = (threadId: ThreadId, nativeSessionId: string) =>
      Effect.promise(async () => {
        await runtime.archiver.linkThread(cloudSessionId, threadId, () =>
          runtime.store.linkSession(nativeSessionId, cloudSessionId, threadId),
        );
        ensureCloudTranscript(runtime.config.homeDir, nativeSessionId);
      });

    const writeHistory = Effect.fn("kiteport.CloudSessionImport.writeHistory")(function* (
      threadId: ThreadId,
      { events, transcript }: SessionHistory,
      nativeSessionId: string,
    ) {
      const historyEvents = buildImportedCloudTranscriptEvents({
        threadId,
        transcript,
        fallbackTime,
      });
      const written = yield* imports
        .writeImportedHistory({ threadId, events: historyEvents })
        .pipe(Effect.mapError((cause) => failure("orchestration_error", messageFor(cause))));
      // A prompt Claude has not answered yet is in the history already.
      for (const event of events) {
        const prompt = promptFromEvent(event);
        if (prompt !== undefined) runtime.store.markPromptShown(cloudSessionId, prompt.uuid);
      }
      for (const reply of runtime.store.listUnshownReplies()) {
        if (reply.sessionId === cloudSessionId) runtime.store.markReplyShown(reply);
      }
      yield* linkSession(threadId, nativeSessionId);
      return written ? transcript.length : 0;
    });

    if (existing !== null && existingThreadId !== undefined) {
      const nativeThreadId =
        existing.providerThreads.find(
          (providerThread) => providerThread.nativeThreadRef?.nativeId != null,
        )?.nativeThreadRef?.nativeId ?? undefined;
      const hasHistory = existing.thread.historyOrigin === "v1_import" || existing.runs.length > 0;
      if (hasHistory) {
        yield* linkSession(
          existingThreadId,
          nativeThreadId ?? stored?.nativeSessionId ?? (yield* random.uuidV4()),
        );
        return {
          threadId: existingThreadId,
          projectId: input.projectId,
          cloudSessionId,
          title: existing.thread.title,
          created: false,
          transcriptEntries: 0,
        } satisfies ImportCloudSessionResult;
      }
      const history = yield* Effect.tryPromise({
        try: () => runtime.client.readSessionHistory(cloudSessionId),
        catch: (cause) => failure("orchestration_error", messageFor(cause)),
      });
      const nativeSessionId =
        nativeThreadId ??
        stored?.nativeSessionId ??
        history.nativeSessionId ??
        (yield* random.uuidV4());
      const entries = yield* writeHistory(existingThreadId, history, nativeSessionId);
      return {
        threadId: existingThreadId,
        projectId: input.projectId,
        cloudSessionId,
        title: existing.thread.title,
        created: false,
        transcriptEntries: entries,
      } satisfies ImportCloudSessionResult;
    }

    const history = yield* Effect.tryPromise({
      try: () => runtime.client.readSessionHistory(cloudSessionId),
      catch: (cause) => failure("orchestration_error", messageFor(cause)),
    });
    const nativeSessionId =
      stored?.nativeSessionId ?? history.nativeSessionId ?? (yield* random.uuidV4());
    const commandId = CommandId.make(yield* random.uuidV4());
    const launched = yield* launches
      .launch({
        commandId,
        threadId: newThreadId,
        projectId: input.projectId,
        title,
        modelSelection: { instanceId: CLOUD_INSTANCE_ID, model },
        runtimeMode: input.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: input.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceStrategy: { type: "root" },
        importedNativeThread: {
          ref: { driver: CLOUD_DRIVER, nativeId: nativeSessionId, strength: "strong" },
        },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.mapError((cause) => failure("orchestration_error", messageFor(cause))));
    const entries = yield* writeHistory(launched.threadId, history, nativeSessionId);
    return {
      threadId: launched.threadId,
      projectId: input.projectId,
      cloudSessionId,
      title,
      created: true,
      transcriptEntries: entries,
    } satisfies ImportCloudSessionResult;
  },
  importPermit.withPermit,
);
