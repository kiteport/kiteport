// oxlint-disable effecttsgo/node-builtin-import -- reads the checked-in source of three packages
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ServerConfig } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";

/**
 * T3 Code can keep a secret out of the chat: `/secret`, pasted keys and the `request_secret` tool
 * save it on the host and hand the agent a path or a reference. Claude in a cloud VM can use
 * neither, so Kiteport has none of it. After a bump, these tests show where upstream adds more.
 */
const root = NodePath.resolve(import.meta.dirname, "../../../..");

it("knows every secret field a server can send to the apps", () => {
  // The apps offer a part of the feature only to a server that has its field: `pastedSecretFiles` is
  // `/secret` and pasted keys, `featureFlags.secretProviders` is Settings > Secrets. Kiteport's
  // `ws.ts` sets none of them, and `scripts/kiteport/e2e.ts` checks a running server.
  expect(
    Object.keys(ServerConfig.fields)
      .filter((field) => /secret/iu.test(field))
      .toSorted(),
  ).toEqual([
    "pastedSecretFiles",
    "pastedSecretReferences",
    "secretProviderSettings",
    "secretReferences",
    "secretRequestReferences",
  ]);
});

/** Code that names the feature and that no agent or user gets to see. */
const UNREACHABLE: Record<string, string> = {
  "apps/server/src/mcp/OrchestratorMcpService.ts": "behind the removed tool",
  "packages/contracts/src/secretRequest.ts": "answers of the removed tool",
  "packages/provider-core/src/server/orchestrationInstructions.ts":
    "for local agents; CloudQueryRunner sends no instructions",
  "packages/shared/src/t3McpToolPresentation.ts": "labels a call in an old thread",
  "packages/shared/src/turnFoldReplies.ts": "recognizes a call in an old thread",
};

it("offers no secrets to agents or apps", () => {
  const found: Record<string, Array<string>> = {};
  for (const folder of [
    "apps/server/src",
    ...NodeFS.readdirSync(NodePath.join(root, "packages")).map((name) => `packages/${name}/src`),
  ]) {
    if (!NodeFS.existsSync(NodePath.join(root, folder))) continue;
    for (const entry of NodeFS.readdirSync(NodePath.join(root, folder), {
      encoding: "utf8",
      recursive: true,
    })) {
      const file = `${folder}/${entry.replaceAll(NodePath.sep, "/")}`;
      if (!/(?<!\.test)\.tsx?$/u.test(file)) continue;
      for (const line of NodeFS.readFileSync(NodePath.join(root, file), "utf8").split("\n")) {
        const text = line.trim();
        if (/^(?:\/\/|\/?\*)/u.test(text)) continue;
        if (
          !/request_secret|\b(?:pastedSecret|secretRe(?:quest|ference)|secretProvider)\w*: (?:true|featureFlags)/u.test(
            text,
          )
        )
          continue;
        (found[file] ??= []).push(text);
      }
    }
  }
  expect(Object.keys(found).toSorted()).toEqual(Object.keys(UNREACHABLE).toSorted());
});
