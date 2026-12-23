// oxlint-disable effecttsgo/node-builtin-import -- attachment mapping reads bounded local files synchronously for one user message
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  CloudContentBlock,
  CloudImageContentBlock,
  CloudMessageContent,
  CloudTextContentBlock,
  CloudToolResultContentBlock,
} from "@kiteport/claude-cloud";

/** Per-file text attachments larger than this are truncated in the cloud prompt. */
export const CLOUD_MAX_INLINE_TEXT_ATTACHMENT_BYTES = 512 * 1024;
/** Total text attachment bytes inlined into one cloud user message. */
export const CLOUD_MAX_INLINE_TEXT_TOTAL_BYTES = 1024 * 1024;

export interface CloudAttachmentMappingOptions {
  /**
   * T3's attachment directory. Markers outside this directory (and symlinks escaping it) are
   * never read, so user-authored text cannot make Kiteport upload arbitrary local files.
   */
  readonly attachmentsDir: string | undefined;
  readonly maxInlineTextBytes?: number | undefined;
  readonly maxInlineTextTotalBytes?: number | undefined;
}

interface AttachmentMarker {
  readonly type: string;
  readonly name: string;
  readonly path: string;
  readonly extractedTextPath: string | undefined;
}

interface MarkerState {
  readonly attachmentsDir: string | undefined;
  readonly markerPattern: RegExp | undefined;
  readonly maxInlineTextBytes: number;
  readonly remainingTextBytes: number;
  remainingTextBytesLeft: number;
  remainingImageMarkers: number;
  readonly imageBlocks: Array<{ readonly mediaType: string | undefined }>;
  readonly inlineBlocks: Array<CloudTextContentBlock>;
  droppedDocumentBlocks: number;
  notedDocumentAttachment: boolean;
}

const IMAGE_MEDIA_TYPES_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function attachmentMarkerPattern(attachmentsDir: string): RegExp {
  const directory = attachmentsDir.replace(/[\\/]+$/u, "");
  const prefix = escapeRegExp(directory);
  const separator = "[\\\\/]";
  const filename = "[A-Za-z0-9._-]+";
  // Matches upstream providerMessageTextWithAttachmentPaths markers with a saved path:
  // [Attached file "notes.txt" is saved at: /path/attachments/<id>.txt]
  return new RegExp(
    `\\[Attached ([A-Za-z0-9_-]+) "([\\s\\S]*?)" is saved at: (${prefix}${separator}${filename})(?: \\(text extracted to: (${prefix}${separator}${filename})\\))?\\]`,
    "gu",
  );
}

function imageMediaTypeOf(block: CloudContentBlock): string | undefined {
  if (block.type !== "image") return undefined;
  const source = (block as unknown as Record<string, unknown>).source;
  if (source === null || typeof source !== "object") return undefined;
  const mediaType = (source as Record<string, unknown>).media_type;
  return typeof mediaType === "string" ? mediaType.toLowerCase() : undefined;
}

function imageMediaTypeForAttachment(path: string, name: string): string | undefined {
  const fromPath = IMAGE_MEDIA_TYPES_BY_EXTENSION[NodePath.extname(path).toLowerCase()];
  if (fromPath !== undefined) return fromPath;
  return IMAGE_MEDIA_TYPES_BY_EXTENSION[NodePath.extname(name).toLowerCase()];
}

function countImageMarkers(blocks: ReadonlyArray<unknown>, pattern: RegExp | undefined): number {
  if (pattern === undefined) return 0;
  let count = 0;
  for (const raw of blocks) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const block = raw as Record<string, unknown>;
    if (block.type !== "text" || typeof block.text !== "string") continue;
    const matcher = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = matcher.exec(block.text)) !== null) {
      if (match[1] === "image") count += 1;
    }
  }
  return count;
}

function resolveSafeAttachmentFile(candidate: string, attachmentsDir: string): string | undefined {
  const directory = NodePath.resolve(attachmentsDir);
  const resolved = NodePath.resolve(candidate);
  if (NodePath.dirname(resolved) !== directory) return undefined;
  try {
    const realDirectory = NodeFS.realpathSync(directory);
    const realFile = NodeFS.realpathSync(resolved);
    if (NodePath.dirname(realFile) !== realDirectory) return undefined;
    const stat = NodeFS.statSync(realFile);
    return stat.isFile() ? realFile : undefined;
  } catch {
    return undefined;
  }
}

