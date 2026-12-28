import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  startsTurn,
  type CloudEventEnvelope,
  type CloudStore,
  type UnshownReply,
} from "@kiteport/claude-cloud";
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";

import { HeldOutsidePrompts } from "./OutsideMessages.ts";

/**
 * Replies to something other than a T3 message: a prompt from claude.ai, or a background wake.
 * ClaudeAdapter keeps one only in memory until the run that shows it starts, so the event store lists
 * it as unshown until that run has ended. `StoredReplyRuns` gives what a restart left over a new run,
 * and `takeStoredReplies` hands it over.
 */

/**
 * Claude Code in the VM has its own session id, and `/clear` changes it. ClaudeAdapter moves
 * the thread to any new id it sees, but the turn, its resume marker and the session link keep
 * the id T3 opened, so after a restart T3 would hand off the context instead of resuming.
 */
export const toSdkMessage = (
  payload: CloudEventEnvelope["payload"],
  nativeSessionId: string,
): SDKMessage =>
  (typeof payload.session_id === "string"
    ? { ...payload, session_id: nativeSessionId }
    : payload) as unknown as SDKMessage;

interface TrackedReply {
  readonly store: CloudStore;
  readonly sessionId: string;
  readonly startSeq: number;
}

/** The reply a frame belongs to; ClaudeAdapter keeps frame identity throughout. */
const replyOf = new WeakMap<SDKMessage, TrackedReply>();

/**
 * Name the run that a buffered wake is about to get, and remember it with the reply. After a
 * restart, that run says whether the reply was shown or stopped. A wake that is not a reply yet, such
 * as the notice of a finished subagent, gets no name.
 */
export function nameWakeRun(
  buffered: ReadonlyArray<SDKMessage>,
  outsideMessageId: MessageId | undefined,
): { readonly messageId: MessageId } | undefined {
  const opening = buffered.find((message) => replyOf.has(message));
  const reply = opening === undefined ? undefined : replyOf.get(opening);
  if (reply === undefined) return undefined;
  const messageId =
    outsideMessageId ?? MessageId.make(`message:wake:${reply.sessionId}:${reply.startSeq}`);
  reply.store.setReplyMessage(reply, messageId);
  return { messageId };
}

/** A result ends Claude's turn, except the empty one that only reports a finished task. */
const endsTurn = ({ payload }: CloudEventEnvelope): boolean =>
  payload.type === "result" && payload.num_turns !== 0;

const isRootFrame = (message: SDKMessage): boolean =>
  !("parent_tool_use_id" in message) || message.parent_tool_use_id == null;

/**
 * Ends a reply that Claude gave up, for example because its VM went away, once another turn starts.
 * It names a prompt nobody sent, so that the run of a T3 message does not take it for its own result,
 * and counts no turns, so that ClaudeAdapter does not end the turn after it.
 */
export const cutOffResult = (sessionId: string): SDKMessage =>
  ({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 0,
    duration_ms: 0,
    duration_api_ms: 0,
    result: "",
    stop_reason: null,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
    session_id: sessionId,
    user_message_uuids: ["kiteport:cut-off"],
  }) as unknown as SDKMessage;

/** Ties the frames of an open session to the replies they belong to. */
export class ReplyTracker {
  private readonly store: CloudStore;
  private readonly sessionId: string;
  private reply: TrackedReply | undefined;

  constructor(store: CloudStore, sessionId: string) {
    this.store = store;
    this.sessionId = sessionId;
  }

  /** Whether this event shows that Claude gave up a reply stored up to `seq` and still to be shown. */
  givesUpReply(event: CloudEventEnvelope, seq: number): boolean {
    const { reply } = this;
    return (
      reply !== undefined &&
      reply.startSeq <= seq &&
      startsTurn(event) &&
      this.store
        .listUnshownReplies()
        .some((row) => row.sessionId === this.sessionId && row.startSeq === reply.startSeq)
    );
  }

