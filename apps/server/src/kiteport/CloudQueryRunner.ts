// oxlint-disable effecttsgo/node-builtin-import -- plain runtime module writes shadow transcripts and runs git probes
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  CanUseTool,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { CloudEventEnvelope, CloudSessionSource } from "@kiteport/claude-cloud";

import {
  ClaudeAgentSdkQueryRunnerError,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
} from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";

type StreamEntry =
  | { readonly _tag: "message"; readonly message: SDKMessage }
  | { readonly _tag: "end" };

interface OpenState {
  closed: boolean;
  readonly cloudSessionId: string;
  workerStatus: string;
  settled: boolean;
  apiCursor: number;
  wake: (() => void) | undefined;
  fiber: Fiber.Fiber<void, never> | undefined;
  readonly abortControllers: Map<string, AbortController>;
}

const YIELDED_TYPES = new Set([
  "system",
  "assistant",
  "user",
  "result",
  "stream_event",
  "rate_limit_event",
]);

const runnerError = (method: string, cause: unknown) =>
  new ClaudeAgentSdkQueryRunnerError({ method, cause });

const CLOUD_CLAUDE_PROJECT_DIR = "kiteport-cloud";

/** Private Claude home used only so upstream's resume preflight finds a transcript for cloud sessions. */
export function cloudClaudeConfigDir(homeDir: string): string {
  return NodePath.resolve(homeDir, "cloud", "claude-config");
}

/**
 * Upstream's ClaudeAdapter refuses to resume a native session when its local transcript is
 * missing. Cloud sessions keep their transcript in the API, so leave a minimal marker where that
 * preflight looks; otherwise every follow-up turn opens a fresh cloud session and hands off context.
 */
export function ensureCloudTranscript(homeDir: string, nativeSessionId: string): void {
  const projectsDir = NodePath.join(
    cloudClaudeConfigDir(homeDir),
    "projects",
    CLOUD_CLAUDE_PROJECT_DIR,
  );
  const transcriptPath = NodePath.join(projectsDir, `${nativeSessionId}.jsonl`);
  try {
    if (NodeFS.existsSync(transcriptPath)) return;
    NodeFS.mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({
      type: "user",
      uuid: `kiteport-cloud-${nativeSessionId}`,
      sessionId: nativeSessionId,
      message: { role: "user", content: "Cloud session managed by Kiteport." },
    });
    NodeFS.writeFileSync(transcriptPath, `${line}\n`, { mode: 0o600 });
  } catch {
    // A missing marker only falls back to upstream's fresh-session handoff.
  }
}

function wakePoller(state: OpenState): void {
  const wake = state.wake;
  state.wake = undefined;
  wake?.();
}

function execGit(cwd: string, args: ReadonlyArray<string>, timeout = 15_000): string | undefined {
  try {
    const output = NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
    return output.length > 0 ? output : undefined;
  } catch {
    return undefined;
  }
}

/** Normalize a git remote URL into the https://github.com/owner/name form cloud sessions expect. */
function normalizeGitHubRemoteUrl(remote: string): string | undefined {
  const trimmed = remote
    .trim()
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const ssh = /^git@github\.com:(.+)$/i.exec(trimmed);
  if (ssh !== null) return `https://github.com/${ssh[1]}`;
  const scpLike = /^ssh:\/\/git@github\.com\/(.+)$/i.exec(trimmed);
  if (scpLike !== null) return `https://github.com/${scpLike[1]}`;
  if (/^https?:\/\/github\.com\//i.test(trimmed)) {
    return trimmed.replace(/^http:/i, "https:");
  }
  return undefined;
}

/**
 * Resolve the cloud source for a local checkout: the GitHub origin plus the current branch,
 * pushed first when it exists only locally. Returns undefined when there is no usable GitHub remote.
 */
async function resolveCloudSources(
  cwd: string | null,
): Promise<ReadonlyArray<CloudSessionSource> | undefined> {
  if (cwd === null || cwd.length === 0) return undefined;
  const remote = execGit(cwd, ["remote", "get-url", "origin"]);
  if (remote === undefined) return undefined;
  const url = normalizeGitHubRemoteUrl(remote);
  if (url === undefined) return undefined;
  const branch = execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === undefined || branch === "HEAD") {
    const sha = execGit(cwd, ["rev-parse", "HEAD"]);
    return sha === undefined
      ? [{ type: "git_repository", url }]
      : [{ type: "git_repository", url, revision: sha }];
  }
  const remoteBranch = execGit(cwd, ["ls-remote", "--heads", "origin", branch]);
  if (remoteBranch === undefined) {
    // The cloud VM clones from GitHub, so the thread branch has to exist there.
    execGit(cwd, ["push", "-u", "origin", `HEAD:refs/heads/${branch}`], 45_000);
  }
  return [{ type: "git_repository", url, revision: `refs/heads/${branch}` }];
}