function readPrefix(path: string, bytesToRead: number): Buffer {
  if (bytesToRead <= 0) return Buffer.alloc(0);
  const fd = NodeFS.openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let offset = 0;
    while (offset < bytesToRead) {
      const read = NodeFS.readSync(fd, buffer, offset, bytesToRead - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return offset === bytesToRead ? buffer : buffer.subarray(0, offset);
  } finally {
    NodeFS.closeSync(fd);
  }
}

function isProbablyText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  let controls = 0;
  let replacements = 0;
  for (const character of decoded) {
    if (character === "\uFFFD") {
      replacements += 1;
      continue;
    }
    const code = character.codePointAt(0)!;
    if (
      code < 0x20 &&
      character !== "\n" &&
      character !== "\r" &&
      character !== "\t" &&
      character !== "\f" &&
      character !== "\b"
    ) {
      controls += 1;
    }
  }
  const length = Math.max(decoded.length, 1);
  if (replacements > 0 && (replacements / length > 0.01 || replacements > 1)) return false;
  return controls / length <= 0.02;
}

function decodeText(bytes: Buffer, truncated: boolean): string {
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return truncated && decoded.endsWith("\uFFFD") ? decoded.slice(0, -1) : decoded;
}

function inlineTextFile(input: {
  readonly name: string;
  readonly filePath: string;
  readonly extracted: boolean;
  readonly state: MarkerState;
}): { readonly replacement: string } {
  const { name, filePath, extracted, state } = input;
  let size: number;
  try {
    size = NodeFS.statSync(filePath).size;
  } catch {
    return { replacement: `[Attached file "${name}" is unavailable to the cloud session.]` };
  }
  const remaining = state.remainingTextBytesLeft;
  if (remaining <= 0) {
    return {
      replacement: `[Attached file "${name}" (${size} bytes) was not included because the cloud message text attachment budget (${state.remainingTextBytes} bytes) is exhausted.]`,
    };
  }
  const allowance = Math.min(state.maxInlineTextBytes, remaining);
  const truncated = size > allowance;
  const readBytes = Math.min(size, allowance);
  let bytes: Buffer;
  try {
    bytes = readPrefix(filePath, readBytes);
  } catch {
    return { replacement: `[Attached file "${name}" is unavailable to the cloud session.]` };
  }
  if (!extracted && !isProbablyText(bytes)) {
    return {
      replacement: `[Attached file "${name}" (${size} bytes) is not a text file; cloud messages do not support binary file attachments beyond images.]`,
    };
  }
  const content = decodeText(bytes, truncated);
  state.remainingTextBytesLeft -= bytes.length;
  const header = extracted
    ? `[Attached file "${name}" (text extracted from the document${truncated ? `, showing the first ${bytes.length} of ${size} bytes` : ""})]`
    : `[Attached file "${name}"${truncated ? ` (showing the first ${bytes.length} of ${size} bytes)` : ` (${size} bytes)`}]`;
  const truncationNotice = truncated
    ? `\n\n[Attachment "${name}" was truncated to fit the cloud message text attachment budget.]`
    : "";
  state.inlineBlocks.push({
    type: "text",
    text: `${header}\n${content}${truncationNotice}`,
  });
  return {
    replacement: `[Attached file "${name}" follows${truncated ? " (truncated)" : ""}.]`,
  };
}

function mapMarker(marker: AttachmentMarker, state: MarkerState): string {
  const { type, name, path, extractedTextPath } = marker;
  if (type === "image") {
    state.remainingImageMarkers -= 1;
    const remainingMarkersIncludingCurrent = state.remainingImageMarkers + 1;
    const expected = imageMediaTypeForAttachment(path, name);
    const next = state.imageBlocks[0];
    let included = false;
    if (next !== undefined) {
      const countsMatch = state.imageBlocks.length === remainingMarkersIncludingCurrent;
      const matches =
        expected === undefined || next.mediaType === undefined || next.mediaType === expected;
      if (countsMatch || matches) {
        state.imageBlocks.shift();
        included = true;
      }
    }
    return included
      ? `[Attached image "${name}"]`
      : `[Attached image "${name}" was not sent to the cloud session (local image attachment budget exceeded).]`;
  }

  if (state.attachmentsDir === undefined) {
    return `[Attached ${type} "${name}" is not available to the cloud session.]`;
  }
  const attachmentsDir = state.attachmentsDir;
  if (extractedTextPath !== undefined) {
    const extractedFile = resolveSafeAttachmentFile(extractedTextPath, attachmentsDir);
    if (extractedFile !== undefined) {
      return inlineTextFile({ name, filePath: extractedFile, extracted: true, state }).replacement;
    }
  }
  const file = resolveSafeAttachmentFile(path, attachmentsDir);
  if (file === undefined) {
    return `[Attached ${type} "${name}" is unavailable to the cloud session.]`;
  }
  if (NodePath.extname(path).toLowerCase() === ".pdf") {
    state.notedDocumentAttachment = true;
    return `[Attached file "${name}" (PDF) is not supported in cloud message content yet; only images and text files are sent.]`;
  }
  return inlineTextFile({ name, filePath: file, extracted: false, state }).replacement;
}

