// oxlint-disable effecttsgo/node-builtin-import -- test runs git in temporary repositories
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import { provideDeterministicTestRuntime } from "../../testkit/DeterministicRuntime.ts";
import { CLAUDE_MODEL_SELECTION, materializeFixtureInput } from "../../testkit/fixtures/shared.ts";
import { runOrchestratorV2Scenario } from "../../testkit/OrchestratorScenario.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { ClaudeSdkFrames } from "../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import {
  cloudTestNodeLayer,
  layerCloudRegistry,
  makeFakeCloudSession,
} from "./CloudSession.testkit.ts";
import { cloudSessionBranch, syncLocalMirror } from "./LocalMirrorSync.ts";

const REPOSITORY = "https://github.com/acme/widget";
const BRANCH = "t3/thread";

const roots: Array<string> = [];

beforeAll(() => {
  // A developer's own Git settings, such as signing or URL rewrites, must not reach these repositories.
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const configure = (repository: string) => {
  git(repository, "config", "user.name", "Kiteport Test");
  git(repository, "config", "user.email", "test@example.invalid");
};

/** A local worktree and a cloud VM, each a clone of the same GitHub repository on the thread branch. */
function makeRepositories() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-mirror-")),
  );
  roots.push(root);
  const github = NodePath.join(root, "github.git");
  const vm = NodePath.join(root, "vm");
  const worktree = NodePath.join(root, "worktree");
  git(root, "init", "-q", "--bare", "-b", "main", github);
  git(root, "clone", "-q", github, vm);
  configure(vm);
  git(vm, "checkout", "-q", "-b", BRANCH);
  NodeFS.writeFileSync(NodePath.join(vm, "README.md"), "# Widget\n");
  NodeFS.writeFileSync(NodePath.join(vm, ".gitignore"), ".env\n");
  git(vm, "add", "-A");
  git(vm, "commit", "-qm", "init");
  git(vm, "push", "-q", "-u", "origin", BRANCH);
  git(root, "clone", "-q", "-b", BRANCH, github, worktree);
  configure(worktree);
  // The remote has to look like GitHub, so a stand-in for ssh opens the local repository instead.
  const ssh = NodePath.join(root, "ssh");
  NodeFS.writeFileSync(
    ssh,
    `#!/bin/sh\ncase "$2" in\n  git-upload-pack*) exec git upload-pack '${github}' ;;\n  git-receive-pack*) exec git receive-pack '${github}' ;;\nesac\nexit 1\n`,
    { mode: 0o755 },
  );
  git(worktree, "config", "core.sshCommand", ssh);
  git(worktree, "config", "ssh.variant", "simple");
  git(worktree, "remote", "set-url", "origin", "git@github.com:acme/widget.git");

  const write = (file: string, content: string) =>
    NodeFS.writeFileSync(NodePath.join(worktree, file), content);
  const read = (file: string) => {
    const path = NodePath.join(worktree, file);
    return NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : undefined;
  };
  return {
    worktree,
    write,
    read,
    head: () => git(worktree, "rev-parse", "HEAD"),
    vm,
    /** Claude commits a file in the VM and pushes the thread branch. */
    cloudCommit: (file: string, content: string) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(vm, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(vm, file), content, { mode: 0o755 });
      git(vm, "add", "-f", file);
      git(vm, "commit", "-qm", `cloud: ${file}`);
      git(vm, "push", "-q", "origin", BRANCH);
      return git(vm, "rev-parse", "HEAD");
    },
    sync: (signal?: AbortSignal) =>
      syncLocalMirror({
        cwd: worktree,
        ...(signal === undefined ? {} : { signal }),
        config: {
          sources: [{ type: "git_repository", url: REPOSITORY, revision: `refs/heads/${BRANCH}` }],
          outcomes: [],
        },
      }),
  };
}

