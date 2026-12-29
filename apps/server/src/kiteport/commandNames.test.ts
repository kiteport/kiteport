// oxlint-disable effecttsgo/node-builtin-import -- reads the checked-in source of three packages
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";

import { makeCli } from "../binCli.ts";

const root = NodePath.resolve(import.meta.dirname, "../../../..");

/**
 * Source text that still names a `t3` command or a `t3@` version, with the number of lines (null: any), and why a
 * Kiteport user is not sent to the T3 Code install by it. After a T3 Code bump, name `kiteport` in new
 * upstream text a user can see, and list anything else here.
 */
const ALLOWED: Record<string, readonly [lines: number | null, why: string]> = {
  "apps/server/src/cli/environment.ts": [1, "names both CLIs: the other machine may run either"],
  "apps/server/src/cli/pair.ts": [1, "label of a pairing link"],
  "apps/server/src/cli/thread.ts": [1, "label of a CLI session"],
  "apps/server/src/cli/up.ts": [8, "examples of `up` and `status`, which Kiteport replaces"],
  "apps/server/src/cli/usage.ts": [1, "label of a CLI session"],
  "apps/server/src/cli/workflow.ts": [1, "label of a CLI session"],
  "apps/server/src/feedback/FeedbackReport.ts": [null, "command names a report may contain"],
  "apps/server/src/mcp/toolkits/feedback/tools.ts": [1, "tells agents what a report can be about"],
  "apps/server/src/preview/PreviewBrowserHost.ts": [1, "AppArmor profile shared with T3 Code"],
  "apps/server/src/triage/triagePrompt.ts": [6, "upstream's playbook, read by the triage agent"],
  "apps/web/src/components/HostedEmptyState.tsx": [2, "only on app.t3.codes"],
  "apps/web/src/components/InstallT3Commands.tsx": [2, "only on app.t3.codes"],
  "apps/web/src/components/ServerUpdateAction.tsx": [2, "renamed by commandsOn"],
  "apps/web/src/components/auth/ConnectAgentSurface.tsx": [2, "renamed by KiteportCommand"],
  "apps/web/src/components/cloud/ConnectCliAuthSurface.tsx": [1, "only on app.t3.codes"],
  "apps/web/src/components/mcp/UseInAnotherAppDialog.tsx": [1, "renamed by commandsOn"],
  "apps/web/src/components/settings/AddEnvironmentDialog.tsx": [1, "another machine"],
  "apps/web/src/components/settings/CliCommandSettingsRow.tsx": [4, "only in the desktop app"],
  "apps/web/src/components/settings/LinkedEnvironmentsSettings.tsx": [1, "another machine"],
  "apps/web/src/components/settings/SavedEnvironmentRows.tsx": [2, "renamed by commandsOn"],
  "apps/web/src/components/settings/settingsSearch.ts": [4, "search terms"],
  "apps/web/src/components/sidebar/updateEverything.logic.ts": [1, "only in the desktop app"],
  "apps/web/src/hooks/useStartTriage.ts": [1, "renamed by commandsOn"],
  "apps/web/src/lib/bootError.ts": [1, "only in the desktop app"],
  "apps/web/src/versionSkew.ts": [2, "renamed by commandsOn"],
  "packages/client-runtime/src/connection/diagnosis.ts": [2, "a machine reached by T3 Connect"],
  "packages/client-runtime/src/preview/serverBrowserStream.ts": [1, "for servers older than this"],
  "packages/client-runtime/src/state/server.ts": [5, "renamed by commandsOn"],
  "packages/provider-core/src/server/runtimeInstructions.ts": [1, "tells agents what to report"],
  "packages/ssh/src/tunnel.ts": [2, "only in the desktop app"],
};

const TestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
  Layer.fresh(TestConsole.layer),
);

const commandPattern = (cli: Command.Command.Any) => {
  const names = cli.subcommands.flatMap((group) => group.commands.map(({ name }) => name));
  return new RegExp(
    `(?<![\\w@/.-])t3(?:@| (?:--|(?:${names.join("|")})\\b))|npx t3\\b|\`t3\\\\?\`|-g t3\\b|t3\\.codes/install`,
    "u",
  );
};

it.effect("no upstream text names a `t3` command or version to a Kiteport user", () =>
  Effect.gen(function* () {
    const pattern = commandPattern(yield* makeCli({ cloudEnabled: true }));
    const found: Record<string, Array<string>> = {};
    const packages = NodeFS.readdirSync(NodePath.join(root, "packages"));
    for (const folder of [
      "apps/server/src",
      "apps/web/src",
      ...packages.map((name) => `packages/${name}/src`),
    ]) {
      if (!NodeFS.existsSync(NodePath.join(root, folder))) continue;
      for (const entry of NodeFS.readdirSync(NodePath.join(root, folder), {
        encoding: "utf8",
        recursive: true,
      })) {
        const file = `${folder}/${entry.replaceAll(NodePath.sep, "/")}`;
        if (!/(?<!\.test)\.tsx?$/u.test(file) || file.includes("/src/kiteport/")) continue;
        for (const line of NodeFS.readFileSync(NodePath.join(root, file), "utf8").split("\n")) {
          const text = line.trim();
          if (/^(?:\/\/|\/?\*)/u.test(text) || !pattern.test(text)) continue;
          (found[file] ??= []).push(text);
        }
      }
    }
    const unexpected = Object.entries(found).filter(([file, lines]) => {
      const allowed = ALLOWED[file];
      return allowed === undefined || (allowed[0] !== null && allowed[0] !== lines.length);
    });
    assert.deepStrictEqual(Object.fromEntries(unexpected), {});
    assert.deepStrictEqual(
      Object.keys(ALLOWED).filter((file) => found[file] === undefined),
      [],
    );
  }),
);

it.effect("help and shell completions name `kiteport` commands", () =>
  Effect.gen(function* () {
    const cli = yield* makeCli({ cloudEnabled: true });
    const pattern = commandPattern(cli);
    const run = Command.runWith(cli, { version: "0.0.0" });
    const paths = (command: Command.Command.Any, path: ReadonlyArray<string>): Array<string[]> => [
      [...path],
      ...command.subcommands.flatMap((group) =>
        group.commands.flatMap((child) => paths(child, [...path, child.name])),
      ),
    ];
    for (const path of paths(cli, [])) yield* run([...path, "--help"]);
    yield* run(["--completions", "zsh"]);
    const lines = (yield* TestConsole.logLines).flatMap((line) => String(line).split("\n"));
    assert.include(lines.join("\n"), "installed by `kiteport update`");
    assert.deepStrictEqual(
      lines.filter((line) => pattern.test(line) && !line.includes("`kiteport pair` or `t3 pair`")),
      [],
    );
  }).pipe(Effect.provide(TestLayer)),
);
