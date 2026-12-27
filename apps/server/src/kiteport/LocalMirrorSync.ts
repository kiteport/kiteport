// oxlint-disable effecttsgo/node-builtin-import -- plain runtime module runs bounded git commands for one worktree
import * as NodeChildProcess from "node:child_process";

import type { CloudSessionConfig } from "@kiteport/claude-cloud";

const LOCAL_GIT_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_LOCK_RETRY_MS = 500;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** The newest commits that are applied one by one; T3 leaves anything older out of the turn's diff. */
const MAX_COMMIT_STEPS = 200;
/**
 * T3 leaves files that a pull brought in out of a turn's changes. It takes a commit for the turn's
 * own when a reflog entry other than a fetch, pull or fast-forward merge points at it.
 */
const CLOUD_REFLOG_ACTION = "kiteport cloud turn";

export type LocalMirrorSyncResult =
  /** The worktree moved to the cloud commit. */
  | {
      readonly status: "updated";
      readonly branch: string;
      readonly from: string;
      readonly to: string;
    }
  /** GitHub has nothing the worktree is missing. */
  | { readonly status: "current"; readonly branch: string }
  /** This worktree does not show a cloud branch, so there is nothing to sync. */
  | { readonly status: "unavailable"; readonly reason: string }
  /** Cloud commits may be missing from the worktree, which was left as it was. */
  | {
      readonly status: "skipped";
      readonly branch: string;
      readonly reason: string;
      readonly detail?: string;
    };

export interface LocalMirrorSyncInput {
  /** The thread's worktree or checkout. */
  readonly cwd: string;
  /** The cloud session's sources and outcomes, as Claude reports them. */
  readonly config: Pick<CloudSessionConfig, "sources" | "outcomes"> | undefined;
  /** Stops the sync, for example when the session closes; a checkout that has started still ends. */
  readonly signal?: AbortSignal;
}

/** Normalize a git remote URL into the https://github.com/owner/name form cloud sessions expect. */
export function normalizeGitHubRemoteUrl(remote: string): string | undefined {
  const trimmed = remote
    .trim()
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const ssh = /^git@github\.com:(.+)$/i.exec(trimmed);
  if (ssh !== null) return `https://github.com/${ssh[1]}`;
  const scpLike = /^ssh:\/\/git@github\.com\/(.+)$/i.exec(trimmed);
  if (scpLike !== null) return `https://github.com/${scpLike[1]}`;
  if (/^https?:\/\/github\.com\//i.test(trimmed)) {
    return trimmed.replace(/^http:/i, "https:");
  }
  return undefined;
}

const repositorySlug = (url: string): string | undefined =>
  normalizeGitHubRemoteUrl(url)
    ?.replace(/^https:\/\/github\.com\//i, "")
    .toLowerCase();

/**
 * The branch a cloud session commits to in `remoteUrl`. Claude works on the branch it cloned, unless
 * the session names an outcome branch: then it creates that one and pushes there.
 */
export function cloudSessionBranch(
  config: LocalMirrorSyncInput["config"],
  remoteUrl: string,
): string | undefined {
  const slug = repositorySlug(remoteUrl);
  if (slug === undefined) return undefined;
  const outcome = config?.outcomes?.find((item) => item.git_info?.repo?.toLowerCase() === slug);
  const outcomeBranch = outcome?.git_info?.branches?.[0];
  if (outcomeBranch !== undefined && outcomeBranch.length > 0) return outcomeBranch;
  const source = config?.sources?.find(
    (item) => item.url !== undefined && repositorySlug(item.url) === slug,
  );
  return /^refs\/heads\/(.+)$/.exec(source?.revision ?? "")?.[1];
}

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal | undefined } = {},
): Promise<GitResult> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "git",
      // A cloud commit can change a versioned hooks folder, and a sync must not run its code here.
      ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args],
      {
        encoding: "utf8",
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: options.timeoutMs ?? LOCAL_GIT_TIMEOUT_MS,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_REFLOG_ACTION: CLOUD_REFLOG_ACTION,
          // A status must not take the index lock that a command of the user needs.
          GIT_OPTIONAL_LOCKS: "0",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) =>
        resolve({
          ok: error === null,
          stdout: stdout.trim(),
          stderr: stderr.trim() || (error?.message ?? ""),
        }),
    );
  });
}

/** Git's own message, short enough for a log line and without credentials from a remote URL. */
const gitDetail = (result: GitResult): string =>
  result.stderr.replace(/(\/\/)[^/@\s]+@/g, "$1").slice(0, 500);

/** T3 fetches the same repository in the background, and only one fetch can move a ref. */
const isRefLockFailure = (stderr: string): boolean =>
  /cannot lock ref|unable to create '.+\.lock'|fetching ref \S+ failed/i.test(stderr);

async function fetchBranch(
  cwd: string,
  branch: string,
  signal: AbortSignal | undefined,
): Promise<GitResult> {
  const fetch = () =>
    runGit(
      cwd,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "origin",
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ],
      { timeoutMs: FETCH_TIMEOUT_MS, signal },
    );
  const first = await fetch();
  if (first.ok || signal?.aborted === true || !isRefLockFailure(first.stderr)) return first;
  // oxlint-disable-next-line effecttsgo/global-timers -- one short pause in a plain async module
  await new Promise((resolve) => setTimeout(resolve, FETCH_LOCK_RETRY_MS));
  return fetch();
}