describe("cloudSessionBranch", () => {
  const sources = [{ type: "git_repository", url: REPOSITORY, revision: "refs/heads/main" }];

  it("is the cloned branch, or the outcome branch that Claude creates instead", () => {
    const outcomes = [
      {
        type: "git_repository",
        git_info: { type: "github", repo: "Acme/Widget", branches: ["claude/fix-abc123"] },
      },
    ];
    expect(cloudSessionBranch({ sources, outcomes: [] }, "git@github.com:acme/widget.git")).toBe(
      "main",
    );
    expect(cloudSessionBranch({ sources, outcomes }, REPOSITORY)).toBe("claude/fix-abc123");
  });

  it("is unknown for another repository or a session started from a commit", () => {
    expect(cloudSessionBranch({ sources }, "https://github.com/acme/other")).toBeUndefined();
    expect(cloudSessionBranch(undefined, REPOSITORY)).toBeUndefined();
    expect(
      cloudSessionBranch({ sources: [{ ...sources[0]!, revision: "5666baeb" }] }, REPOSITORY),
    ).toBeUndefined();
  });
});

describe("syncLocalMirror", () => {
  it("fast-forwards a clean worktree to the pushed cloud commit", async () => {
    const repositories = makeRepositories();
    const from = repositories.head();
    const to = repositories.cloudCommit("cloud.txt", "from the VM\n");

    expect(await repositories.sync()).toEqual({ status: "updated", branch: BRANCH, from, to });
    expect(repositories.head()).toBe(to);
    expect(repositories.read("cloud.txt")).toBe("from the VM\n");
    expect(git(repositories.worktree, "status", "--porcelain=v1", "--branch")).toBe(
      `## ${BRANCH}...origin/${BRANCH}`,
    );
    expect(await repositories.sync()).toEqual({ status: "current", branch: BRANCH });
  });

  it("follows a thread branch that was renamed after its first push", async () => {
    const repositories = makeRepositories();
    git(repositories.worktree, "branch", "-m", "add-cloud-file");
    const to = repositories.cloudCommit("cloud.txt", "from the VM\n");

    expect(await repositories.sync()).toMatchObject({ status: "updated", to });
    expect(git(repositories.worktree, "symbolic-ref", "--short", "HEAD")).toBe("add-cloud-file");
  });

  it.each([
    ["an edited file", "README.md", "my edit\n"],
    ["an untracked file", "notes.txt", "my notes\n"],
  ])("leaves a worktree with %s untouched", async (_name, file, content) => {
    const repositories = makeRepositories();
    const before = repositories.head();
    repositories.write(file, content);
    repositories.cloudCommit("cloud.txt", "from the VM\n");

    expect(await repositories.sync()).toEqual({
      status: "skipped",
      branch: BRANCH,
      reason: "the worktree has uncommitted changes",
    });
    expect(repositories.head()).toBe(before);
    expect(repositories.read(file)).toBe(content);
    expect(repositories.read("cloud.txt")).toBeUndefined();
  });

  it("does not replace an ignored file that the cloud branch now tracks", async () => {
    const repositories = makeRepositories();
    const before = repositories.head();
    repositories.write(".env", "MY_KEY=1\n");
    repositories.cloudCommit(".env", "CLOUD=1\n");

    expect(await repositories.sync()).toMatchObject({
      status: "skipped",
      reason: "git refused the fast-forward",
    });
    expect(repositories.head()).toBe(before);
    expect(repositories.read(".env")).toBe("MY_KEY=1\n");
  });

  it("leaves local commits alone, whether or not the cloud branch moved too", async () => {
    const repositories = makeRepositories();
    repositories.write("local.txt", "mine\n");
    git(repositories.worktree, "add", "-A");
    git(repositories.worktree, "commit", "-qm", "local");
    const local = repositories.head();

    expect(await repositories.sync()).toEqual({ status: "current", branch: BRANCH });
    repositories.cloudCommit("cloud.txt", "from the VM\n");
    expect(await repositories.sync()).toEqual({
      status: "skipped",
      branch: BRANCH,
      reason: "the local and cloud branches have diverged",
    });
    expect(repositories.head()).toBe(local);
  });

  it("does not move a branch that was checked out during the fetch", async () => {
    const repositories = makeRepositories();
    const { worktree } = repositories;
    const before = repositories.head();
    git(worktree, "branch", "other");
    repositories.cloudCommit("cloud.txt", "from the VM\n");
    const ssh = git(worktree, "config", "core.sshCommand");
    git(
      worktree,
      "config",
      "core.sshCommand",
      `git -C '${worktree}' symbolic-ref HEAD refs/heads/other; '${ssh}'`,
    );

    expect(await repositories.sync()).toMatchObject({
      status: "skipped",
      reason: "the worktree's branch changed during the sync",
    });
    expect(git(worktree, "rev-parse", "other", BRANCH)).toBe(`${before}\n${before}`);
    expect(repositories.read("cloud.txt")).toBeUndefined();
  });

  it("does not move another branch that tracks the session's branch", async () => {
    const repositories = makeRepositories();
    const { worktree } = repositories;
    const before = repositories.head();
    git(worktree, "switch", "-q", "-c", "other", "--track", `origin/${BRANCH}`);
    repositories.cloudCommit("cloud.txt", "from the VM\n");

    expect(await repositories.sync()).toMatchObject({ status: "unavailable" });
    expect(git(worktree, "rev-parse", "other", BRANCH)).toBe(`${before}\n${before}`);
  });

  it("starts no step when it is stopped while it reads the worktree", async () => {
    const repositories = makeRepositories();
    const { worktree } = repositories;
    const before = repositories.head();
    const marker = NodePath.join(worktree, "..", "status-started");
    const monitor = NodePath.join(worktree, "..", "fsmonitor");
    NodeFS.writeFileSync(monitor, `#!/bin/sh\ntouch '${marker}'\nsleep 0.3\nexit 1\n`, {
      mode: 0o755,
    });
    repositories.cloudCommit("cloud.txt", "from the VM\n");
    git(worktree, "config", "core.fsmonitor", monitor);
    const stop = new AbortController();

    const syncing = repositories.sync(stop.signal);
    await vi.waitFor(() => expect(NodeFS.existsSync(marker)).toBe(true), { timeout: 10_000 });
    stop.abort();

    expect(await syncing).toMatchObject({
      status: "skipped",
      reason: "the sync was stopped before it finished",
    });
    expect(repositories.head()).toBe(before);
  });

  describe("during a slow checkout of the first of two commits", () => {
    /** Runs `meanwhile` while Git writes the first commit's file. */
    const syncSlowly = async (meanwhile: () => void, signal?: AbortSignal) => {
      const repositories = makeRepositories();
      const { worktree } = repositories;
      const marker = NodePath.join(worktree, "..", "checkout-started");
      git(worktree, "config", "filter.slow.smudge", `touch '${marker}'; sleep 0.3; cat`);
      repositories.cloudCommit(".gitattributes", "*.slow filter=slow\n");
      const first = repositories.cloudCommit("one.slow", "one\n");
      repositories.cloudCommit("two.slow", "two\n");
      const syncing = repositories.sync(signal);
      await vi.waitFor(() => expect(NodeFS.existsSync(marker)).toBe(true), { timeout: 10_000 });
      meanwhile();
      return { repositories, first, result: await syncing };
    };

    it("finishes it but starts no other step once it is stopped", async () => {
      const stop = new AbortController();
      const { repositories, first, result } = await syncSlowly(() => stop.abort(), stop.signal);

      expect(result).toMatchObject({
        status: "skipped",
        reason: "the sync was stopped before it finished",
      });
      expect(repositories.head()).toBe(first);
      expect(git(repositories.worktree, "status", "--porcelain")).toBe("");
      expect(await repositories.sync()).toMatchObject({ status: "updated", from: first });
    });

    it("stops after it when the user adds a file", async () => {
      const { repositories, first, result } = await syncSlowly(() => {
        NodeFS.writeFileSync(NodePath.join(roots.at(-1)!, "worktree", "notes.txt"), "mine\n");
      });

      expect(result).toMatchObject({
        status: "skipped",
        reason: "the worktree has uncommitted changes",
      });
      expect(repositories.head()).toBe(first);
      expect(repositories.read("notes.txt")).toBe("mine\n");
    });
  });

  it("fast-forwards whatever merge options the user set for the branch", async () => {
    const repositories = makeRepositories();
    git(repositories.worktree, "config", `branch.${BRANCH}.mergeOptions`, "--squash --no-ff");
    const to = repositories.cloudCommit("cloud.txt", "from the VM\n");

    expect(await repositories.sync()).toMatchObject({ status: "updated", to });
    expect(repositories.head()).toBe(to);
  });

  it("does not run hooks that a cloud commit brought along", async () => {
    const repositories = makeRepositories();
    git(repositories.worktree, "config", "core.hooksPath", ".husky");
    const marker = NodePath.join(repositories.worktree, "..", "hook-ran");
    repositories.cloudCommit(".husky/post-merge", `#!/bin/sh\ntouch '${marker}'\n`);

    expect(await repositories.sync()).toMatchObject({ status: "updated" });
    repositories.cloudCommit("cloud.txt", "from the VM\n");
    expect(await repositories.sync()).toMatchObject({ status: "updated" });
    expect(NodeFS.existsSync(marker)).toBe(false);
  });

  it("does nothing on a detached HEAD, another branch or without a GitHub remote", async () => {
    const repositories = makeRepositories();
    const { worktree } = repositories;
    const before = repositories.head();
    repositories.cloudCommit("cloud.txt", "from the VM\n");

    git(worktree, "checkout", "-q", "--detach");
    expect(await repositories.sync()).toEqual({
      status: "unavailable",
      reason: "the worktree has a detached HEAD",
    });
    git(worktree, "checkout", "-q", "-b", "other");
    expect(await repositories.sync()).toMatchObject({ status: "unavailable" });
    git(worktree, "checkout", "-q", BRANCH);
    git(worktree, "remote", "set-url", "origin", "https://example.invalid/acme/widget.git");
    expect(await repositories.sync()).toEqual({
      status: "unavailable",
      reason: "the origin remote is not on GitHub",
    });
    git(worktree, "remote", "remove", "origin");
    expect(await repositories.sync()).toEqual({
      status: "unavailable",
      reason: "the worktree has no origin remote",
    });
    expect(repositories.head()).toBe(before);
  });

  it("reports a failed fetch without the credentials in its message", async () => {
    const repositories = makeRepositories();
    const before = repositories.head();
    git(
      repositories.worktree,
      "config",
      "core.sshCommand",
      "echo 'fatal: https://user:secret@github.com/acme/widget refused' >&2; false",
    );

    const result = await repositories.sync();
    expect(result).toMatchObject({
      status: "skipped",
      reason: "the cloud branch could not be fetched",
      detail: expect.stringContaining("https://github.com/acme/widget refused"),
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(repositories.head()).toBe(before);
  });
});

describe("a cloud turn that pushes commits", () => {
  const runTurn = Effect.fn("runTurn")(function* (
    repositories: ReturnType<typeof makeRepositories>,
    work: () => void,
  ) {
    const logs: Array<unknown> = [];
    const layerLogs = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Info" || logLevel === "Warn") logs.push([logLevel, message]);
      }),
    ]);
    const homeDir = NodePath.join(repositories.worktree, "..", "home");
    NodeFS.mkdirSync(homeDir);
    const cloud = makeFakeCloudSession(() => {
      cloud.push("worker", ClaudeSdkFrames.init());
      work();
      cloud.push("worker", ClaudeSdkFrames.assistantText("Pushed."));
      cloud.push("worker", ClaudeSdkFrames.result({ result: "Pushed." }));
    });
    const scenario = "local-mirror-sync";
    const { steps, projectionThreadIds } = yield* materializeFixtureInput({
      scenario,
      fixtureInput: { steps: [{ type: "message", text: "add cloud.txt" }] },
      driver: ProviderDriverKind.make("claudeAgent"),
      modelSelection: CLAUDE_MODEL_SELECTION,
    }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(cloudTestNodeLayer))));
    const result = yield* runOrchestratorV2Scenario({
      name: scenario,
      commands: steps.flatMap((step) => (step.type === "dispatch" ? [step.command] : [])),
      steps,
      projectionThreadIds,
    }).pipe(
      Effect.provide(
        layerWithRegistry(
          { name: scenario, runtimePolicyOverride: { cwd: repositories.worktree } },
          layerCloudRegistry(cloud.client, homeDir),
        ).pipe(Layer.provideMerge(layerLogs)),
      ),
    );
    const projection = result.projections.get(projectionThreadIds[0]!)!;
    return {
      logs,
      statuses: projection.runs.map((run) => run.status),
      changedFiles: projection.checkpoints
        .filter((checkpoint) => checkpoint.runId === projection.runs[0]!.id)
        .flatMap((checkpoint) => checkpoint.files.map((file) => file.path)),
    };
  });

  // T3 filters files that a pull brought in out of a turn, and a sync is a pull to Git.
  it.effect("shows the files of every cloud commit in that turn's checkpoint", () =>
    Effect.gen(function* () {
      const repositories = makeRepositories();
      const turn = yield* runTurn(repositories, () => {
        repositories.cloudCommit("first.txt", "one\n");
        // T3's background fetch can see a push before the turn ends.
        git(repositories.worktree, "fetch", "-q", "origin");
        repositories.cloudCommit("second.txt", "two\n");
      });

      expect(turn.statuses).toEqual(["completed"]);
      expect(turn.changedFiles).toEqual(["first.txt", "second.txt"]);
      expect(turn.logs).toContainEqual([
        "Info",
        [
          "Fast-forwarded the worktree to the cloud branch",
          expect.objectContaining({ branch: BRANCH, to: repositories.head() }),
        ],
      ]);
    }).pipe(Effect.scoped, provideDeterministicTestRuntime),
  );

  it.effect("leaves out the files of a main branch that Claude merged", () =>
    Effect.gen(function* () {
      const repositories = makeRepositories();
      const { vm } = repositories;
      const turn = yield* runTurn(repositories, () => {
        git(vm, "checkout", "-q", "-b", "main");
        NodeFS.writeFileSync(NodePath.join(vm, "someone-else.txt"), "main\n");
        git(vm, "add", "-A");
        git(vm, "commit", "-qm", "main moved");
        git(vm, "push", "-q", "origin", "main");
        git(vm, "checkout", "-q", BRANCH);
        repositories.cloudCommit("first.txt", "one\n");
        git(vm, "merge", "-q", "--no-edit", "main");
        repositories.cloudCommit("second.txt", "two\n");
      });

      expect(repositories.read("someone-else.txt")).toBe("main\n");
      expect(turn.changedFiles).toEqual(["first.txt", "second.txt"]);
    }).pipe(Effect.scoped, provideDeterministicTestRuntime),
  );

  it.effect("completes and logs a warning when local edits block the sync", () =>
    Effect.gen(function* () {
      const repositories = makeRepositories();
      repositories.write("README.md", "my edit\n");
      const turn = yield* runTurn(repositories, () => {
        repositories.cloudCommit("cloud.txt", "from the VM\n");
      });

      expect(turn.statuses).toEqual(["completed"]);
      expect(turn.changedFiles).toEqual([]);
      expect(repositories.read("README.md")).toBe("my edit\n");
      expect(turn.logs).toContainEqual([
        "Warn",
        [
          "Left the worktree behind the cloud branch",
          expect.objectContaining({ reason: "the worktree has uncommitted changes" }),
        ],
      ]);
    }).pipe(Effect.scoped, provideDeterministicTestRuntime),
  );
});
