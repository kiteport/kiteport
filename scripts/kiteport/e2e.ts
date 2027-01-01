#!/usr/bin/env node
// Automated protocol-level E2E for Kiteport: starts the server from source on a scratch base dir
// outside the repo, adds a scratch git project, launches a thread with a prompt, waits for the
// assistant reply ("pong") and a generated thread title over WS-RPC, verifies the transcript through
// the CLI, and archives the cloud session. Skips clearly when no Claude credentials are available. Never logs tokens.
// Usage: node scripts/kiteport/e2e.ts [--keep]
// oxlint-disable effecttsgo/extends-native-error, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/node-builtin-import, t3code/namespace-node-imports -- standalone E2E script with no Effect runtime
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readCliOAuthCredentials } from "../../packages/claude-cloud/src/oauth.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const serverEntry = path.join(root, "apps/server/src/bin.ts");
const keepScratch = process.argv.includes("--keep");
const PROMPT = "Reply with exactly one word: pong";
const EXPECTED_REPLY = "pong";
const SEED_TITLE = "Kiteport E2E";
const DEFAULT_MODEL = "claude-sonnet-5-5";
const STARTUP_TIMEOUT_MS = 30_000;
const STEP_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
const TURN_TIMEOUT_MS = 120_000;
const TOTAL_TIMEOUT_MS = 240_000;

class StepError extends Error {}

const secrets = new Set<string>();
const rememberSecret = (value: unknown) => {
  if (typeof value === "string" && value.trim().length > 0) secrets.add(value.trim());
};

function redact(text: string): string {
  let out = text;
  for (const secret of [...secrets].sort((left, right) => right.length - left.length)) {
    out = out.split(secret).join("[redacted]");
  }
  out = out.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]");
  out = out.replace(/(Token:\s*)\S+/g, "$1[redacted]");
  out = out.replace(/(token=)[^&#\s]+/gi, "$1[redacted]");
  out = out.replace(/(Bearer\s+)\S+/gi, "$1[redacted]");
  return out;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new StepError(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`)),
      Math.max(1, timeoutMs),
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function runCli(
  args: ReadonlyArray<string>,
  timeoutMs = STEP_TIMEOUT_MS,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync(process.execPath, [serverEntry, ...args], {
    cwd: root,
    env: process.env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new StepError(`CLI ${args[0] ?? ""} failed to start: ${redact(result.error.message)}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : undefined;
      server.close(() => {
        if (port === undefined) reject(new StepError("Could not allocate a local port"));
        else resolve(port);
      });
    });
  });
}

function createScratchDir(): string {
  let dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kiteport-e2e-")));
  if (dir === root || dir.startsWith(`${root}${path.sep}`)) {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "kiteport-e2e-")));
  }
  if (dir === root || dir.startsWith(`${root}${path.sep}`)) {
    throw new StepError(`Scratch dir is inside the repo: ${dir}`);
  }
  return dir;
}

