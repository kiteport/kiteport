/** Wire types observed from api.anthropic.com (Dec 2026). Kept loose: the API is undocumented. */

import { ClaudeCloudError } from "./errors.ts";

export interface CloudEnvironment {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly archived: boolean;
  readonly configType: string | undefined;
  readonly networking: string | undefined;
  readonly raw: Record<string, unknown>;
}

export interface CloudSessionSource {
  readonly type: "git_repository" | string;
  readonly url?: string;
  readonly revision?: string;
}

export interface CloudSessionOutcome {
  readonly type: "git_repository" | string;
  readonly git_info?: {
    readonly type?: string;
    readonly repo?: string;
    readonly branches?: string[];
  };
}

export interface CloudSessionConfig {
  readonly model?: string;
  readonly origin?: string;
  readonly cwd?: string;
  readonly sources?: ReadonlyArray<CloudSessionSource>;
  readonly outcomes?: ReadonlyArray<CloudSessionOutcome>;
}

export interface CloudSessionExternalMetadata {
  readonly context_usage?: { readonly max_tokens?: number; readonly used_tokens?: number };
  readonly rate_limit_info?: Record<string, unknown>;
  readonly post_turn_summary?: Record<string, unknown>;
  readonly open_ask?: Record<string, unknown>;
  readonly container_cc_version?: string;
  readonly last_served_model?: string;
  readonly turn?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface CloudSession {
  readonly id: string;
  readonly title?: string;
  readonly status?: string;
  readonly statusBucket?: string;
  readonly workerStatus?: string;
  readonly connectionStatus?: string;
  readonly environmentId?: string;
  readonly environmentKind?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly lastEventAt?: string;
  readonly sessionUrl?: string;
  readonly config?: CloudSessionConfig;
  readonly externalMetadata?: CloudSessionExternalMetadata;
  readonly tags?: ReadonlyArray<string>;
  readonly unread?: boolean;
  readonly raw: Record<string, unknown>;
}

export interface CloudEventEnvelope {
  readonly eventId: string;
  readonly eventType: string;
  readonly sequenceNum: string;
  readonly source?: string;
  readonly createdAt?: string;
  readonly payload: Record<string, unknown>;
  readonly raw: Record<string, unknown>;
}

export interface CloudEventAck {
  readonly eventId: string;
  readonly sequenceNum: string;
  readonly duplicate: boolean;
}

export const CLOUD_SUPPORTED_IMAGE_MEDIA_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
export type CloudSupportedImageMediaType = (typeof CLOUD_SUPPORTED_IMAGE_MEDIA_TYPES)[number];

const cloudSupportedImageMediaTypes = new Set<string>(CLOUD_SUPPORTED_IMAGE_MEDIA_TYPES);

/**
 * A cloud user-event content block. The cloud worker accepts text, image and tool_result blocks
 * (document blocks are silently ignored and PDFs must be sent as text when needed).
 */
export interface CloudTextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface CloudImageSource {
  readonly type: "base64";
  readonly media_type: CloudSupportedImageMediaType;
  readonly data: string;
}

export interface CloudImageContentBlock {
  readonly type: "image";
  readonly source: CloudImageSource;
}

export type CloudToolResultContent =
  | string
  | ReadonlyArray<CloudTextContentBlock | CloudImageContentBlock>;

export interface CloudToolResultContentBlock {
  readonly type: "tool_result";
  readonly tool_use_id: string;
  readonly content?: CloudToolResultContent;
  readonly is_error?: boolean;
}

export type CloudContentBlock =
  | CloudTextContentBlock
  | CloudImageContentBlock
  | CloudToolResultContentBlock;

/** A stream-json user message payload content array, as posted to /v1/code/sessions/{id}/events. */
export type CloudMessageContent = ReadonlyArray<CloudContentBlock>;

export interface CloudUserPayload {
  readonly type: "user";
  readonly uuid: string;
  readonly message: {
    readonly role: "user";
    readonly content: CloudMessageContent;
  };
  readonly parent_tool_use_id?: string | null;
  readonly session_id?: string;
  readonly [key: string]: unknown;
}

function normalizeCloudContentBlock(raw: unknown, index: number): CloudContentBlock {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ClaudeCloudError("protocol", `Cloud user content block ${index} must be an object.`);
  }
  const block = raw as Record<string, unknown>;
  switch (block.type) {
    case "text": {
      if (typeof block.text !== "string") {
        throw new ClaudeCloudError(
          "protocol",
          `Cloud user content block ${index} (text) is missing a text string.`,
        );
      }
      return { type: "text", text: block.text };
    }
    case "image": {
      const source = block.source;
      if (source === null || typeof source !== "object" || Array.isArray(source)) {
        throw new ClaudeCloudError(
          "protocol",
          `Cloud image content block ${index} is missing a base64 source.`,
        );
      }
      const imageSource = source as Record<string, unknown>;
      const mediaType =
        typeof imageSource.media_type === "string"
          ? imageSource.media_type.toLowerCase()
          : undefined;
      if (imageSource.type !== "base64" || mediaType === undefined) {
        throw new ClaudeCloudError(
          "protocol",
          `Cloud image content block ${index} must use a base64 source with a media_type.`,
        );
      }
      if (!cloudSupportedImageMediaTypes.has(mediaType)) {
        throw new ClaudeCloudError(
          "protocol",
          `Unsupported cloud image media type '${imageSource.media_type}'. Supported types: ${CLOUD_SUPPORTED_IMAGE_MEDIA_TYPES.map((type) => type.slice("image/".length)).join(", ")}.`,
        );
      }
      if (typeof imageSource.data !== "string" || imageSource.data.length === 0) {
        throw new ClaudeCloudError(
          "protocol",
          `Cloud image content block ${index} is missing base64 data.`,
        );
      }
      if (imageSource.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(imageSource.data)) {
        throw new ClaudeCloudError(
          "protocol",
          `Cloud image content block ${index} has invalid base64 data.`,
        );
      }
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: mediaType as CloudSupportedImageMediaType,
          data: imageSource.data,
        },
      };
    }
    case "tool_result": {
      if (typeof block.tool_use_id !== "string" || block.tool_use_id.length === 0) {
        throw new ClaudeCloudError(
          "protocol",
          `Cloud tool_result content block ${index} is missing tool_use_id.`,
        );
      }
      return {
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        ...(typeof block.content === "string" ||
        (Array.isArray(block.content) &&
          block.content.every(
            (entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry),
          ))
          ? { content: block.content as CloudToolResultContent }
          : {}),
        ...(typeof block.is_error === "boolean" ? { is_error: block.is_error } : {}),
      };
    }
    default:
      throw new ClaudeCloudError(
        "protocol",
        `Unsupported cloud user content block type '${String(block.type)}'. Supported types: text, image, tool_result.`,
      );
  }
}