/** What is checked out and whether it has changes, from one command so that they belong together. */
async function readWorktree(cwd: string, signal: AbortSignal | undefined) {
  const result = await runGit(
    cwd,
    ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
    { signal },
  );
  const lines = result.stdout.split("\n");
  const header = (name: string) =>
    lines.find((line) => line.startsWith(`# branch.${name} `))?.slice(`# branch.${name} `.length);
  return {
    result,
    branch: header("head"),
    commit: header("oid"),
    clean: lines.every((line) => line.startsWith("# ")),
  };
}

/**
 * Bring the commits a cloud session pushed into the thread's local worktree, which is what T3 reads
 * for diffs, checkpoints and PRs. It only fast-forwards a clean worktree that is on the session's
 * branch, so local work is never changed. Never throws.
 */
export async function syncLocalMirror(input: LocalMirrorSyncInput): Promise<LocalMirrorSyncResult> {
  const { cwd, signal } = input;
  const aborted = () => signal?.aborted === true;
  const unavailable = (reason: string): LocalMirrorSyncResult => ({
    status: "unavailable",
    reason,
  });
  const remote = await runGit(cwd, ["remote", "get-url", "origin"]);
  if (!remote.ok) return unavailable("the worktree has no origin remote");
  if (repositorySlug(remote.stdout) === undefined) {
    return unavailable("the origin remote is not on GitHub");
  }
  const branch = cloudSessionBranch(input.config, remote.stdout);
  if (branch === undefined) {
    return unavailable("the cloud session has no branch in this repository");
  }
  const head = await runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!head.ok) return unavailable("the worktree has a detached HEAD");
  if (head.stdout !== branch) {
    // T3 or the user can rename the branch after its first push; Git keeps the upstream then. While
    // the session's branch still exists, this one is only another branch with the same upstream.
    const original = await runGit(cwd, ["show-ref", "--verify", `refs/heads/${branch}`]);
    const upstream = await runGit(cwd, ["config", "--get", `branch.${head.stdout}.merge`]);
    const upstreamRemote = await runGit(cwd, ["config", "--get", `branch.${head.stdout}.remote`]);
    if (
      original.ok ||
      upstreamRemote.stdout !== "origin" ||
      upstream.stdout !== `refs/heads/${branch}`
    ) {
      return unavailable(`the worktree is on ${head.stdout}, not on the cloud branch ${branch}`);
    }
  }

  const skipped = (reason: string, result?: GitResult): LocalMirrorSyncResult => ({
    status: "skipped",
    branch,
    reason,
    ...(result === undefined ? {} : { detail: gitDetail(result) }),
  });
  const stopped = () => skipped("the sync was stopped before it finished");
  const fetched = await fetchBranch(cwd, branch, signal);
  if (aborted()) return stopped();
  if (!fetched.ok) return skipped("the cloud branch could not be fetched", fetched);

  const commits = await runGit(cwd, ["rev-parse", "HEAD", `refs/remotes/origin/${branch}`]);
  const [from, to] = commits.stdout.split("\n");
  if (!commits.ok || from === undefined || to === undefined) {
    return skipped("the local and cloud commits could not be compared", commits);
  }
  const isAncestor = async (ancestor: string, descendant: string) =>
    (await runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant])).ok;
  if (from === to || (await isAncestor(to, from))) return { status: "current", branch };
  if (!(await isAncestor(from, to))) {
    return skipped("the local and cloud branches have diverged");
  }

  // One step per commit gives each its own reflog entry. Only the branch's own line is walked, so
  // T3 still leaves out the files of a main branch that Claude merged in.
  const steps = await runGit(cwd, [
    "rev-list",
    "--first-parent",
    "--ancestry-path",
    `--max-count=${MAX_COMMIT_STEPS}`,
    `${from}..${to}`,
  ]);
  if (!steps.ok) return skipped("the cloud commits could not be listed", steps);
  let at = from;
  for (const commit of steps.stdout.split("\n").toReversed()) {
    // The user can edit, commit or switch branches at any time, and a merge moves whatever is
    // checked out.
    const worktree = await readWorktree(cwd, signal);
    if (aborted()) return stopped();
    if (!worktree.result.ok) {
      return skipped("the worktree status could not be read", worktree.result);
    }
    if (worktree.branch !== head.stdout || worktree.commit !== at) {
      return skipped("the worktree's branch changed during the sync");
    }
    if (!worktree.clean) return skipped("the worktree has uncommitted changes");
    // Git itself refuses to replace a file edited since then. The flags override the user's merge
    // settings; without the first one it would replace an ignored file. No timeout: a killed
    // checkout leaves half the files.
    const merged = await runGit(
      cwd,
      [
        "merge",
        "--ff-only",
        "--no-overwrite-ignore",
        "--no-squash",
        "--no-autostash",
        "--quiet",
        "--no-stat",
        commit,
      ],
      { timeoutMs: 0 },
    );
    if (!merged.ok) return skipped("git refused the fast-forward", merged);
    at = commit;
  }
  const after = await readWorktree(cwd, undefined);
  return after.branch === head.stdout && after.commit === to
    ? { status: "updated", branch, from, to }
    : skipped("the worktree's branch changed during the sync");
}