function rewriteTextMarkers(text: string, pattern: RegExp | undefined, state: MarkerState): string {
  if (pattern === undefined) return text;
  const matcher = new RegExp(pattern.source, pattern.flags);
  let output = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    output += text.slice(lastIndex, match.index);
    const marker: AttachmentMarker = {
      type: match[1]!,
      name: match[2]!,
      path: match[3]!,
      extractedTextPath: match[4],
    };
    output += mapMarker(marker, state);
    lastIndex = match.index + match[0].length;
  }
  output += text.slice(lastIndex);
  return output;
}

/** Map T3/Agent SDK user content into cloud text/image/tool_result blocks with honest degradation. */
export function mapCloudUserContent(
  content: unknown,
  options: CloudAttachmentMappingOptions,
): CloudMessageContent {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) {
    throw new Error("Cloud user message content must be a string or an array of content blocks.");
  }
  const attachmentsDir =
    options.attachmentsDir === undefined ? undefined : NodePath.resolve(options.attachmentsDir);
  const markerPattern =
    attachmentsDir === undefined ? undefined : attachmentMarkerPattern(attachmentsDir);
  const imageBlocks = content
    .filter((block): block is CloudContentBlock => {
      return (
        block !== null &&
        typeof block === "object" &&
        !Array.isArray(block) &&
        (block as { type?: unknown }).type === "image"
      );
    })
    .map((block) => ({ mediaType: imageMediaTypeOf(block) }));
  const state: MarkerState = {
    attachmentsDir,
    markerPattern,
    maxInlineTextBytes: options.maxInlineTextBytes ?? CLOUD_MAX_INLINE_TEXT_ATTACHMENT_BYTES,
    remainingTextBytes: options.maxInlineTextTotalBytes ?? CLOUD_MAX_INLINE_TEXT_TOTAL_BYTES,
    remainingTextBytesLeft: 0,
    remainingImageMarkers: countImageMarkers(content, markerPattern),
    imageBlocks,
    inlineBlocks: [],
    droppedDocumentBlocks: 0,
    notedDocumentAttachment: false,
  };
  state.remainingTextBytesLeft = state.remainingTextBytes;

  const blocks: Array<CloudContentBlock> = [];
  for (const raw of content) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Cloud user message content blocks must be objects.");
    }
    const block = raw as Record<string, unknown>;
    switch (block.type) {
      case "text": {
        if (typeof block.text !== "string") {
          throw new Error("Cloud user text content block is missing a text string.");
        }
        blocks.push({
          type: "text",
          text: rewriteTextMarkers(block.text, markerPattern, state),
        });
        break;
      }
      case "image": {
        blocks.push(block as unknown as CloudImageContentBlock);
        break;
      }
      case "document": {
        state.droppedDocumentBlocks += 1;
        break;
      }
      case "tool_result": {
        blocks.push(block as unknown as CloudToolResultContentBlock);
        break;
      }
      default: {
        throw new Error(
          `Unsupported cloud user content block type '${String(block.type)}'. Supported types: text, image, tool_result.`,
        );
      }
    }
  }
  if (state.droppedDocumentBlocks > 0 && !state.notedDocumentAttachment) {
    blocks.push({
      type: "text",
      text: "[A PDF attachment was omitted because cloud sessions do not accept document content blocks.]",
    });
  }
  blocks.push(...state.inlineBlocks);
  return blocks;
}

/** Prepare an Agent SDK stream-json user message for sendSdkUserMessage. */
export function prepareCloudSdkUserMessage(
  message: Record<string, unknown>,
  options: CloudAttachmentMappingOptions,
): Record<string, unknown> {
  const rawMessage = message.message;
  if (rawMessage === null || typeof rawMessage !== "object" || Array.isArray(rawMessage)) {
    return message;
  }
  const sdkMessage = rawMessage as Record<string, unknown>;
  return {
    ...message,
    message: {
      ...sdkMessage,
      content: mapCloudUserContent(sdkMessage.content, options),
    },
  };
}
