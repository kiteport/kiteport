import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  startsTurn,
  type CloudEventEnvelope,
  type CloudStore,
  type UnshownReply,
} from "@kiteport/claude-cloud";
import type { MessageId, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";

import { HeldOutsidePrompts } from "./OutsideMessages.ts";

/**
 * Replies to something other than a T3 message: a prompt from claude.ai, or a background wake. The
 * event store counts one as unshown until a run shows it. ClaudeAdapter keeps it only in memory while
 * that run is queued, so after a restart `StoredReplyRuns` gives it a new one and
 * `takeStoredReplies` hands it over.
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

/** What to do once a run shows a frame; ClaudeAdapter keeps frame identity throughout. */
const onShown = new WeakMap<SDKMessage, () => void>();

/** ClaudeAdapter handles this frame in a run, so the reply it belongs to needs no other one. */
export function frameShown(message: SDKMessage, turn: ProviderAdapterTurnInput): void {
  // The run of a T3 message also handles the `init` of a reply that it may not go on to show.
  if (message.type === "system" && turn.message.creationSource !== "provider") return;
  onShown.get(message)?.();
}

/** A result ends Claude's turn, except the empty one that only reports a finished task. */
const endsTurn = ({ payload }: CloudEventEnvelope): boolean =>
  payload.type === "result" && payload.num_turns !== 0;

const isRootFrame = (message: SDKMessage): boolean =>
  !("parent_tool_use_id" in message) || message.parent_tool_use_id == null;

/** Ties the frames of an open session to the replies they show. */
export class ReplyTracker {
  private readonly store: CloudStore;
  private readonly sessionId: string;
  private shown: (() => void) | undefined;

  constructor(store: CloudStore, sessionId: string) {
    this.store = store;
    this.sessionId = sessionId;
  }

  track(event: CloudEventEnvelope, frames: ReadonlyArray<SDKMessage>): void {
    if (startsTurn(event)) {
      const reply = { sessionId: this.sessionId, startSeq: Number(event.sequenceNum) };
      let marked = false;
      this.shown = () => {
        if (!marked) this.store.markReplyShown(reply);
        marked = true;
      };
    }
    if (this.shown !== undefined) {
      for (const frame of frames) if (isRootFrame(frame)) onShown.set(frame, this.shown);
    }
    if (endsTurn(event)) this.shown = undefined;
  }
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
  const hasContent = frames.some(
    (frame) => (frame.type === "assistant" || frame.type === "user") && isRootFrame(frame),
  );
  return { frames, finished, hasContent };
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
