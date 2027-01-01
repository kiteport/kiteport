// oxlint-disable-next-line effecttsgo/node-builtin-import -- plain runtime module writes shadow transcripts and runs git probes
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- session ids come from Node's CSPRNG
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resume markers live on the host Claude home
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resume markers live on the host Claude home
import * as NodePath from "node:path";

import type {
  CanUseTool,
  McpServerStatus as ClaudeMcpServerStatus,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type {
  CloudEventEnvelope,
  CloudSessionConfig,
  CloudSessionSource,
} from "@kiteport/claude-cloud";

import {
  ClaudeAgentSdkQueryRunnerError,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
  type ClaudeAgentSdkSubagentLookupInput,
  type ClaudePermissionRule,
} from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { prepareCloudSdkUserMessage } from "./CloudAttachments.ts";
import type { CloudRuntime } from "./CloudRuntime.ts";
import type { AskCloudSession } from "./CloudSessionTitles.ts";
import { normalizeGitHubRemoteUrl, syncLocalMirror } from "./LocalMirrorSync.ts";
import { HeldOutsidePrompts } from "./OutsideMessages.ts";
import { OwnedSessionFollow } from "./OwnedSessionFollow.ts";
import { cutOffResult, ReplyTracker, toSdkMessage } from "./StoredReplies.ts";
import { getThreadRefreshSignals } from "./ThreadRefreshSignals.ts";

type StreamEntry =
  | { readonly _tag: "message"; readonly message: SDKMessage }
  | { readonly _tag: "end" };

interface PendingControlRequest {
  /** Longest wait between polls for the reply while the event stream is down. */
  readonly pollMs: number;
  readonly resolve: (response: unknown) => void;
  readonly reject: (cause: Error) => void;
}

interface OpenState {
  closed: boolean;
  readonly cloudSessionId: string;
  workerStatus: string;
  settled: boolean;
  apiCursor: number;
  wake: (() => void) | undefined;
  fiber: Fiber.Fiber<void, never> | undefined;
  readonly pollAbort: AbortController;
  unsubscribeCoordinator: (() => void) | undefined;
  unsubscribeRefresh: (() => void) | undefined;
  streamAbort: AbortController | undefined;
  /** The event stream was accepted, so it is catching up from the cursor. */
  streamOpen: boolean;
  /** Set with `KITEPORT_SESSION_SCOPE=owned`; a `shared` session is followed while it is open. */
  owned: OwnedSessionFollow | undefined;
  readonly abortControllers: Map<string, AbortController>;
  readonly pendingControlRequests: Map<string, PendingControlRequest>;
}

export interface CloudQueryRunnerOptions {
  /** First delay before retrying `/events/stream` after it closes or rejects. Default 5 s. */
  readonly streamRetryBaseMs?: number;
  /** Upper bound for the stream retry backoff. Default 60 s. */
  readonly streamRetryMaxMs?: number;
  /** `owned` scope only: how long a finished session is still followed. Default 10 s. */
  readonly ownedSettleMs?: number;
  /** When a turn's worktree sync starts no further step, so the turn can end. Default 40 s. */
  readonly mirrorSyncMs?: number;
  /** T3's attachments directory, used to inline text/file attachments in cloud messages. */
  readonly attachmentsDir?: string | undefined;
}

const YIELDED_TYPES = new Set([
  "system",
  "assistant",
  "user",
  "result",
  "stream_event",
  "rate_limit_event",
]);

const CLOUD_CONTROL_REQUEST_TIMEOUT_MS = 30_000;
const CONTROL_REPLY_POLL_MS = 1_000;
// Every new thread asks for a title, so its reply must fit the normal polling budget.
const TITLE_REPLY_POLL_MS = 5_000;
// How long a turn waits for a checkout that was running when its sync was stopped.
const MIRROR_SYNC_GRACE_MS = 5_000;
// Allows for a clock difference between this machine and Claude.
const MIRROR_SYNC_COVERS_MS = 60_000;
const CLOUD_MCP_STATUSES = new Set(["connected", "failed", "needs-auth", "pending", "disabled"]);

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

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Recover a cloud subagent's launch tool_use id from the session event log. Subagent frames
 * carry `agent_id` (the task id) and `parent_tool_use_id` (the launch call), like the local
 * CLI transcript's first subagent message. A resume's task_started names SendMessage, so
 * prefer the first agent message's parent over task_started when both exist.
 */
export function cloudSubagentLaunchToolUseId(
  events: ReadonlyArray<CloudEventEnvelope>,
  agentId: string,
): string | null {
  let taskStartedToolUseId: string | undefined;
  for (const event of events) {
    const payload = event.payload;
    if (
      payload.type === "system" &&
      payload.subtype === "task_started" &&
      payload.task_id === agentId &&
      typeof payload.tool_use_id === "string"
    ) {
      taskStartedToolUseId ??= payload.tool_use_id;
    }
    if (payload.agent_id === agentId && typeof payload.parent_tool_use_id === "string") {
      return payload.parent_tool_use_id;
    }
  }
  return taskStartedToolUseId ?? null;
}

/**
 * The model a cloud subagent ran on, from its streamed frames or the Agent tool_result's
 * `resolvedModel` (the cloud worker emits that even when the child produced no assistant frame).
 */
export function cloudSubagentModel(
  events: ReadonlyArray<CloudEventEnvelope>,
  agentId: string,
): string | null {
  let frameModel: string | undefined;
  let resolvedModel: string | undefined;
  for (const event of events) {
    const payload = event.payload;
    if (payload.type === "assistant" && payload.agent_id === agentId) {
      const message = asRecord(payload.message);
      const model = typeof message?.model === "string" ? message.model.trim() : "";
      if (model.length > 0 && model !== "<synthetic>") frameModel = model;
    }
    if (payload.type === "user") {
      const result = asRecord(payload.tool_use_result);
      if (result?.agentId === agentId) {
        const model = typeof result.resolvedModel === "string" ? result.resolvedModel.trim() : "";
        if (model.length > 0 && model !== "<synthetic>") resolvedModel = model;
      }
    }
  }
  return frameModel ?? resolvedModel ?? null;
}

/** Map the cloud worker's `mcp_status` rows onto the SDK's `McpServerStatus` shape. */
export function decodeCloudMcpServerStatuses(
  response: unknown,
): ReadonlyArray<ClaudeMcpServerStatus> {
  const servers = asRecord(response)?.mcpServers;
  if (!Array.isArray(servers)) return [];
  return servers.flatMap((rawServer): Array<ClaudeMcpServerStatus> => {
    const server = asRecord(rawServer);
    if (server === undefined || typeof server.name !== "string") return [];
    const status =
      typeof server.status === "string" && CLOUD_MCP_STATUSES.has(server.status)
        ? (server.status as ClaudeMcpServerStatus["status"])
        : "failed";
    const serverInfo = asRecord(server.serverInfo);
    const tools = Array.isArray(server.tools)
      ? server.tools.flatMap((rawTool) => {
          const tool = asRecord(rawTool);
          if (tool === undefined || typeof tool.name !== "string") return [];
          const annotations = asRecord(tool.annotations);
          const booleanField = (key: string) =>
            typeof annotations?.[key] === "boolean" ? { [key]: annotations[key] as boolean } : {};
          const filteredAnnotations = {
            ...booleanField("readOnly"),
            ...booleanField("destructive"),
            ...booleanField("openWorld"),
          };
          const meta = asRecord(tool._meta);
          return [
            {
              name: tool.name,
              ...(typeof tool.description === "string" ? { description: tool.description } : {}),
              ...(Object.keys(filteredAnnotations).length > 0
                ? { annotations: filteredAnnotations }
                : {}),
              ...(meta === undefined ? {} : { _meta: meta }),
            },
          ];
        })
      : undefined;
    return [
      {
        name: server.name,
        status,
        ...(serverInfo !== undefined &&
        typeof serverInfo.name === "string" &&
        typeof serverInfo.version === "string"
          ? { serverInfo: { name: serverInfo.name, version: serverInfo.version } }
          : {}),
        ...(typeof server.error === "string" ? { error: server.error } : {}),
        ...(typeof server.scope === "string" ? { scope: server.scope } : {}),
        ...(typeof server.source === "string" ? { source: server.source } : {}),
        ...(tools === undefined ? {} : { tools }),
      },
    ];
  });
}

function decodeCloudPermissionRules(response: unknown): ReadonlyArray<ClaudePermissionRule> {
  const state = asRecord(asRecord(response)?.state);
  if (state === undefined) throw new Error("Cloud list_permission_rules response had no state");
  if (Array.isArray(state.errors) && state.errors.length > 0) {
    throw new Error(`Claude skipped ${state.errors.length} settings file(s)`);
  }
  if (!Array.isArray(state.rules)) {
    throw new Error("Cloud permission rules response had no rules");
  }
  return state.rules.flatMap((rawRule): Array<ClaudePermissionRule> => {
    const rule = asRecord(rawRule);
    if (
      rule === undefined ||
      typeof rule.rule !== "string" ||
      (rule.behavior !== "allow" && rule.behavior !== "deny" && rule.behavior !== "ask")
    ) {
      return [];
    }
    return [
      {
        behavior: rule.behavior,
        rule: rule.rule,
        ...(typeof rule.notInEffect === "boolean" ? { notInEffect: rule.notInEffect } : {}),
      },
    ];
  });
}

function decodeCloudMcpResource(response: unknown): {
  readonly contents: ReadonlyArray<unknown>;
} {
  const contents = asRecord(response)?.contents;
  if (!Array.isArray(contents)) {
    throw new Error("Cloud mcp_read_resource response had no contents");
  }
  return { contents };
}

function decodeCloudMcpAuthenticate(response: unknown): string | null {
  const reply = asRecord(response);
  return reply?.requiresUserAction === true && typeof reply.authUrl === "string"
    ? reply.authUrl
    : null;
}

/** The session's sources and outcomes, from the metadata the store keeps of Claude's last answer. */
function storedSessionConfig(metadataJson: string | undefined): CloudSessionConfig | undefined {
  if (metadataJson === undefined) return undefined;
  return (JSON.parse(metadataJson) as { readonly config?: CloudSessionConfig }).config;
}

/** Wake the event loop, which in `owned` scope also refreshes a session that went idle. */
function wakePoller(state: OpenState): void {
  state.owned?.touch();
  resumeLoop(state);
}

function resumeLoop(state: OpenState): void {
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

export function makeCloudQueryRunner(
  runtime: CloudRuntime,
  options: CloudQueryRunnerOptions = {},
): ClaudeAgentSdkQueryRunnerShape {
  const { client, store, config } = runtime;
  const attachmentsDir =
    options.attachmentsDir ?? NodePath.join(config.homeDir, "userdata", "attachments");
  const streamRetryBaseMs = Math.max(1, options.streamRetryBaseMs ?? 5_000);
  const streamRetryMaxMs = Math.max(streamRetryBaseMs, options.streamRetryMaxMs ?? 60_000);
  const ownedSettleMs = Math.max(1, options.ownedSettleMs ?? 10_000);
  const mirrorSyncMs = Math.max(1, options.mirrorSyncMs ?? 40_000);
  // Older links (or a removed transcript cache) need their resume marker before the first turn
  // after a server restart, because resume preflight runs before any cloud query opens.
  for (const session of store.listSessions()) {
    if (session.nativeSessionId !== undefined) {
      ensureCloudTranscript(config.homeDir, session.nativeSessionId);
    }
  }

  const findCloudSessionId = (
    nativeSessionId: string,
    threadId: string | undefined,
  ): string | undefined => {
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
  ): Promise<{
    cloudSessionId: string;
    nativeSessionId: string;
    created: boolean;
    /** Settles once the store knows the session's branch, or cannot learn it. */
    configLoaded: Promise<unknown>;
  }> => {
    const options = input.options;
    const nativeSessionId = options.resume ?? options.sessionId ?? NodeCrypto.randomUUID();
    const existing = findCloudSessionId(nativeSessionId, input.threadId);
    if (existing !== undefined) {
      ensureCloudTranscript(config.homeDir, nativeSessionId);
      // Claude rejects messages to an archived session, so a settled thread reopens first.
      await runtime.archiver.ensureActive(existing);
      // Older versions did not keep a new session's branch. The answer is stored, so it costs one
      // request per session, and only the worktree sync at the end of a turn waits for it.
      const configLoaded =
        options.cwd !== undefined &&
        storedSessionConfig(store.getSession(existing)?.metadataJson) === undefined
          ? client.getSession(existing).catch(() => undefined)
          : Promise.resolve();
      return { cloudSessionId: existing, nativeSessionId, created: false, configLoaded };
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
    const link = () => store.linkSession(nativeSessionId, session.id, input.threadId);
    // The thread may have been archived or deleted while Claude created the session.
    if (input.threadId === undefined) link();
    else await runtime.archiver.linkThread(session.id, input.threadId, link);
    ensureCloudTranscript(config.homeDir, nativeSessionId);
    return {
      cloudSessionId: session.id,
      nativeSessionId,
      created: true,
      configLoaded: Promise.resolve(),
    };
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
              {
                signal: abort.signal,
                toolUseID,
                // A background agent can ask after its turn has ended; only its id says who asks.
                ...(typeof request.agent_id === "string" ? { agentID: request.agent_id } : {}),
              } as Parameters<CanUseTool>[2],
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
      // Events stored behind a gap were never handed over, so they are still to come.
      const storedCursor = store.getCursor(resolved.cloudSessionId);
      const existingEvents = store
        .getEvents(resolved.cloudSessionId)
        .filter((event) => Number(event.sequenceNum) <= storedCursor);
      const state: OpenState = {
        closed: false,
        cloudSessionId: resolved.cloudSessionId,
        workerStatus: "idle",
        settled: true,
        apiCursor: storedCursor,
        wake: undefined,
        fiber: undefined,
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- plain async fetchEvents takes an AbortSignal that outlives one Effect step
        pollAbort: new AbortController(),
        unsubscribeCoordinator: undefined,
        unsubscribeRefresh: undefined,
        streamAbort: undefined,
        streamOpen: false,
        owned: undefined,
        abortControllers: new Map(),
        pendingControlRequests: new Map(),
      };
      const outsidePrompts = new HeldOutsidePrompts((uuid) =>
        store.isPromptShown(state.cloudSessionId, uuid),
      );
      const replies = new ReplyTracker(store, state.cloudSessionId);
      // Pick up unanswered prompts and an unfinished reply from when the session was last closed.
      for (const event of existingEvents) {
        outsidePrompts.release(event);
        outsidePrompts.hold(event);
        replies.track(event, []);
      }
      if (config.sessionScope === "owned") {
        const owned = new OwnedSessionFollow({
          run: state,
          settleMs: ownedSettleMs,
          hasPendingReplies: () => state.pendingControlRequests.size > 0,
          onIdle: () => {
            // A connecting stream has caught nothing up yet: it opens, or times out into a poll.
            if (state.streamOpen) state.streamAbort?.abort();
            resumeLoop(state);
          },
        });
        // Continue a run that was active when the session was last closed.
        for (const event of existingEvents) owned.observe(event);
        owned.touch();
        state.owned = owned;
        state.unsubscribeRefresh = getThreadRefreshSignals(config.homeDir).subscribe(
          input.threadId,
          () => wakePoller(state),
        );
      }

      const requestCloudControl = async (
        request: Record<string, unknown>,
        options: { readonly pollMs?: number; readonly signal?: AbortSignal } = {},
      ): Promise<unknown> => {
        if (state.closed) throw new Error("Cloud session is closed");
        const requestId = NodeCrypto.randomUUID();
        const reply = new Promise<unknown>((resolve, reject) => {
          state.pendingControlRequests.set(requestId, {
            pollMs: options.pollMs ?? CONTROL_REPLY_POLL_MS,
            resolve,
            reject,
          });
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          // oxlint-disable-next-line effecttsgo/global-timers -- wait on a polled cloud event reply.
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Cloud control request ${String(request.subtype ?? "unknown")} timed out after ${CLOUD_CONTROL_REQUEST_TIMEOUT_MS}ms`,
                ),
              ),
            CLOUD_CONTROL_REQUEST_TIMEOUT_MS,
          );
        });
        try {
          const sent = client
            .sendControlRequest(
              state.cloudSessionId,
              request,
              requestId,
              options.signal === undefined ? {} : { signal: options.signal },
            )
            .then(() => {
              wakePoller(state);
              return reply;
            });
          // Raced from the start: a close or timeout can reject while the request is still sending.
          return await Promise.race([sent, reply, timeout]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          state.pendingControlRequests.delete(requestId);
          state.owned?.touch();
        }
      };

      const runLog = Effect.runForkWith(yield* Effect.context<never>());
      let worktreeSyncedAt = 0;
      /**
       * Bring the turn's pushed commits into the thread's worktree. T3 takes the turn's checkpoint
       * as soon as it sees the `result`, so this has to finish first for its diff to show them.
       */
      const syncWorktree = async (result: CloudEventEnvelope): Promise<void> => {
        const { cwd } = options;
        if (cwd === undefined || cwd.length === 0) return;
        // Reopening a thread replays every turn that ran outside T3. The first sync has them all.
        const finishedAt = Date.parse(result.createdAt ?? "");
        if (finishedAt < worktreeSyncedAt - MIRROR_SYNC_COVERS_MS) return;
        // oxlint-disable-next-line effecttsgo/global-date -- compared with Claude's timestamps in plain async code
        worktreeSyncedAt = Date.now();
        const stop = new AbortController();
        const sync = (async () => {
          await resolved.configLoaded;
          const result = await syncLocalMirror({
            cwd,
            config: storedSessionConfig(store.getSession(state.cloudSessionId)?.metadataJson),
            signal: AbortSignal.any([state.pollAbort.signal, stop.signal]),
          });
          const details = { threadId: input.threadId, cwd, ...result };
          if (result.status === "updated") {
            runLog(Effect.logInfo("Fast-forwarded the worktree to the cloud branch", details));
          } else if (result.status === "skipped") {
            runLog(Effect.logWarning("Left the worktree behind the cloud branch", details));
          } else if (result.status === "unavailable") {
            runLog(Effect.logInfo("No cloud branch to sync into the worktree", details));
          }
        })();
        const timers: Array<ReturnType<typeof setTimeout>> = [];
        const waited = new Promise<void>((resolve) => {
          timers.push(
            // oxlint-disable-next-line effecttsgo/global-timers -- bounds how long a turn waits for git
            setTimeout(() => stop.abort(), mirrorSyncMs),
            // A checkout that is still running then cannot be stopped without leaving half its files.
            // oxlint-disable-next-line effecttsgo/global-timers -- bounds how long a turn waits for git
            setTimeout(() => {
              runLog(
                Effect.logWarning("Ended the turn while git was still updating its worktree", {
                  threadId: input.threadId,
                  cwd,
                }),
              );
              resolve();
            }, mirrorSyncMs + MIRROR_SYNC_GRACE_MS),
          );
        });
        await Promise.race([sync, waited]).finally(() => {
          for (const timer of timers) clearTimeout(timer);
        });
      };
      const askForTitle: AskCloudSession = (request, signal) =>
        requestCloudControl(request, { pollMs: TITLE_REPLY_POLL_MS, signal });
      const coordinator = runtime.coordinator;
      let coordinatorPaused = coordinator.paused;
      state.unsubscribeCoordinator = coordinator.subscribe((next) => {
        if (next.paused !== coordinatorPaused) {
          coordinatorPaused = next.paused;
          if (next.paused) {
            state.streamAbort?.abort();
            state.streamAbort = undefined;
          }
          wakePoller(state);
        }
      });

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
        state.owned?.observe(event);
        state.owned?.touch();
        if (type === "rate_limit_event") runtime.observeRateLimitEvent(event);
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
          const response = asRecord(payload.response) ?? {};
          const requestId =
            type === "control_cancel_request"
              ? typeof payload.request_id === "string"
                ? payload.request_id
                : typeof response.request_id === "string"
                  ? response.request_id
                  : undefined
              : typeof response.request_id === "string"
                ? response.request_id
                : undefined;
          if (requestId !== undefined) {
            state.abortControllers.get(requestId)?.abort();
            const pending = state.pendingControlRequests.get(requestId);
            if (pending !== undefined) {
              state.pendingControlRequests.delete(requestId);
              if (type === "control_cancel_request") {
                pending.reject(new Error("Cloud control request was cancelled"));
              } else if (response.subtype === "success") {
                pending.resolve(response.response);
              } else {
                const detail =
                  typeof response.error === "string"
                    ? response.error
                    : "Cloud control request failed";
                pending.reject(new Error(detail));
              }
            }
          }
          if (type === "control_response") wakePoller(state);
          return;
        }
        if (!YIELDED_TYPES.has(type)) return;
        if (type === "system" && payload.subtype === "init") {
          state.workerStatus = "running";
          state.settled = false;
          runtime.titles.sessionOpened(input.threadId, askForTitle);
        }
        if (type === "result") {
          state.workerStatus = "idle";
          state.settled = true;
          // The turn has to end in T3 whatever happens to the sync.
          await syncWorktree(event).catch((cause: unknown) => {
            runLog(Effect.logWarning("Could not sync the worktree", { cause }));
          });
        }
        const frames = outsidePrompts.framesOf(event, (raw) =>
          toSdkMessage(raw, resolved.nativeSessionId),
        );
        if (replies.givesUpReply(event, storedCursor)) {
          const message = cutOffResult(resolved.nativeSessionId);
          Queue.offerUnsafe(queue, { _tag: "message", message });
        }
        replies.track(event, frames);
        for (const message of frames) Queue.offerUnsafe(queue, { _tag: "message", message });
      };

      /** Deliver the gap-free stored prefix after `apiCursor` in sequence order. */
      const emitStored = async (): Promise<void> => {
        const cursor = store.getCursor(state.cloudSessionId);
        if (cursor <= state.apiCursor) return;
        const events = store.getEvents(state.cloudSessionId, state.apiCursor);
        for (const event of events) {
          if (state.closed) return;
          const seq = Number(event.sequenceNum);
          if (!Number.isFinite(seq)) continue;
          if (seq > cursor) break;
          if (seq <= state.apiCursor) continue;
          if (seq !== state.apiCursor + 1) break;
          state.apiCursor = seq;
          await handleEvent(event);
        }
      };

      const ingestAndEmit = async (incoming: ReadonlyArray<CloudEventEnvelope>): Promise<void> => {
        if (incoming.length === 0) return;
        const ingested = store.ingestEvents(state.cloudSessionId, incoming);
        let reconcileError: unknown;
        if (ingested.gap) {
          await client.reconcileEvents(state.cloudSessionId).catch((cause: unknown) => {
            reconcileError = cause;
          });
        }
        await emitStored();
        // An owned session would go idle with the gap open, so fail this read and try again.
        if (reconcileError !== undefined && state.owned !== undefined) throw reconcileError;
      };

      const pollOnce = async (): Promise<void> => {
        for (let page = 0; page < 8; page++) {
          const cursor = store.getCursor(state.cloudSessionId);
          const fetched = await client.fetchEvents(state.cloudSessionId, cursor, {
            limit: 200,
            signal: state.pollAbort.signal,
          });
          if (fetched.events.length === 0) return;
          await ingestAndEmit(fetched.events);
          const advanced = store.getCursor(state.cloudSessionId) > cursor;
          if (!advanced || fetched.events.length < 200) return;
        }
      };

      /** Consume one `/events/stream` connection; resolves on close, throws on rejection/error. */
      const streamOnce = async (): Promise<void> => {
        const abort = new AbortController();
        state.streamAbort = abort;
        try {
          for await (const event of client.streamSessionEventEnvelopes(state.cloudSessionId, {
            fromSequenceNum: store.getCursor(state.cloudSessionId),
            signal: abort.signal,
            maxReconnects: 0,
            onOpen: () => {
              state.streamOpen = true;
              state.owned?.touch();
            },
          })) {
            if (state.closed) break;
            await ingestAndEmit([event]);
          }
        } finally {
          state.streamOpen = false;
          if (state.streamAbort === abort) state.streamAbort = undefined;
        }
      };

      const waitWhilePaused = Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            if (!coordinator.paused || state.closed) {
              resolve();
              return;
            }
            state.wake = resolve;
            // Re-check after registering the wake hook so a transition cannot be missed.
            if (!coordinator.paused || state.closed) {
              state.wake = undefined;
              resolve();
            }
          }),
      ).pipe(Effect.ignore);

      /** `owned` scope: make no request until the next send, open, focus, reconnect or control. */
      const waitForRefresh = Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            state.wake = resolve;
            // Re-check after registering the wake hook so a trigger cannot be missed.
            if (state.owned?.idle !== true || state.closed) {
              state.wake = undefined;
              resolve();
            }
          }),
      ).pipe(Effect.ignore);

      const eventLoop = Effect.gen(function* () {
        let retryDelayMs = streamRetryBaseMs;
        while (!state.closed) {
          if (coordinator.paused) {
            yield* waitWhilePaused;
            state.wake = undefined;
            continue;
          }
          const streamOk = yield* Effect.isSuccess(
            Effect.tryPromise({
              try: streamOnce,
              catch: (cause) => runnerError("stream", cause),
            }),
          );
          if (state.closed) break;
          const remainingWait = streamOk ? streamRetryBaseMs : retryDelayMs;
          retryDelayMs = streamOk
            ? streamRetryBaseMs
            : Math.min(retryDelayMs * 2, streamRetryMaxMs);
          // The stream is unavailable or ended: fall back to adaptive polling, then retry it.
          let remainingMs = remainingWait;
          // Idle counts only after a stream or poll that worked, so no refresh is lost to an error.
          let idle = streamOk && state.owned?.idle === true;
          while (!idle && !state.closed && remainingMs > 0) {
            if (coordinator.paused) {
              yield* waitWhilePaused;
              state.wake = undefined;
              continue;
            }
            const pollOk = yield* Effect.isSuccess(
              Effect.tryPromise({
                try: pollOnce,
                catch: (cause) => runnerError("poll", cause),
              }),
            );
            if (state.closed) break;
            if (coordinator.paused) continue;
            idle = pollOk && state.owned?.idle === true;
            if (idle) break;
            const baseInterval = client.pollIntervalMs({
              workerStatus: state.workerStatus,
              idleSettled: state.settled,
            });
            const interval = Math.min(
              baseInterval,
              ...Array.from(state.pendingControlRequests.values(), (pending) => pending.pollMs),
            );
            const waitMs = Math.max(1, Math.min(interval, remainingMs));
            const wakeSignal = Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  state.wake = resolve;
                }),
            );
            yield* Effect.race(Effect.sleep(waitMs), wakeSignal).pipe(Effect.ignore);
            state.wake = undefined;
            // A session that just went idle gets one last poll before the stream is retried.
            const needsLastPoll = pollOk && state.owned?.idle === true;
            if (!coordinator.paused && !needsLastPoll) remainingMs -= waitMs;
          }
          if (idle) {
            yield* waitForRefresh;
            state.wake = undefined;
          }
        }
      });

      const fiber = yield* Effect.forkDetach(eventLoop);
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
              const sdkMessage = prepareCloudSdkUserMessage(
                message as unknown as Record<string, unknown>,
                { attachmentsDir },
              );
              // Recorded first: the event stream can echo the message before the request returns.
              const uuid =
                typeof sdkMessage.uuid === "string" ? sdkMessage.uuid : NodeCrypto.randomUUID();
              store.markPromptSent(state.cloudSessionId, uuid);
              await client.sendSdkUserMessage(state.cloudSessionId, { ...sdkMessage, uuid });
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
              // Claude does not store a title it generated, and a rename would cost a request, so
              // only titles the user chose go to the cloud session.
              if (runtime.titles.isGenerated(input.threadId, title)) return;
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

        mcpServerStatus: Effect.tryPromise({
          try: async () =>
            decodeCloudMcpServerStatuses(await requestCloudControl({ subtype: "mcp_status" })),
          catch: error("mcpServerStatus"),
        }),

        readMcpResource: ({ server, uri }) =>
          Effect.tryPromise({
            try: async () =>
              decodeCloudMcpResource(
                await requestCloudControl({
                  subtype: "mcp_read_resource",
                  serverName: server,
                  uri,
                }),
              ),
            catch: error("readMcpResource"),
          }),

        mcpAuthenticate: (server) =>
          Effect.tryPromise({
            try: async () =>
              decodeCloudMcpAuthenticate(
                await requestCloudControl({
                  subtype: "mcp_authenticate",
                  serverName: server,
                }),
              ),
            catch: error("mcpAuthenticate"),
          }),

        mcpSubmitOAuthCallbackUrl: ({ server, callbackUrl }) =>
          Effect.tryPromise({
            try: async () => {
              await requestCloudControl({
                subtype: "mcp_oauth_callback_url",
                serverName: server,
                callbackUrl,
              });
            },
            catch: error("mcpSubmitOAuthCallbackUrl"),
          }),

        reconnectMcpServer: (server) =>
          Effect.tryPromise({
            try: async () => {
              await requestCloudControl({
                subtype: "mcp_reconnect",
                serverName: server,
              });
            },
            catch: error("reconnectMcpServer"),
          }),

        callMcpTool: (call) =>
          Effect.tryPromise({
            try: async () =>
              requestCloudControl({
                subtype: "mcp_call",
                tool: call.tool,
                arguments: call.arguments,
                result_not_for_model: true,
              }),
            catch: error("callMcpTool"),
          }),

        autoCompactThreshold: Effect.undefined,

        claimBackgroundCompaction: Effect.succeed(false),

        listPermissionRules: Effect.tryPromise({
          try: async () =>
            decodeCloudPermissionRules(
              await requestCloudControl({ subtype: "list_permission_rules" }),
            ),
          catch: error("listPermissionRules"),
        }),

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
          runtime.titles.sessionClosed(input.threadId, askForTitle);
          state.unsubscribeCoordinator?.();
          state.unsubscribeCoordinator = undefined;
          state.unsubscribeRefresh?.();
          state.unsubscribeRefresh = undefined;
          state.owned?.close();
          state.pollAbort.abort();
          state.streamAbort?.abort();
          state.streamAbort = undefined;
          for (const controller of state.abortControllers.values()) controller.abort();
          state.abortControllers.clear();
          for (const pending of state.pendingControlRequests.values()) {
            pending.reject(new Error("Cloud session is closed"));
          }
          state.pendingControlRequests.clear();
          wakePoller(state);
          if (state.fiber !== undefined) yield* Fiber.interrupt(state.fiber);
          Queue.offerUnsafe(queue, { _tag: "end" });
        }),

        exited: Effect.void,

        // The agent's servers run in the cloud VM, which closing this session does not stop.
        hasListeningServer: Effect.succeed(false),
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

    subagentLaunchToolUseId: (input: ClaudeAgentSdkSubagentLookupInput) =>
      Effect.try({
        try: () => {
          const cloudSessionId = findCloudSessionId(input.sessionId, input.threadId);
          if (cloudSessionId === undefined) return null;
          return cloudSubagentLaunchToolUseId(store.getEvents(cloudSessionId), input.agentId);
        },
        catch: (cause) => runnerError("subagentLaunchToolUseId", cause),
      }),

    subagentModel: (input: ClaudeAgentSdkSubagentLookupInput) =>
      Effect.try({
        try: () => {
          const cloudSessionId = findCloudSessionId(input.sessionId, input.threadId);
          if (cloudSessionId === undefined) return null;
          return cloudSubagentModel(store.getEvents(cloudSessionId), input.agentId);
        },
        catch: (cause) => runnerError("subagentModel", cause),
      }),

    assertComplete: Effect.void,
  };
}