function createScratchRepo(projectDir: string) {
  fs.mkdirSync(projectDir, { recursive: true });
  const git = (args: ReadonlyArray<string>) => {
    const result = spawnSync("git", args, {
      cwd: projectDir,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (result.error !== undefined) {
      throw new StepError(`git ${args[0] ?? ""} failed: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new StepError(
        `git ${args[0] ?? ""} failed: ${(result.stderr || result.stdout).trim()}`,
      );
    }
  };
  git(["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(projectDir, "README.md"), "# Kiteport E2E\n");
  git(["add", "."]);
  git([
    "-c",
    "user.email=kiteport-e2e@example.invalid",
    "-c",
    "user.name=Kiteport E2E",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "init",
  ]);
}

async function fetchJson(
  url: string,
  init: RequestInit,
  label: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new StepError(`${label} failed: ${asError(error).message}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new StepError(`${label} returned HTTP ${response.status}`);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new StepError(`${label} returned invalid JSON`);
  }
}

type StreamExit = { readonly _tag?: string; readonly value?: unknown; readonly cause?: unknown };

interface RpcStreamHandle {
  readonly id: string;
  readonly close: () => void;
}

class WsRpcClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<
    string,
    {
      readonly tag: string;
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly streams = new Map<
    string,
    {
      readonly tag: string;
      readonly onValue: (value: unknown) => void;
      readonly onExit?: (exit: StreamExit) => void;
    }
  >();
  private readonly requests = new Set<string>();
  private readonly subscriptions = new Set<string>();
  private nextId = 1;
  private closed = false;
  private closing = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      try {
        const data = event.data;
        const text =
          typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8");
        this.handleMessage(JSON.parse(text) as Record<string, unknown>);
      } catch (error) {
        this.failAll(new StepError(`Invalid WS-RPC frame: ${asError(error).message}`));
      }
    });
    ws.addEventListener("close", () => {
      if (!this.closing) this.failAll(new StepError("WS-RPC socket closed unexpectedly"));
    });
    ws.addEventListener("error", () => {
      if (!this.closing) this.failAll(new StepError("WS-RPC socket error"));
    });
  }

  static async connect(url: string, timeoutMs: number): Promise<WsRpcClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          try {
            ws.close();
          } catch {
            // Ignore close errors from a socket that never opened.
          }
          reject(new StepError("WS-RPC connection timed out"));
        },
        Math.max(1, timeoutMs),
      );
      const open = () => {
        clearTimeout(timer);
        resolve();
      };
      const fail = () => {
        clearTimeout(timer);
        reject(new StepError("WS-RPC connection failed"));
      };
      ws.addEventListener("open", open, { once: true });
      ws.addEventListener("error", fail, { once: true });
    });
    return new WsRpcClient(ws);
  }

  private send(message: unknown) {
    if (this.closed) throw new StepError("WS-RPC socket is closed");
    this.ws.send(JSON.stringify(message));
  }

  private failAll(error: Error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of streams) {
      stream.onExit?.({ _tag: "Failure", cause: error.message });
    }
  }

  private handleMessage(message: Record<string, unknown>) {
    const tag = message._tag;
    if (tag === "Pong") return;
    if (tag === "Chunk") {
      const requestId = String(message.requestId);
      this.send({ _tag: "Ack", requestId });
      const stream = this.streams.get(requestId);
      if (stream !== undefined && Array.isArray(message.values)) {
        for (const value of message.values) stream.onValue(value);
      }
      return;
    }
    if (tag === "Exit") {
      const requestId = String(message.requestId);
      const exit = (message.exit ?? {}) as StreamExit;
      const stream = this.streams.get(requestId);
      if (stream !== undefined) {
        this.streams.delete(requestId);
        stream.onExit?.(exit);
      }
      const pending = this.pending.get(requestId);
      if (pending !== undefined) {
        this.pending.delete(requestId);
        clearTimeout(pending.timer);
        if (exit._tag === "Success") pending.resolve(exit.value);
        else {
          let detail = "";
          try {
            detail = JSON.stringify(exit).slice(0, 1000);
          } catch {
            detail = String(exit);
          }
          pending.reject(new StepError(`WS-RPC ${pending.tag} failed: ${detail}`));
        }
      }
      return;
    }
    if (tag === "Defect" || tag === "ClientProtocolError") {
      this.failAll(new StepError(`WS-RPC ${String(tag)} received`));
    }
  }

  request(tag: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    this.requests.add(tag);
    const id = `rpc-${this.nextId++}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new StepError(`WS-RPC ${tag} timed out after ${Math.round(timeoutMs / 1000)}s`));
        },
        Math.max(1, timeoutMs),
      );
      this.pending.set(id, { tag, resolve, reject, timer });
      try {
        this.send({ _tag: "Request", id, tag, payload, headers: [] });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(asError(error));
      }
    });
  }

  subscribe(
    tag: string,
    payload: unknown,
    onValue: (value: unknown) => void,
    onExit?: (exit: StreamExit) => void,
  ): RpcStreamHandle {
    this.subscriptions.add(tag);
    const id = `rpc-${this.nextId++}`;
    this.streams.set(id, { tag, onValue, ...(onExit === undefined ? {} : { onExit }) });
    this.send({ _tag: "Request", id, tag, payload, headers: [] });
    return {
      id,
      close: () => {
        if (!this.streams.delete(id) || this.closed) return;
        try {
          this.send({ _tag: "Interrupt", requestId: id });
        } catch {
          // The socket is already going away.
        }
      },
    };
  }

  census() {
    return {
      requests: [...this.requests].sort(),
      subscriptions: [...this.subscriptions].sort(),
      all: [...new Set([...this.requests, ...this.subscriptions])].sort(),
    };
  }

  close() {
    if (this.closed) return;
    this.closing = true;
    this.closed = true;
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    this.streams.clear();
    try {
      this.ws.close();
    } catch {
      // Ignore a socket that already closed.
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FlowSummary {
  readonly environmentLabel: string;
  readonly serverVersion: string;
  readonly provider: string;
  readonly model: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnMs: number;
  readonly title: string;
  readonly census: ReturnType<WsRpcClient["census"]>;
}

async function runFlow(input: {
  readonly origin: string;
  readonly port: number;
  readonly home: string;
  readonly projectDir: string;
  readonly deadline: number;
}): Promise<FlowSummary> {
  const { origin, port, home, projectDir, deadline } = input;
  const remaining = (maximum: number) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new StepError("E2E timed out");
    return Math.min(maximum, left);
  };

  const pair = runCli(["pair", "--base-dir", home], remaining(STEP_TIMEOUT_MS));
  if (pair.status !== 0) {
    throw new StepError(
      `pair failed: ${redact((pair.stderr || pair.stdout).trim().slice(0, 600))}`,
    );
  }
  const pairToken = /^Token:\s+(\S+)\s*$/m.exec(pair.stdout)?.[1];
  if (pairToken === undefined) {
    throw new StepError("pair did not print a token");
  }
  rememberSecret(pairToken);

  const tokenBody = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: pairToken,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    client_label: "kiteport-e2e",
    client_device_type: "bot",
  });
  const tokenResponse = await fetchJson(
    `${origin}/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tokenBody,
    },
    "OAuth token exchange",
    remaining(STEP_TIMEOUT_MS),
  );
  if (typeof tokenResponse.access_token !== "string" || tokenResponse.access_token.length === 0) {
    throw new StepError("OAuth token exchange returned no access token");
  }
  const accessToken = tokenResponse.access_token;
  rememberSecret(accessToken);

  const ticketResponse = await fetchJson(
    `${origin}/api/auth/websocket-ticket/rpc`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
    },
    "WebSocket ticket",
    remaining(STEP_TIMEOUT_MS),
  );
  if (typeof ticketResponse.ticket !== "string" || ticketResponse.ticket.length === 0) {
    throw new StepError("WebSocket ticket response returned no ticket");
  }
  const wsTicket = ticketResponse.ticket;
  rememberSecret(wsTicket);

  const wsUrl = new URL(`ws://127.0.0.1:${port}/ws`);
  wsUrl.searchParams.set("orchestrationProtocol", "2");
  wsUrl.searchParams.set("wsTicket", wsTicket);
  wsUrl.searchParams.set("ackWindow", "4");
  const client = await WsRpcClient.connect(wsUrl.toString(), remaining(STEP_TIMEOUT_MS));

  try {
    const configSnapshotReady = deferred<Record<string, unknown>>();
    const configStream = client.subscribe(
      "subscribeServerConfig",
      {},
      (value) => {
        const event = value as Record<string, unknown>;
        if (
          event?.type === "snapshot" &&
          typeof event.config === "object" &&
          event.config !== null
        ) {
          const config = event.config as Record<string, unknown>;
          if (Array.isArray(config.providers)) configSnapshotReady.resolve(config);
        }
      },
      (exit) => {
        if (exit._tag === "Failure")
          configSnapshotReady.reject(new StepError("config stream failed"));
      },
    );
    const configSnapshot = await withTimeout(
      configSnapshotReady.promise,
      remaining(STEP_TIMEOUT_MS),
      "server config snapshot",
    );
    const secretFields = Object.entries({
      ...configSnapshot,
      ...(configSnapshot.featureFlags as Record<string, unknown> | undefined),
    }).filter(([field, value]) => /secret/iu.test(field) && value !== undefined && value !== false);
    if (secretFields.length > 0) {
      throw new StepError(
        `the server offers T3 Code's secret feature: ${secretFields.map(([field]) => field).join(", ")}`,
      );
    }
    const environment = configSnapshot.environment as Record<string, unknown> | undefined;
    const environmentLabel = typeof environment?.label === "string" ? environment.label : "unknown";
    const serverVersion =
      typeof environment?.serverVersion === "string" ? environment.serverVersion : "unknown";

    const providers = Array.isArray(configSnapshot.providers)
      ? (configSnapshot.providers as Array<Record<string, unknown>>)
      : [];
    const readyProvider =
      providers.find(
        (provider) =>
          provider.driver === "claudeAgent" &&
          provider.enabled !== false &&
          provider.status === "ready",
      ) ?? providers.find((provider) => provider.enabled !== false && provider.status === "ready");
    if (readyProvider === undefined) {
      const states = providers
        .map((provider) => `${String(provider.instanceId)}:${String(provider.status)}`)
        .join(", ");
      throw new StepError(`no ready provider in server config (${states || "none"})`);
    }
    const auth = readyProvider.auth as Record<string, unknown> | undefined;
    if (typeof auth?.status === "string" && auth.status !== "authenticated") {
      throw new StepError(`provider ${String(readyProvider.instanceId)} is not authenticated`);
    }
    const models = Array.isArray(readyProvider.models)
      ? (readyProvider.models as Array<Record<string, unknown>>)
      : [];
    const requestedModel = process.env.KITEPORT_E2E_MODEL?.trim();
    const selectedModel =
      requestedModel !== undefined && requestedModel.length > 0
        ? models.find((model) => model.slug === requestedModel)?.slug
        : (models.find((model) => model.slug === DEFAULT_MODEL)?.slug ??
          models.find((model) => model.isLegacy !== true)?.slug ??
          models[0]?.slug);
    if (typeof selectedModel !== "string" || selectedModel.length === 0) {
      throw new StepError(
        requestedModel !== undefined && requestedModel.length > 0
          ? `provider ${String(readyProvider.instanceId)} does not advertise ${requestedModel}`
          : `provider ${String(readyProvider.instanceId)} advertises no models`,
      );
    }
    const providerInstanceId =
      typeof readyProvider.instanceId === "string" ? readyProvider.instanceId : "claudeAgent";

    const probe = (await client.request(
      "server.probe",
      {},
      remaining(REQUEST_TIMEOUT_MS),
    )) as Record<string, unknown>;
    if (typeof probe?.serverTime !== "string" || Number.isNaN(Date.parse(probe.serverTime))) {
      throw new StepError("server.probe returned no valid serverTime");
    }

    const lifecycleReady = deferred<void>();
    const lifecycleStream = client.subscribe(
      "subscribeServerLifecycle",
      {},
      (value) => {
        const event = value as Record<string, unknown>;
        if (event?.type === "welcome" || event?.type === "ready") lifecycleReady.resolve();
      },
      (exit) => {
        if (exit._tag === "Failure")
          lifecycleReady.reject(new StepError("lifecycle stream failed"));
      },
    );
    await withTimeout(
      lifecycleReady.promise,
      remaining(STEP_TIMEOUT_MS),
      "server lifecycle welcome",
    );

    const projectId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    const shellSynced = deferred<void>();
    const projectUpdated = deferred<void>();
    let shellSnapshotProjects: number | undefined;
    const shellStream = client.subscribe(
      "orchestration.subscribeShell",
      { requestCompletionMarker: true },
      (value) => {
        const item = value as Record<string, unknown>;
        if (item?.kind === "snapshot") {
          const snapshot = item.snapshot as Record<string, unknown> | undefined;
          if (Array.isArray(snapshot?.projects)) shellSnapshotProjects = snapshot.projects.length;
        } else if (
          item?.kind === "project.updated" &&
          (item.project as Record<string, unknown> | undefined)?.id === projectId
        ) {
          projectUpdated.resolve();
        } else if (item?.kind === "synchronized") {
          shellSynced.resolve();
        }
      },
      (exit) => {
        if (exit._tag === "Failure") {
          shellSynced.reject(new StepError("shell stream failed"));
          projectUpdated.reject(new StepError("shell stream failed"));
        }
      },
    );
    await withTimeout(shellSynced.promise, remaining(STEP_TIMEOUT_MS), "shell synchronization");
    if (shellSnapshotProjects === undefined) {
      throw new StepError("shell stream did not send an initial snapshot");
    }

    const project = (await client.request(
      "projects.mutate",
      {
        type: "project.create",
        commandId: crypto.randomUUID(),
        projectId,
        title: "Kiteport E2E",
        workspaceRoot: projectDir,
      },
      remaining(REQUEST_TIMEOUT_MS),
    )) as Record<string, unknown>;
    if (project?.id !== projectId) {
      throw new StepError("projects.mutate returned an unexpected project id");
    }
    await withTimeout(projectUpdated.promise, remaining(STEP_TIMEOUT_MS), "shell project update");

    const launchStartedAt = Date.now();
    const launch = (await client.request(
      "orchestration.launchThread",
      {
        commandId: crypto.randomUUID(),
        creationSource: "web",
        threadId,
        projectId,
        title: SEED_TITLE,
        generateTitle: true,
        modelSelection: { instanceId: providerInstanceId, model: selectedModel },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId,
          text: PROMPT,
          attachments: [],
        },
      },
      remaining(REQUEST_TIMEOUT_MS),
    )) as Record<string, unknown>;
    if (typeof launch?.threadId !== "string" || launch.threadId.length === 0) {
      throw new StepError("orchestration.launchThread returned no thread id");
    }
    const launchedThreadId = launch.threadId;

    const completion = deferred<void>();
    const generatedTitle = deferred<string>();
    const noteThread = (thread: Record<string, unknown> | undefined) => {
      if (typeof thread?.title === "string" && thread.title !== SEED_TITLE) {
        generatedTitle.resolve(thread.title);
      }
    };
    let completionSettled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const messages = new Map<string, Record<string, unknown>>();
    const runs = new Map<string, Record<string, unknown>>();
    const updateTranscriptState = () => {
      if (completionSettled) return;
      const orderedRuns = [...runs.values()].sort(
        (left, right) => Number(left.ordinal ?? 0) - Number(right.ordinal ?? 0),
      );
      const latest = orderedRuns.at(-1);
      if (latest === undefined) return;
      const status = String(latest.status ?? "");
      if (
        status === "failed" ||
        status === "interrupted" ||
        status === "cancelled" ||
        status === "rolled_back"
      ) {
        completionSettled = true;
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        completion.reject(new StepError(`thread run ended with status ${status}`));
        return;
      }
      if (status !== "completed") return;
      const transcript = [...messages.values()];
      const userMessage = transcript.find(
        (message) =>
          message.role === "user" &&
          typeof message.text === "string" &&
          message.text.trim() === PROMPT,
      );
      const assistantMessage = transcript.find(
        (message) =>
          message.role === "assistant" &&
          typeof message.text === "string" &&
          message.text.trim() === EXPECTED_REPLY,
      );
      if (userMessage !== undefined && assistantMessage !== undefined) {
        completionSettled = true;
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        completion.resolve();
        return;
      }
      if (graceTimer === undefined) {
        graceTimer = setTimeout(() => {
          if (completionSettled) return;
          completionSettled = true;
          const seen = transcript
            .map((message) => `${String(message.role)}:${String(message.text ?? "").slice(0, 80)}`)
            .join(" | ");
          completion.reject(
            new StepError(`run completed without the expected transcript (${seen || "empty"})`),
          );
        }, 5_000);
      }
    };
    const threadStream = client.subscribe(
      "orchestration.subscribeThread",
      { threadId: launchedThreadId, requestCompletionMarker: true },
      (value) => {
        const item = value as Record<string, unknown>;
        if (item?.kind === "snapshot") {
          const projection = item.projection as Record<string, unknown> | undefined;
          noteThread(projection?.thread as Record<string, unknown> | undefined);
          if (Array.isArray(projection?.messages)) {
            for (const raw of projection.messages as Array<Record<string, unknown>>) {
              if (typeof raw?.id === "string") messages.set(raw.id, raw);
            }
          }
          if (Array.isArray(projection?.runs)) {
            for (const raw of projection.runs as Array<Record<string, unknown>>) {
              if (typeof raw?.id === "string") runs.set(raw.id, raw);
            }
          }
          updateTranscriptState();
        } else if (item?.kind === "event") {
          const event = item.event as Record<string, unknown> | undefined;
          const payload = event?.payload as Record<string, unknown> | undefined;
          if (event?.type === "run.created" || event?.type === "run.updated") {
            if (typeof payload?.id === "string") runs.set(payload.id, payload);
            updateTranscriptState();
          } else if (event?.type === "message.updated") {
            if (typeof payload?.id === "string") messages.set(payload.id, payload);
            updateTranscriptState();
          } else if (event?.type === "thread.metadata-updated") {
            noteThread(payload);
          }
        }
      },
      (exit) => {
        if (exit._tag === "Failure" && !completionSettled) {
          completionSettled = true;
          completion.reject(new StepError("thread stream failed"));
        }
      },
    );
    await withTimeout(completion.promise, remaining(TURN_TIMEOUT_MS), "turn completion");
    const turnMs = Date.now() - launchStartedAt;
    const title = await withTimeout(
      generatedTitle.promise,
      remaining(STEP_TIMEOUT_MS),
      "generated thread title",
    );

    const runTranscript = [...messages.values()];
    if (
      !runTranscript.some(
        (message) =>
          message.role === "user" &&
          typeof message.text === "string" &&
          message.text.trim() === PROMPT,
      ) ||
      !runTranscript.some(
        (message) =>
          message.role === "assistant" &&
          typeof message.text === "string" &&
          message.text.trim() === EXPECTED_REPLY,
      )
    ) {
      throw new StepError("WS-RPC transcript is missing the prompt or pong reply");
    }

    const show = runCli(
      ["thread", "show", launchedThreadId, "--base-dir", home, "--json", "--messages", "10"],
      remaining(STEP_TIMEOUT_MS),
    );
    if (show.status !== 0) {
      throw new StepError(
        `thread show failed: ${redact((show.stderr || show.stdout).trim().slice(0, 600))}`,
      );
    }
    let cliTranscript: Record<string, unknown>;
    try {
      cliTranscript = JSON.parse(show.stdout.trim()) as Record<string, unknown>;
    } catch {
      throw new StepError("thread show returned invalid JSON");
    }
    const cliMessages = Array.isArray(cliTranscript.messages)
      ? (cliTranscript.messages as Array<Record<string, unknown>>)
      : [];
    const cliThread = cliTranscript.thread as Record<string, unknown> | undefined;
    if (cliThread?.threadId !== launchedThreadId) {
      throw new StepError("thread show returned an unexpected thread id");
    }
    if (
      !cliMessages.some(
        (message) =>
          message.role === "user" &&
          typeof message.text === "string" &&
          message.text.trim() === PROMPT,
      ) ||
      !cliMessages.some(
        (message) =>
          message.role === "assistant" &&
          typeof message.text === "string" &&
          message.text.trim() === EXPECTED_REPLY,
      )
    ) {
      throw new StepError("CLI transcript is missing the prompt or pong reply");
    }

    threadStream.close();
    shellStream.close();
    lifecycleStream.close();
    configStream.close();

    return {
      environmentLabel,
      serverVersion,
      provider: providerInstanceId,
      model: selectedModel,
      projectId,
      threadId: launchedThreadId,
      turnMs,
      title,
      census: client.census(),
    };
  } finally {
    client.close();
  }
}

