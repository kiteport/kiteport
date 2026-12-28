# 0005 — GitHub branch as cloud source; local worktree mirror

**Status:** accepted (2026-12-22); mirror sync after a turn added 2026-12-27.

## Decision

- A thread's T3 worktree/checkout path is inspected at `open`: `origin` remote → normalized
  `https://github.com/owner/name`; current branch → `revision: refs/heads/<branch>`. If the branch
  exists only locally it is pushed first (`git push -u origin HEAD:refs/heads/<branch>`). No GitHub
  remote (or detached HEAD uses the commit SHA, or no remote → `sources: []`, empty workspace).
- The cloud VM clones and works on that branch; the local T3 worktree stays the T3-facing workspace
  for diffs/checkpoints/PRs.
- Failures are non-fatal: a missing remote yields a repo-less cloud session.
- After every `result`, `LocalMirrorSync.ts` fetches the session's branch and fast-forwards the local
  worktree, **before** the `result` reaches T3: T3 takes the turn's checkpoint as soon as it sees one,
  so a later sync would be missing from that turn's diff. After 40 s the sync starts no further step,
  and after 45 s the turn ends without it; only a checkout that is already running still finishes.
- **Local work always wins.** Only a clean worktree (no edits, no untracked files) on the session's
  branch that can fast-forward is updated. Anything else is left as it is and logged, and the next
  turn tries again: dirty, diverged, detached, another branch, no GitHub remote, failed fetch. An
  ignored file that a cloud commit now tracks stops it before that commit (`--no-overwrite-ignore`).
- The branch, commit and status are read again before every step: the user can edit or switch
  branches at any time, and a merge moves whatever is checked out. A renamed thread branch still
  counts as the session's, but only while no local branch has the old name.
- Git hooks are off during the sync. With a versioned hooks folder (`.husky`), a cloud commit could
  otherwise run its code on this machine.
- The session is created with `outcomes: []`. With an outcome branch, Claude works on a renamed copy
  (`<branch>-<suffix>`) and never touches the thread's branch. The sync follows an outcome branch if
  an imported session has one.
- PR text: T3 opens no PR without generated text, and Kiteport has no text model.
  `CloudTextGeneration.ts` fills in the first commit's subject and the list of commits when no text
  generator set up in T3 can write it. A cloud session only for this would cost several requests.

## Why the sync moves one commit at a time

T3 leaves files that a pull brought in out of a turn's changes (`listAuthoredPaths` in
`GitVcsDriver.ts`), and to Git a sync is a pull. T3 counts a commit as the turn's own when a reflog
entry that is not a fetch, pull or fast-forward merge points at it. So the sync applies the branch's
newest 200 commits one by one with its own `GIT_REFLOG_ACTION`. If a turn makes more, the older ones
reach the worktree in one jump and are missing from that turn's diff. Only the branch's first-parent line is
walked, so T3 still leaves out a `main` that Claude merged in. `LocalMirrorSync.test.ts` runs a whole
turn through T3's checkpoint code and fails if a rebase changes that rule
(amended 2026-12-28: now a merge of the next T3 Code tag).

## Evidence / limits

- Live test: the VM cloned a public repo (`kiteport/kiteport`) at a branch with no Claude GitHub
  App in ~2 s and committed work there. **Pushing back failed** with
  `Claude doesn't have GitHub access to kiteport/kiteport … install the Claude GitHub App`.
  Repos where the Claude GitHub App is installed (or a GitHub token connected with `/web-setup`)
  allow the VM to push the branch.
- Live test 2026-12-27, in a private test repository with the Claude GitHub App: the VM checked out the
  thread's branch and pushed to it. It pushed without being asked to when the prompt only said to
  commit. It could push to other branches too, so the branch is a convention, not a limit.
- Live through a Kiteport server the same day: two cloud commits showed in that turn's diff and
  checkpoint, T3's **Create PR** opened a PR with them, a local edit kept the next turn's commit out of
  the worktree with a warning in the log, and the turn after the edit was gone brought it in.
- Commits that arrive later than their own turn (a skipped sync, a stopped turn) show in the thread's
  full diff, not in a turn's diff, because T3 only counts commits made during the turn.
- Local commits made after the thread started are not sent to the VM, so the branches diverge until
  the user merges or rebases them. Bundle upload (`CCR_FORCE_BUNDLE`) is a future fallback for repos
  without GitHub remotes.
