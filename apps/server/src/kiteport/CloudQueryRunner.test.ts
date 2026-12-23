// oxlint-disable effecttsgo/node-builtin-import -- test writes and reads a temporary Kiteport home
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import { cloudClaudeConfigDir, ensureCloudTranscript } from "./CloudQueryRunner.ts";

const homes: Array<string> = [];

function makeHome(): string {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-cloud-transcript-"));
  homes.push(home);
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("ensureCloudTranscript", () => {
  it("writes one user marker where upstream's Claude resume preflight looks", () => {
    const home = makeHome();
    const nativeSessionId = "4698227b-8087-5de7-af5e-d28358e25f28";

    ensureCloudTranscript(home, nativeSessionId);

    const transcriptPath = NodePath.join(
      cloudClaudeConfigDir(home),
      "projects",
      "kiteport-cloud",
      `${nativeSessionId}.jsonl`,
    );
    const lines = NodeFS.readFileSync(transcriptPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: "user",
      sessionId: nativeSessionId,
    });
  });

  it("keeps an existing transcript untouched", () => {
    const home = makeHome();
    const nativeSessionId = "c0ffee00-0000-4000-8000-000000000001";
    ensureCloudTranscript(home, nativeSessionId);
    const transcriptPath = NodePath.join(
      cloudClaudeConfigDir(home),
      "projects",
      "kiteport-cloud",
      `${nativeSessionId}.jsonl`,
    );
    NodeFS.writeFileSync(transcriptPath, '{"type":"assistant"}\n');

    ensureCloudTranscript(home, nativeSessionId);

    expect(NodeFS.readFileSync(transcriptPath, "utf8")).toBe('{"type":"assistant"}\n');
  });
});
