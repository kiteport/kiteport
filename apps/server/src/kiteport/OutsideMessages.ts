import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  answeredPromptUuids,
  promptFromEvent,
  type CloudEventEnvelope,
  type CloudPrompt,
} from "@kiteport/claude-cloud";
import type { MessageId, ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { IdAllocatorV2Derive } from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterEvent,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

/**
 * Prompts sent to a thread's cloud session by anything but this Kiteport: claude.ai, a Claude app or
 * another Kiteport. Each is held until the worker names it as read, because that frame decides
 * where it belongs: `init` when Claude starts a turn for it, `status` when it joins the running one.
 */
export class HeldOutsidePrompts {
  private readonly held = new Map<string, readonly [CloudEventEnvelope, CloudPrompt]>();
  private readonly isShown: (uuid: string) => boolean;

  constructor(isShown: (uuid: string) => boolean) {
    this.isShown = isShown;
  }

  /** Keep the event back if it is an outside prompt. */
  hold(event: CloudEventEnvelope): boolean {
    const prompt = promptFromEvent(event);
    if (prompt === undefined || this.isShown(prompt.uuid)) return false;
    this.held.set(prompt.uuid, [event, prompt]);
    return true;
  }

  /** The held prompts this event answers, to hand over right before it. */
  release(event: CloudEventEnvelope): ReadonlyArray<readonly [CloudEventEnvelope, CloudPrompt]> {
    return answeredPromptUuids(event).flatMap((uuid) => {
      const entry = this.held.get(uuid);
      this.held.delete(uuid);
      return entry === undefined ? [] : [entry];
    });
  }

  /** What ClaudeAdapter gets for an event: the prompts it answers, then the event unless held. */
  framesOf(
    event: CloudEventEnvelope,
    toSdkMessage: (payload: CloudEventEnvelope["payload"]) => SDKMessage,
  ): ReadonlyArray<SDKMessage> {
    const frames = this.release(event).map(([held, prompt]) => {
      const message = toSdkMessage(held.payload);
      outsidePrompts.set(message, prompt);
      return message;
    });
    return this.hold(event) ? frames : [...frames, toSdkMessage(event.payload)];
  }
}

interface OutsidePrompt extends CloudPrompt {
  /** The message of the run this prompt opens, when that run was not named after the prompt. */
  readonly messageId?: MessageId;
}

/** Marks the frames that carry an outside prompt; ClaudeAdapter keeps frame identity throughout. */
const outsidePrompts = new WeakMap<SDKMessage, OutsidePrompt>();

export const outsidePromptOf = (message: SDKMessage): CloudPrompt | undefined =>
  outsidePrompts.get(message);

/** Show the outside prompt this frame carries, if any, as the opening message of its run. */
export function openRunWithPrompt(message: SDKMessage, messageId: MessageId): void {
  const prompt = outsidePrompts.get(message);
  if (prompt !== undefined) outsidePrompts.set(message, { ...prompt, messageId });
}

const messageIdOf = (
  derive: IdAllocatorV2Derive,
  driver: ProviderDriverKind,
  prompt: OutsidePrompt,
): MessageId =>
  prompt.messageId ?? derive.messageFromProviderItem({ driver, nativeItemId: prompt.uuid });

/**
 * Whether a wake answers an outside prompt or shows a reply from before a restart. Only those take
 * their message id from a provider item, and the id is stored with the message, so this also holds
 * for a wake that waited in the queue.
 */
export const isOutsideWake = (messageId: MessageId): boolean =>
  messageId.startsWith("message:provider:");

/**
 * Whether a buffered frame says what woke Claude. A subagent's own frames and task starts do not, nor
 * does the empty result of a finished task, which ends no turn.
 */
function opensWake(message: SDKMessage): boolean {
  switch (message.type) {
    case "system":
      return message.subtype === "init" || message.subtype === "task_notification";
    case "user":
    case "assistant":
      return message.parent_tool_use_id == null;
    default:
      return message.type === "result" && message.num_turns !== 0;
  }
}

/** The outside prompt these buffered frames answer; undefined when something else woke Claude. */
function openingPrompt(buffered: ReadonlyArray<SDKMessage>): OutsidePrompt | undefined {
  const first = buffered.find(opensWake);
  return first === undefined ? undefined : outsidePrompts.get(first);
}

export const opensWithOutsidePrompt = (buffered: ReadonlyArray<SDKMessage>): boolean =>
  openingPrompt(buffered) !== undefined;

/**
 * How to open the run of a wake that answers an outside prompt; undefined for any other wake. T3
 * queues it as the wake it is, so Stop and a restart treat it like one. `showOutsidePrompt` turns
 * its opening message into the user's when the run starts.
 */
export function outsideWakeRequest(input: {
  readonly derive: IdAllocatorV2Derive;
  readonly driver: ProviderDriverKind;
  readonly buffered: ReadonlyArray<SDKMessage>;
}): Pick<ProviderContinuationRequest, "messageId" | "detail"> | undefined {
  const prompt = openingPrompt(input.buffered);
  if (prompt === undefined) return undefined;
  return { messageId: messageIdOf(input.derive, input.driver, prompt), detail: prompt.text };
}

/**
 * Show an outside prompt in the turn that answers it, as the user's message. The one that opened
 * the run replaces its notification, which shares its ids and keeps its place at the top.
 */
export const showOutsidePrompt = Effect.fnUntraced(function* (input: {
  readonly derive: IdAllocatorV2Derive;
  readonly driver: ProviderDriverKind;
  readonly message: SDKMessage;
  readonly turn: ProviderAdapterTurnInput;
  readonly providerTurnId: ProviderTurnId;
  readonly ordinal: (nativeItemId: string) => Effect.Effect<number>;
  readonly emit: (event: ProviderAdapterEvent) => Effect.Effect<unknown>;
}) {
  const { derive, driver, turn } = input;
  const prompt = outsidePrompts.get(input.message);
  if (prompt === undefined) return;
  const messageId = messageIdOf(derive, driver, prompt);
  const now = yield* DateTime.now;
  const shared = {
    createdBy: "user",
    creationSource: "provider",
    threadId: turn.threadId,
    runId: turn.runId,
    nodeId: turn.rootNodeId,
    text: prompt.text,
    attachments: [],
    updatedAt: now,
  } as const;
  yield* input.emit({
    type: "message.updated",
    driver,
    message: { ...shared, id: messageId, role: "user", streaming: false, createdAt: now },
  });
  yield* input.emit({
    type: "turn_item.updated",
    driver,
    turnItem: {
      ...shared,
      id: derive.userTurnItem({ messageId }),
      type: "user_message",
      messageId,
      inputIntent: turn.message.messageId === messageId ? "turn_start" : "steer",
      providerThreadId: turn.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef: { driver, nativeId: prompt.uuid, strength: "strong" },
      parentItemId: null,
      ordinal: yield* input.ordinal(prompt.uuid),
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
    },
  });
});
