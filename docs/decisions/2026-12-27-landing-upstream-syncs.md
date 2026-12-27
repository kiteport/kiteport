# How an upstream sync lands on `main`

Date: 2026-12-27 · Status: **proposed**, waits for the user

[0001](./0001-fork-and-standalone-repo.md) says each sync is a rebase onto the next stable tag. The
move from `v0.1.17` to `v0.1.18` is the first one. A rebased branch has new commit ids for all of
Kiteport's commits, so it does not fast-forward the public `main`, and the repository allows only
squash merges in pull requests.

In every option the files are the same, namely those of the reviewed branch. The options differ in the
history around them.

## Options

|                                              | A. Merge commit, pushed as a fast-forward                          | B. Force-push the rebased branch                                                             | C. Squash merge in the pull request                                                        |
| -------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `main` afterwards                            | old `main` plus one commit with `v0.1.18` as second parent         | `v0.1.18` plus Kiteport's commits, linear                                                    | old `main` plus one commit that changes about 6,500 files; `v0.1.18` is not in its history |
| Existing clones                              | `git pull` works                                                   | `git pull` fails or merges both histories; each needs `git reset --hard`                     | `git pull` works                                                                           |
| Open worktrees and branches                  | rebase or merge as usual                                           | each needs `git rebase --onto`, or its pull request shows every old commit                   | as usual                                                                                   |
| Release tags `v1.0.0` to `v1.1.2`            | stay in the history of `main`                                      | point at commits that are no longer on `main`; generated release notes suffer                | stay in the history of `main`                                                              |
| Links to commits and blame                   | keep working                                                       | old ids survive only through tags and an archive branch                                      | links work; blame shows the squash for every upstream line                                 |
| `check:changed v0.1.18`, upstream diff check | work                                                               | work                                                                                         | `check:changed` finds `v0.1.17` as the common ancestor and checks all of upstream          |
| Sentinel                                     | keeps working; its next sync has to merge instead of rebase        | a run that is open during the push fails; the next one starts clean                          | its next rebase or merge meets every upstream change again                                 |
| Next sync                                    | `git merge v0.1.19`: conflicts only where both sides changed since | `git rebase v0.1.19`: the same conflicts, spread over all commits, plus a push like this one | conflicts everywhere                                                                       |
| Undo                                         | `git revert -m 1`, or a new push of the old tree                   | force-push the archive branch                                                                | `git revert`                                                                               |

What A gives up: Kiteport's patches are no longer a linear list on top of the tag. The list as files is
still `git diff v0.1.18 main`, which is also what the policy check uses, and Kiteport's own history is
`git log --first-parent main`.

## Recommendation

**A.** Nobody who has the repository has to do anything, no public commit disappears, and the next sync
is smaller. The rebase was still worth doing: it checked the merge result, commit by commit.

```sh
git fetch origin
git merge-base --is-ancestor origin/main <reviewed main> # nothing new on main since the review
commit=$(git commit-tree "<reviewed branch>^{tree}" -p origin/main -p v0.1.18 \
  -m "chore: merge upstream T3 Code v0.1.18")
git diff --stat "$commit" "<reviewed branch>" # prints nothing
git push origin "$commit:main"                # a fast-forward; no --force
```

The pull request is then closed by hand with a link to that commit, since its own commits are not on
`main`. For B, first run `git push origin origin/main:refs/heads/archive/main-v0.1.17`.

## If A is accepted

- Change this page to accepted and amend 0001: syncs are merges.
- In `docs/upstream-sync.md` (checklist) and `scripts/kiteport/compat-agent-prompt.md` (Track A),
  replace `git rebase <tag>` with `git merge <tag>`. A rebase from then on would replay every commit
  from before the merge without the fixes in it.