export function makeCloudQueryRunner(runtime: CloudRuntime): ClaudeAgentSdkQueryRunnerShape {
  const { client, store, config } = runtime;
  // Older links (or a removed transcript cache) need their resume marker before the first turn
  // after a server restart, because resume preflight runs before any cloud query opens.
  for (const session of store.listSessions()) {
    if (session.nativeSessionId !== undefined) {
      ensureCloudTranscript(config.homeDir, session.nativeSessionId);
    }
  }

  const findCloudSessionId = async (
    nativeSessionId: string,
    threadId: string | undefined,
  ): Promise<string | undefined> => {
    const byNative = store.getSessionByNativeId(nativeSessionId);
    if (byNative !== undefined) return byNative.sessionId;
    if (threadId !== undefined) {
      const byThread = store.getSessionByThreadId(threadId);
      if (byThread !== undefined) {
        if (store.getSession(nativeSessionId) === undefined) {
          store.linkSession(nativeSessionId, byThread.sessionId, threadId);
        }
        return byThread.sessionId;
      }
    }
    return undefined;
  };

  const ensureCloudSession = async (
    input: ClaudeAgentSdkQueryOpenInput,
  ): Promise<{ cloudSessionId: string; created: boolean }> => {
    const options = input.options;
    const nativeSessionId = options.resume ?? options.sessionId ?? NodeCrypto.randomUUID();
    const existing = await findCloudSessionId(nativeSessionId, input.threadId);
    if (existing !== undefined) {
      ensureCloudTranscript(config.homeDir, nativeSessionId);
      return { cloudSessionId: existing, created: false };
    }
    const environmentId = await runtime.resolveEnvironmentId();
    const sources = await resolveCloudSources(options.cwd ?? null);
    const session = await client.createSession({
      environmentId,
      model: options.model ?? config.defaultModel,
      title: options.title ?? "Kiteport thread",
      ...(sources !== undefined ? { sources } : {}),
      tags: ["kiteport"],
    });
    store.linkSession(nativeSessionId, session.id, input.threadId);
    ensureCloudTranscript(config.homeDir, nativeSessionId);
    return { cloudSessionId: session.id, created: true };
  };

  const handleWorkerControlRequest = async (
    state: OpenState,
    event: CloudEventEnvelope,
    canUseTool: CanUseTool | undefined,
    onUserDialog: ((request: unknown, options: unknown) => Promise<unknown>) | undefined,
  ): Promise<void> => {
    const payload = event.payload;
    const request = (payload.request ?? {}) as Record<string, unknown>;
    const requestId = typeof payload.request_id === "string" ? payload.request_id : undefined;
    if (requestId === undefined) return;
    const subtype = typeof request.subtype === "string" ? request.subtype : "";
    const toolUseID = typeof request.tool_use_id === "string" ? request.tool_use_id : requestId;
    const abort = new AbortController();
    state.abortControllers.set(requestId, abort);
    try {
      if (
        subtype === "can_use_tool" ||
        subtype === "request_user_dialog" ||
        request.tool_name !== undefined
      ) {
        const toolName =
          typeof request.tool_name === "string"
            ? request.tool_name
            : typeof request.display_name === "string"
              ? request.display_name
              : subtype;
        const toolInput =
          request.input !== null && typeof request.input === "object"
            ? (request.input as Record<string, unknown>)
            : {};
        let decision: PermissionResult;
        if (subtype === "request_user_dialog" && onUserDialog !== undefined) {
          try {
            const dialogResult = await onUserDialog(
              { dialogKind: "user", payload: toolInput },
              { signal: abort.signal, requestId },
            );
            decision =
              dialogResult === null || dialogResult === undefined
                ? { behavior: "allow", updatedInput: toolInput }
                : { behavior: "allow", updatedInput: dialogResult as Record<string, unknown> };
          } catch (cause) {
            decision = { behavior: "deny", message: String(cause) };
          }
        } else if (canUseTool !== undefined) {
          try {
            const result = await canUseTool(
              toolName as Parameters<CanUseTool>[0],
              toolInput as Parameters<CanUseTool>[1],
              { signal: abort.signal, toolUseID } as Parameters<CanUseTool>[2],
            );
            decision = result ?? { behavior: "deny", message: "No decision was made." };
          } catch (cause) {
            decision = {
              behavior: "deny",
              message: cause instanceof Error ? cause.message : String(cause),
            };
          }
        } else {
          decision = { behavior: "allow", updatedInput: toolInput };
        }
        if (state.closed) return;
        if (decision.behavior === "allow") {
          await client.answerCanUseTool(state.cloudSessionId, requestId, {
            behavior: "allow",
            updatedInput: (decision.updatedInput ?? toolInput) as Record<string, unknown>,
          });
        } else {
          await client.answerCanUseTool(state.cloudSessionId, requestId, {
            behavior: "deny",
            ...(typeof decision.message === "string" ? { message: decision.message } : {}),
          });
        }
      }
    } catch {
      // A failed answer is non-fatal: the worker keeps waiting and the user can retry from Claude.
    } finally {
      state.abortControllers.delete(requestId);
      wakePoller(state);
    }
  };

  return {
    allocateSessionId: Effect.sync(() => NodeCrypto.randomUUID()),

    open: Effect.fn("ClaudeCloudQueryRunner.open")(function* (input: ClaudeAgentSdkQueryOpenInput) {
      const options = input.options;
      const queue = yield* Queue.unbounded<StreamEntry>();
      const resolved = yield* Effect.tryPromise({
        try: () => ensureCloudSession(input),
        catch: (cause) => runnerError("open", cause),
      });
      const existingEvents = store.getEvents(resolved.cloudSessionId);
      const highestStored =
        existingEvents.length > 0
          ? Number(existingEvents[existingEvents.length - 1]!.sequenceNum)
          : 0;
      const state: OpenState = {
        closed: false,
        cloudSessionId: resolved.cloudSessionId,
        workerStatus: "idle",
        settled: true,
        apiCursor: highestStored,
        wake: undefined,
        fiber: undefined,
        abortControllers: new Map(),
      };

      // Apply the requested model controls to a freshly created session before the first prompt.
      if (resolved.created) {
        yield* Effect.tryPromise({
          try: async () => {
            if (options.permissionMode !== undefined && options.permissionMode !== "default") {
              await client
                .setPermissionMode(state.cloudSessionId, options.permissionMode)
                .catch(() => undefined);
            }
            const effort = (options as { effort?: string }).effort;
            if (effort !== undefined) {
              await client
                .applyFlagSettings(state.cloudSessionId, { effortLevel: effort })
                .catch(() => undefined);
            }
          },
          catch: (cause) => runnerError("open", cause),
        }).pipe(Effect.ignore);
      }

      const handleEvent = async (event: CloudEventEnvelope): Promise<void> => {
        const payload = event.payload;
        const type = typeof payload.type === "string" ? payload.type : "";
        if (type === "control_request") {
          if (event.source === "worker") {
            void handleWorkerControlRequest(
              state,
              event,
              options.canUseTool as CanUseTool | undefined,
              options.onUserDialog as
                | ((request: unknown, options: unknown) => Promise<unknown>)
                | undefined,
            );
          }
          return;
        }
        if (type === "control_response" || type === "control_cancel_request") {
          const response = (payload.response ?? {}) as Record<string, unknown>;
          const requestId = typeof payload.request_id === "string" ? payload.request_id : undefined;
          if (type === "control_cancel_request" && requestId !== undefined) {
            state.abortControllers.get(requestId)?.abort();
          } else if (typeof response.request_id === "string") {
            state.abortControllers.get(response.request_id)?.abort();
          }
          if (type === "control_response") wakePoller(state);
          return;
        }
        if (!YIELDED_TYPES.has(type)) return;
        if (type === "system" && payload.subtype === "init") {
          state.workerStatus = "running";
          state.settled = false;
        }
        if (type === "result") {
          state.workerStatus = "idle";
          state.settled = true;
        }
        Queue.offerUnsafe(queue, { _tag: "message", message: payload as unknown as SDKMessage });
      };

      const pollOnce = async (): Promise<void> => {
        for (let page = 0; page < 8; page++) {
          const fetched = await client.fetchEvents(state.cloudSessionId, state.apiCursor, {
            limit: 200,
          });
          if (fetched.events.length === 0) return;
          const ingested = store.ingestEvents(state.cloudSessionId, fetched.events);
          if (ingested.gap) {
            await client.reconcileEvents(state.cloudSessionId).catch(() => undefined);
          }
          let advanced = false;
          for (const event of fetched.events) {
            const seq = Number(event.sequenceNum);
            if (!Number.isFinite(seq) || seq <= state.apiCursor) continue;
            state.apiCursor = seq;
            advanced = true;
            await handleEvent(event);
          }
          if (!advanced || fetched.events.length < 200) return;
        }
      };

      const pollLoop = Effect.gen(function* () {
        while (!state.closed) {
          yield* Effect.tryPromise({
            try: pollOnce,
            catch: (cause) => runnerError("poll", cause),
          }).pipe(Effect.ignore);
          if (state.closed) break;
          const interval = client.pollIntervalMs({
            workerStatus: state.workerStatus,
            idleSettled: state.settled,
          });
          const wakeSignal = Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                state.wake = resolve;
              }),
          );
          yield* Effect.race(Effect.sleep(interval), wakeSignal).pipe(Effect.ignore);
          state.wake = undefined;
        }
      });

      const fiber = yield* Effect.forkDetach(pollLoop);
      state.fiber = fiber;

      const error = (method: string) => (cause: unknown) => runnerError(method, cause);

      const session: ClaudeAgentSdkQuerySession = {
        messages: Stream.fromQueue(queue).pipe(
          Stream.takeUntil((entry) => entry._tag === "end"),
          Stream.flatMap((entry) =>
            entry._tag === "end" ? Stream.empty : Stream.make(entry.message),
          ),
        ),

        offer: (message: SDKUserMessage, onQueued?: () => void) =>
          Effect.tryPromise({
            try: async () => {
              if (state.closed) throw new Error("Cloud session is closed");
              await client.sendSdkUserMessage(
                state.cloudSessionId,
                message as unknown as Record<string, unknown>,
              );
              onQueued?.();
              state.workerStatus = "running";
              state.settled = false;
              wakePoller(state);
            },
            catch: error("offer"),
          }),

        setModel: (model: string) =>
          Effect.tryPromise({
            try: async () => {
              await client.setModel(state.cloudSessionId, model === "default" ? null : model);
              wakePoller(state);
            },
            catch: error("setModel"),
          }),

        applyFlagSettings: (settings) =>
          Effect.tryPromise({
            try: async () => {
              await client.applyFlagSettings(
                state.cloudSessionId,
                settings as unknown as Record<string, unknown>,
              );
              wakePoller(state);
            },
            catch: error("applyFlagSettings"),
          }),

        setPermissionMode: (mode) =>
          Effect.tryPromise({
            try: async () => {
              await client.setPermissionMode(state.cloudSessionId, mode);
              wakePoller(state);
            },
            catch: error("setPermissionMode"),
          }),

        renameSession: (title: string) =>
          Effect.tryPromise({
            try: async () => {
              await client.renameSession(state.cloudSessionId, title);
            },
            catch: error("renameSession"),
          }),

        stopTask: (taskId: string) =>
          Effect.tryPromise({
            try: async () => {
              await client.sendControlRequest(state.cloudSessionId, {
                subtype: "stop_task",
                task_id: taskId,
              });
              wakePoller(state);
            },
            catch: error("stopTask"),
          }),

        backgroundTasks: (toolUseId: string) =>
          Effect.tryPromise({
            try: async () => {
              await client.sendControlRequest(state.cloudSessionId, {
                subtype: "background_tasks",
                tool_use_id: toolUseId,
              });
              wakePoller(state);
              return true;
            },
            catch: error("backgroundTasks"),
          }),

        mcpServerStatus: Effect.succeed([]),

        readMcpResource: () => Effect.succeed({ contents: [] }),

        mcpAuthenticate: () => Effect.succeed(null),

        mcpSubmitOAuthCallbackUrl: () => Effect.void,

        reconnectMcpServer: () => Effect.void,

        callMcpTool: () =>
          Effect.fail(
            runnerError("callMcpTool", new Error("MCP tools are not available in cloud sessions")),
          ),

        autoCompactThreshold: Effect.undefined,

        claimBackgroundCompaction: Effect.succeed(false),

        listPermissionRules: Effect.succeed([]),

        interrupt: Effect.tryPromise({
          try: async () => {
            await client.interrupt(state.cloudSessionId);
            wakePoller(state);
          },
          catch: error("interrupt"),
        }),

        close: Effect.gen(function* () {
          if (state.closed) return;
          state.closed = true;
          for (const controller of state.abortControllers.values()) controller.abort();
          state.abortControllers.clear();
          wakePoller(state);
          if (state.fiber !== undefined) yield* Fiber.interrupt(state.fiber);
          Queue.offerUnsafe(queue, { _tag: "end" });
        }),

        exited: Effect.void,
      };

      return session;
    }),

    forkSession: () =>
      Effect.sync(() => {
        // Cloud sessions cannot be forked server-side; a new native session id lets the next turn
        // open a fresh cloud session.
        const sessionId = NodeCrypto.randomUUID();
        return { sessionId };
      }),

    subagentLaunchToolUseId: () => Effect.succeed(null),

    subagentModel: () => Effect.succeed(null),

    assertComplete: Effect.void,
  };
}
