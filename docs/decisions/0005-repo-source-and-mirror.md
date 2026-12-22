# 0005 — GitHub branch as cloud source; local worktree mirror

**Status:** accepted (2026-12-22); mirror sync after a turn is partial.

## Decision

- A thread's T3 worktree/checkout path is inspected at `open`: `origin` remote → normalized
  `https://github.com/owner/name`; current branch → `revision: refs/heads/<branch>`. If the branch
  exists only locally it is pushed first (`git push -u origin HEAD:refs/heads/<branch>`). No GitHub
  remote (or detached HEAD uses the commit SHA, or no remote → `sources: []`, empty workspace).
- The cloud VM clones and works on that branch; the local T3 worktree stays the T3-facing workspace
  for diffs/checkpoints/PRs.
- Failures are non-fatal: a missing remote yields a repo-less cloud session.

## Evidence / limits

- Live test: the VM cloned a public repo (`kiteport/kiteport`) at a branch with no Claude GitHub
  App in ~2 s and committed work there. **Pushing back failed** with
  `Claude doesn't have GitHub access to kiteport/kiteport … install the Claude GitHub App`.
  Repos where the Claude GitHub App is installed (or a GitHub token connected with `/web-setup`)
  allow the VM to push the branch.
- Automatic fast-forward of the local worktree from `origin/<branch>` after a `result` is not yet
  wired. Until then, cloud commits reach the local diff/PR path when the VM can push and the user
  pulls/fetches (or via `claude --teleport`). Bundle upload (`CCR_FORCE_BUNDLE`) is a future fallback
  for repos without GitHub remotes.