/** Normalize SDK/API user-message content into the cloud worker's accepted content blocks. */
export function normalizeCloudMessageContent(content: unknown): CloudMessageContent {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) {
    throw new ClaudeCloudError(
      "protocol",
      "Cloud user message content must be a string or an array of content blocks.",
    );
  }
  return content.map((block, index) => normalizeCloudContentBlock(block, index));
}

export interface CreateCloudSessionInput {
  readonly environmentId: string;
  readonly model?: string;
  readonly title?: string;
  readonly sources?: ReadonlyArray<CloudSessionSource>;
  readonly outcomes?: ReadonlyArray<CloudSessionOutcome>;
  readonly tags?: ReadonlyArray<string>;
  readonly events?: ReadonlyArray<unknown>;
  readonly sessionContext?: Record<string, unknown>;
}

export interface CloudEnvironmentProviderState {
  readonly status?: string;
  readonly workerStatus?: string;
  readonly connectionStatus?: string;
  readonly openAsk?: Record<string, unknown>;
}

/** Normalize a raw session object returned by list/get/create endpoints. */
export function normalizeSession(raw: Record<string, unknown>): CloudSession {
  const responseShape = raw.response_shape;
  const source =
    responseShape !== null && typeof responseShape === "object"
      ? (responseShape as Record<string, unknown>)
      : raw;
  // The create response names it `session_context`; every later answer names it `config`.
  const rawConfig = source.config ?? source.session_context;
  const config =
    rawConfig !== null && typeof rawConfig === "object"
      ? (rawConfig as CloudSessionConfig)
      : undefined;
  const ext =
    source.external_metadata !== null && typeof source.external_metadata === "object"
      ? (source.external_metadata as CloudSessionExternalMetadata)
      : undefined;
  const text = (key: string): string | undefined => {
    const value = source[key];
    return typeof value === "string" ? value : undefined;
  };
  const session = {
    id: text("id") ?? "",
    ...(text("title") !== undefined ? { title: text("title")! } : {}),
    ...(text("status") !== undefined ? { status: text("status")! } : {}),
    ...(text("status_bucket") !== undefined ? { statusBucket: text("status_bucket")! } : {}),
    ...(text("worker_status") !== undefined ? { workerStatus: text("worker_status")! } : {}),
    ...(text("connection_status") !== undefined
      ? { connectionStatus: text("connection_status")! }
      : {}),
    ...(text("environment_id") !== undefined ? { environmentId: text("environment_id")! } : {}),
    ...(text("environment_kind") !== undefined
      ? { environmentKind: text("environment_kind")! }
      : {}),
    ...(text("created_at") !== undefined ? { createdAt: text("created_at")! } : {}),
    ...(text("updated_at") !== undefined ? { updatedAt: text("updated_at")! } : {}),
    ...(text("last_event_at") !== undefined ? { lastEventAt: text("last_event_at")! } : {}),
    ...(text("session_url") !== undefined ? { sessionUrl: text("session_url")! } : {}),
    ...(config === undefined ? {} : { config }),
    ...(ext === undefined ? {} : { externalMetadata: ext }),
    ...(Array.isArray(source.tags)
      ? {
          tags: (source.tags as ReadonlyArray<unknown>).filter(
            (t): t is string => typeof t === "string",
          ),
        }
      : {}),
    ...(typeof source.unread === "boolean" ? { unread: source.unread } : {}),
    raw: source,
  } satisfies CloudSession;
  return session;
}

