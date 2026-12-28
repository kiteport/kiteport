// oxlint-disable effecttsgo/node-builtin-import -- tests create temporary attachment directories and files synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { attachmentRelativePath } from "../attachmentStore.ts";
import {
  CLOUD_MAX_INLINE_TEXT_ATTACHMENT_BYTES,
  mapCloudUserContent,
  prepareCloudSdkUserMessage,
} from "./CloudAttachments.ts";

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-attachments-"));
  try {
    return run(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function markerFor(type: string, name: string, path: string, extracted?: string): string {
  return `[Attached ${type} "${name}" is saved at: ${path}${extracted === undefined ? "" : ` (text extracted to: ${extracted})`}]`;
}

const PNG_BLOCK = {
  type: "image" as const,
  source: { type: "base64" as const, media_type: "image/png" as const, data: "AQIDBA==" },
};

describe("CloudAttachments", () => {
  it("maps image blocks and strips local attachment paths from markers", () =>
    withTempDir((dir) => {
      const imagePath = NodePath.join(dir, "thread-1-11111111-1111-4111-8111-111111111111.png");
      NodeFS.writeFileSync(imagePath, Buffer.from([1, 2, 3, 4]));
      const content = [
        PNG_BLOCK,
        {
          type: "text",
          text: `What is in this image?\n\n${markerFor("image", "diagram.png", imagePath)}`,
        },
      ];
      const mapped = mapCloudUserContent(content, { attachmentsDir: dir });
      expect(mapped).toEqual([
        PNG_BLOCK,
        { type: "text", text: 'What is in this image?\n\n[Attached image "diagram.png"]' },
      ]);
      expect(JSON.stringify(mapped)).not.toContain(dir);
    }));

  it("inlines text file attachments as text content blocks", () =>
    withTempDir((dir) => {
      const filePath = NodePath.join(dir, "notes.txt");
      NodeFS.writeFileSync(filePath, "alpha\nbeta\n");
      const mapped = mapCloudUserContent(
        [
          {
            type: "text",
            text: `Read this\n\n${markerFor("file", "notes.txt", filePath)}`,
          },
        ],
        { attachmentsDir: dir },
      );
      expect(mapped).toEqual([
        { type: "text", text: 'Read this\n\n[Attached file "notes.txt" follows.]' },
        {
          type: "text",
          text: '[Attached file "notes.txt" (11 bytes)]\nalpha\nbeta\n',
        },
      ]);
      expect(JSON.stringify(mapped)).not.toContain(dir);
    }));

  it("truncates oversized text files with an honest notice", () =>
    withTempDir((dir) => {
      const filePath = NodePath.join(dir, "large.txt");
      NodeFS.writeFileSync(filePath, "0123456789");
      const mapped = mapCloudUserContent(
        [{ type: "text", text: markerFor("file", "large.txt", filePath) }],
        { attachmentsDir: dir, maxInlineTextBytes: 4, maxInlineTextTotalBytes: 100 },
      );
      expect(mapped).toEqual([
        { type: "text", text: '[Attached file "large.txt" follows (truncated).]' },
        {
          type: "text",
          text: '[Attached file "large.txt" (showing the first 4 of 10 bytes)]\n0123\n\n[Attachment "large.txt" was truncated to fit the cloud message text attachment budget.]',
        },
      ]);
    }));

  it("exhausts the total inline text budget honestly", () =>
    withTempDir((dir) => {
      const first = NodePath.join(dir, "first.txt");
      const second = NodePath.join(dir, "second.txt");
      NodeFS.writeFileSync(first, "abc");
      NodeFS.writeFileSync(second, "def");
      const mapped = mapCloudUserContent(
        [
          {
            type: "text",
            text: `${markerFor("file", "first.txt", first)}\n\n${markerFor("file", "second.txt", second)}`,
          },
        ],
        { attachmentsDir: dir, maxInlineTextTotalBytes: 3 },
      );
      expect(mapped[0]).toEqual({
        type: "text",
        text: '[Attached file "first.txt" follows.]\n\n[Attached file "second.txt" (3 bytes) was not included because the cloud message text attachment budget (3 bytes) is exhausted.]',
      });
      expect(mapped[1]).toEqual({
        type: "text",
        text: '[Attached file "first.txt" (3 bytes)]\nabc',
      });
      expect(mapped).toHaveLength(2);
    }));

  it("degrades binary files and PDFs without pretending the cloud VM can read them", () =>
    withTempDir((dir) => {
      const binary = NodePath.join(dir, "data.bin");
      const pdf = NodePath.join(dir, "report.pdf");
      NodeFS.writeFileSync(binary, Buffer.from([0, 1, 2, 3]));
      NodeFS.writeFileSync(pdf, Buffer.from("%PDF-1.7\n"));
      const mapped = mapCloudUserContent(
        [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjcK" },
          },
          {
            type: "text",
            text: `${markerFor("file", "data.bin", binary)}\n\n${markerFor("file", "report.pdf", pdf)}`,
          },
        ],
        { attachmentsDir: dir },
      );
      expect(mapped).toHaveLength(1);
      expect(mapped[0]).toEqual({
        type: "text",
        text: '[Attached file "data.bin" (4 bytes) is not a text file; cloud messages do not support binary file attachments beyond images.]\n\n[Attached file "report.pdf" (PDF) is not supported in cloud message content yet; only images and text files are sent.]',
      });
    }));

  it("inlines extracted text sidecars for office documents", () =>
    withTempDir((dir) => {
      const docx = NodePath.join(dir, "book.docx");
      const sidecar = `${docx}.txt-v5`;
      NodeFS.writeFileSync(docx, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      NodeFS.writeFileSync(sidecar, "Chapter one extracted text");
      const mapped = mapCloudUserContent(
        [{ type: "text", text: markerFor("file", "book.docx", docx, sidecar) }],
        { attachmentsDir: dir },
      );
      expect(mapped).toEqual([
        { type: "text", text: '[Attached file "book.docx" follows.]' },
        {
          type: "text",
          text: '[Attached file "book.docx" (text extracted from the document)]\nChapter one extracted text',
        },
      ]);
    }));

  it("keeps unavailable attachments honest and does not read paths outside attachmentsDir", () =>
    withTempDir((dir) => {
      const missing = NodePath.join(dir, "missing.txt");
      const outside = `\n\n${markerFor("file", "passwd", "/etc/passwd")}`;
      const mapped = mapCloudUserContent(
        [{ type: "text", text: `${markerFor("file", "missing.txt", missing)}${outside}` }],
        { attachmentsDir: dir },
      );
      expect(mapped).toEqual([
        {
          type: "text",
          text: `[Attached file "missing.txt" is unavailable to the cloud session.]${outside}`,
        },
      ]);
    }));

  it("does not follow symlinks that escape attachmentsDir", () =>
    withTempDir((dir) => {
      const parent = NodePath.dirname(dir);
      const secret = NodePath.join(parent, `kiteport-secret-${process.pid}.txt`);
      const link = NodePath.join(dir, "secret.txt");
      NodeFS.writeFileSync(secret, "TOP SECRET");
      try {
        NodeFS.symlinkSync(secret, link);
        const mapped = mapCloudUserContent(
          [{ type: "text", text: markerFor("file", "secret.txt", link) }],
          { attachmentsDir: dir },
        );
        expect(mapped).toEqual([
          {
            type: "text",
            text: '[Attached file "secret.txt" is unavailable to the cloud session.]',
          },
        ]);
        expect(JSON.stringify(mapped)).not.toContain("TOP SECRET");
      } finally {
        NodeFS.rmSync(secret, { force: true });
      }
    }));

  it.effect("recognizes markers produced by providerMessageTextWithAttachmentPaths", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-attachments-"));
    return Effect.gen(function* () {
      const attachment = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("thread-1-11111111-1111-4111-8111-111111111111"),
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 17,
      });
      const filePath = NodePath.join(dir, attachmentRelativePath(attachment)!);
      NodeFS.writeFileSync(filePath, "upstream marker!");
      const text = yield* providerMessageTextWithAttachmentPaths({
        text: "Inspect this",
        attachments: [attachment],
        resolveAttachmentPath: () => filePath,
      });
      expect(text).toContain(markerFor("file", "notes.txt", filePath));
      const mapped = mapCloudUserContent([{ type: "text", text }], { attachmentsDir: dir });
      expect(mapped).toHaveLength(2);
      expect((mapped[1] as { text: string }).text).toContain("upstream marker!");
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  });

  it("reports images skipped by the host attachment budget honestly", () =>
    withTempDir((dir) => {
      const first = NodePath.join(dir, "first.png");
      const second = NodePath.join(dir, "second.png");
      NodeFS.writeFileSync(first, Buffer.from([1]));
      NodeFS.writeFileSync(second, Buffer.from([2]));
      const mapped = mapCloudUserContent(
        [
          PNG_BLOCK,
          {
            type: "text",
            text: `${markerFor("image", "first.png", first)}\n\n${markerFor("image", "second.png", second)}`,
          },
        ],
        { attachmentsDir: dir },
      );
      expect(mapped).toEqual([
        PNG_BLOCK,
        {
          type: "text",
          text: '[Attached image "first.png"]\n\n[Attached image "second.png" was not sent to the cloud session (local image attachment budget exceeded).]',
        },
      ]);
    }));

  it("prepares SDK user messages while preserving envelope fields", () =>
    withTempDir((dir) => {
      const image = ChatImageAttachment.make({
        type: "image",
        id: ChatAttachmentId.make("thread-1-11111111-1111-4111-8111-111111111112"),
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 4,
      });
      const imagePath = NodePath.join(dir, attachmentRelativePath(image)!);
      NodeFS.writeFileSync(imagePath, Buffer.from([1, 2, 3, 4]));
      const prepared = prepareCloudSdkUserMessage(
        {
          type: "user",
          uuid: "user-uuid-1",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              PNG_BLOCK,
              { type: "text", text: `Look\n\n${markerFor("image", "diagram.png", imagePath)}` },
            ],
          },
        },
        { attachmentsDir: dir },
      );
      expect(prepared).toEqual({
        type: "user",
        uuid: "user-uuid-1",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [PNG_BLOCK, { type: "text", text: 'Look\n\n[Attached image "diagram.png"]' }],
        },
      });
    }));

  it("documents the configured inline text cap", () => {
    expect(CLOUD_MAX_INLINE_TEXT_ATTACHMENT_BYTES).toBe(512 * 1024);
  });
});