async function main() {
  const hasEnvToken = (process.env.KITEPORT_CLAUDE_ACCESS_TOKEN?.trim().length ?? 0) > 0;
  if (!hasEnvToken && readCliOAuthCredentials() === undefined) {
    console.log(
      "e2e: skipped (no Claude credentials: set KITEPORT_CLAUDE_ACCESS_TOKEN or log in with Claude Code)",
    );
    return;
  }

  const startedAt = Date.now();
  const deadline = startedAt + TOTAL_TIMEOUT_MS;
  const scratch = createScratchDir();
  const home = path.join(scratch, "home");
  const projectDir = path.join(scratch, "project");
  const logPath = path.join(scratch, "server.log");
  let logFd: number | undefined;
  let server: ChildProcess | undefined;
  let serverPid: number | undefined;
  let serverPort: number | undefined;
  let flowError: Error | undefined;
  let summary: FlowSummary | undefined;
  let cleanupLine = "";
  let cleanupError: Error | undefined;

  const stopServer = async () => {
    if (server === undefined || serverPid === undefined) return;
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      if (server === undefined) return resolve();
      server.once("exit", () => resolve());
    });
    try {
      process.kill(serverPid, "SIGTERM");
    } catch {
      // Already gone.
    }
    const forced = setTimeout(() => {
      try {
        process.kill(serverPid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    }, 5_000);
    await Promise.race([exited, sleep(6_000)]);
    clearTimeout(forced);
  };

  try {
    createScratchRepo(projectDir);
    const port = await getFreePort();
    serverPort = port;
    const origin = `http://127.0.0.1:${port}`;
    logFd = fs.openSync(logPath, "w");
    server = spawn(
      process.execPath,
      [serverEntry, "serve", "--port", String(port), "--base-dir", home, "--no-browser"],
      {
        cwd: root,
        // The flow checks the default label.
        env: { ...process.env, KITEPORT_POLL_PROFILE: "polite", KITEPORT_LABEL: undefined },
        stdio: ["ignore", logFd, logFd],
      },
    );
    fs.closeSync(logFd);
    logFd = undefined;
    if (server.pid === undefined) throw new StepError("could not start the Kiteport server");
    serverPid = server.pid;

    let descriptor: Record<string, unknown> | undefined;
    const startupDeadline = Math.min(deadline, Date.now() + STARTUP_TIMEOUT_MS);
    while (Date.now() < startupDeadline) {
      if (server.exitCode !== null || server.signalCode !== null) {
        throw new StepError(`server exited early with code ${String(server.exitCode)}`);
      }
      try {
        descriptor = await fetchJson(
          `${origin}/.well-known/t3/environment`,
          {},
          "environment descriptor",
          1_500,
        );
        break;
      } catch {
        await sleep(200);
      }
    }
    if (descriptor === undefined) throw new StepError("server did not become ready");
    if (descriptor.label !== "Kiteport · a VM per thread") {
      throw new StepError(
        `environment label is ${String(descriptor.label)}, expected Kiteport · a VM per thread`,
      );
    }

    summary = await runFlow({ origin, port, home, projectDir, deadline });

    const cleanup = runCli(["cleanup", "--base-dir", home], STEP_TIMEOUT_MS);
    const cleanupText = `${cleanup.stdout}\n${cleanup.stderr}`;
    const match = /Archived (\d+) of (\d+) session\(s\)\./.exec(cleanupText);
    if (cleanup.status !== 0) {
      cleanupError = new StepError(
        `cleanup failed: ${redact((cleanup.stderr || cleanup.stdout).trim().slice(0, 600))}`,
      );
    } else if (match === null) {
      cleanupError = new StepError("cleanup did not report archived sessions");
    } else {
      const archived = Number(match[1]);
      const total = Number(match[2]);
      if (archived < 1 || archived !== total) {
        cleanupError = new StepError(`cleanup archived ${archived} of ${total} cloud sessions`);
      } else {
        cleanupLine = `cloud session archived via CLI cleanup (${archived} of ${total})`;
      }
    }
  } catch (error) {
    flowError = asError(error);
    // Archive any cloud session the failed run created; the main error stays primary.
    if (serverPid !== undefined) {
      try {
        runCli(["cleanup", "--base-dir", home], STEP_TIMEOUT_MS);
      } catch {
        // Best effort.
      }
    }
  } finally {
    if (server !== undefined) await stopServer();
    if (logFd !== undefined) fs.closeSync(logFd);
  }

  if (flowError === undefined && cleanupError !== undefined) flowError = cleanupError;

  if (flowError !== undefined) {
    console.error(`e2e: failed: ${redact(flowError.message)}`);
    try {
      const log = fs.readFileSync(logPath, "utf8").trimEnd().split("\n").slice(-40).join("\n");
      if (log.length > 0) console.error(`e2e: server log tail:\n${redact(log)}`);
    } catch {
      // No log to show.
    }
    if (keepScratch) console.error(`e2e: scratch kept at ${scratch}`);
    process.exitCode = 1;
  } else if (summary !== undefined) {
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
      `e2e: server ready (${summary.environmentLabel} ${summary.serverVersion}, port ${String(serverPort)})`,
    );
    console.log(
      `e2e: project ${summary.projectId} added, thread ${summary.threadId} created with ${summary.provider}/${summary.model}`,
    );
    console.log(
      `e2e: turn completed in ${(summary.turnMs / 1000).toFixed(1)}s, transcript verified over WS-RPC and CLI (thread show): "${EXPECTED_REPLY}"`,
    );
    console.log(`e2e: thread titled by its cloud session: "${summary.title}"`);
    console.log(`e2e: ${cleanupLine}`);
    console.log(
      `e2e: WS-RPC census (${summary.census.all.length} distinct): requests [${summary.census.requests.join(", ")}], subscriptions [${summary.census.subscriptions.join(", ")}]`,
    );
    console.log(`e2e: ok in ${elapsed}s`);
  }

  if (!keepScratch) {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Leaving a temp dir behind is not a test failure.
    }
  } else {
    console.log(`e2e: scratch kept at ${scratch}`);
  }
}

await main();