export function normalizeEvent(raw: Record<string, unknown>): CloudEventEnvelope | undefined {
  const sequenceNum = raw.sequence_num;
  const payload = raw.payload;
  if (sequenceNum === undefined || sequenceNum === null) return undefined;
  if (payload === null || typeof payload !== "object") return undefined;
  const seq = String(sequenceNum);
  if (!/^\d+$/.test(seq)) return undefined;
  const asString = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === "string" ? value : undefined;
  };
  return {
    eventId: asString("event_id") ?? seq,
    eventType: asString("event_type") ?? asString("type") ?? "unknown",
    sequenceNum: seq,
    ...(asString("source") !== undefined ? { source: asString("source")! } : {}),
    ...(asString("created_at") !== undefined ? { createdAt: asString("created_at")! } : {}),
    payload: payload as Record<string, unknown>,
    raw,
  };
}

export function normalizeEnvironment(raw: Record<string, unknown>): CloudEnvironment {
  const config =
    raw.config !== null && typeof raw.config === "object"
      ? (raw.config as Record<string, unknown>)
      : undefined;
  const networking =
    config?.networking !== null && typeof config?.networking === "object"
      ? (config.networking as Record<string, unknown>)
      : undefined;
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    name: typeof raw.name === "string" ? raw.name : "",
    description: typeof raw.description === "string" ? raw.description : "",
    archived: raw.archived_at !== null && raw.archived_at !== undefined,
    configType: typeof config?.type === "string" ? config.type : undefined,
    networking: typeof networking?.type === "string" ? networking.type : undefined,
    raw,
  };
}

/** The plan label the app shows for a Claude subscription type. */
export function planLabel(subscriptionType: string | undefined): string | undefined {
  if (!subscriptionType) return undefined;
  const normalized = subscriptionType.toLowerCase().replaceAll(/[\s_-]+/g, "");
  switch (normalized) {
    case "max":
    case "maxplan":
    case "max5":
    case "claudemaxsubscription":
    case "claudemax5xsubscription":
      return "Max";
    case "max20":
    case "claudemax20xsubscription":
      return "Ultra";
    case "pro":
    case "claudeprosubscription":
      return "Pro";
    case "team":
    case "claudeteamsubscription":
      return "Team";
    case "enterprise":
    case "claudeenterprisesubscription":
      return "Enterprise";
    case "free":
    case "claudefreesubscription":
      return "Free";
    default:
      return subscriptionType;
  }
}

/** Uuids of the prompts a worker event answers. A turn's first event names every prompt it read. */
export function answeredPromptUuids(event: CloudEventEnvelope): ReadonlyArray<string> {
  const { user_message_uuids: uuids, user_message_uuid: uuid } = event.payload;
  const named = Array.isArray(uuids) ? uuids : [uuid];
  return named.filter((value): value is string => typeof value === "string");
}

/** Whether this event starts one of Claude's turns. */
export function startsTurn(event: CloudEventEnvelope): boolean {
  const { type, subtype } = event.payload;
  return event.source !== "client" && type === "system" && subtype === "init";
}