  track(event: CloudEventEnvelope, frames: ReadonlyArray<SDKMessage>): void {
    if (startsTurn(event)) {
      const startSeq = Number(event.sequenceNum);
      this.reply = { store: this.store, sessionId: this.sessionId, startSeq };
    }
    if (this.reply !== undefined) {
      for (const frame of frames) if (isRootFrame(frame)) replyOf.set(frame, this.reply);
    }
    if (endsTurn(event)) this.reply = undefined;
  }
}

/** Whether buffered frames still wait for the result of the turn they are from. */
export function endsWithUnfinishedTurn(buffered: ReadonlyArray<SDKMessage>): boolean {
  const last = buffered.findLast(
    (message) => message.type === "result" || (message.type !== "system" && isRootFrame(message)),
  );
  return last !== undefined && last.type !== "result";
}

/** The frames ClaudeAdapter keeps for a queued wake; the others only matter while they are live. */
function isReplyFrame(message: SDKMessage): boolean {
  switch (message.type) {
    case "user":
    case "assistant":
    case "result":
      return true;
    default:
      return (
        message.type === "system" &&
        ["init", "task_started", "task_notification"].includes(message.subtype)
      );
  }
}

/** An unshown reply and the last event stored for its session when this server started. */
export interface StoredReply extends UnshownReply {
  readonly endSeq: number;
}

const storedFrames = new WeakSet<SDKMessage>();

/** Whether a frame was stored before the last restart, so Claude may not be working on it any more. */
export const isStoredFrame = (message: SDKMessage): boolean => storedFrames.has(message);

/** A stored reply as ClaudeAdapter would have buffered it, up to its result or what there is of it. */
export function readReply(store: CloudStore, reply: StoredReply, nativeSessionId: string) {
  const { sessionId, startSeq, endSeq } = reply;
  const prompts = new HeldOutsidePrompts((uuid) => store.isPromptShown(sessionId, uuid));
  const tracker = new ReplyTracker(store, sessionId);
  const frames: Array<SDKMessage> = [];
  let finished = false;
  for (const event of store.getEvents(sessionId)) {
    const seq = Number(event.sequenceNum);
    if (seq > endSeq) break;
    if (seq > startSeq && startsTurn(event)) {
      if (frames.some((frame) => frame.type !== "system")) {
        frames.push(cutOffResult(nativeSessionId));
      }
      finished = true;
      break;
    }
    const eventFrames = prompts.framesOf(event, (payload) =>
      toSdkMessage(payload, nativeSessionId),
    );
    if (seq < startSeq) continue;
    tracker.track(event, eventFrames);
    frames.push(...eventFrames.filter(isReplyFrame));
    if (endsTurn(event)) {
      finished = true;
      break;
    }
  }
  for (const frame of frames) storedFrames.add(frame);
  return { frames, finished };
}

/** The ids T3 stores with the thread items it makes from Claude's own frames. */
export function replyItemIds(frames: ReadonlyArray<SDKMessage>): ReadonlyArray<string> {
  return frames.flatMap((frame) => {
    if (frame.type !== "assistant" || !isRootFrame(frame)) return [];
    const { content, id } = frame.message;
    const toolUses = Array.isArray(content)
      ? content.flatMap((block) => (block.type === "tool_use" ? [block.id] : []))
      : [];
    return [frame.uuid, id, ...toolUses];
  });
}

interface StoredReplyRun {
  readonly messageId: MessageId;
  readonly readFrames: (nativeSessionId: string) => ReadonlyArray<SDKMessage>;
}

/** The runs that will show stored replies, until they start. */
export const storedReplyRuns = new Map<ThreadId, StoredReplyRun>();

/** Whether a run for stored replies is still to come. It also shows a wake that arrives before it. */
export const awaitsStoredReplies = (threadId: ThreadId): boolean => storedReplyRuns.has(threadId);

/** The stored replies this turn was started for; empty for any other turn. */
export function takeStoredReplies(
  turn: ProviderAdapterTurnInput,
  nativeSessionId: string,
): ReadonlyArray<SDKMessage> {
  const run = storedReplyRuns.get(turn.threadId);
  if (run === undefined || run.messageId !== turn.message.messageId) return [];
  storedReplyRuns.delete(turn.threadId);
  return run.readFrames(nativeSessionId);
}
