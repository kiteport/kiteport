# 0001 — Fork upstream T3 Code at a stable tag; standalone repo

**Status:** accepted (2026-12-22), matches the architecture council verdict (3–0 fork).

> **Amended 2026-12-28 (user decision):** a sync is a **merge** of the next stable tag, not a
> rebase, and lands on `main` without a force-push. See
> [2026-12-27](./2026-12-27-landing-upstream-syncs.md). The first sync, to `v0.1.18`, was prepared as a
> rebase and landed as a merge.

## Context

Pairing/auth, DPoP, orchestration v2, projections, checkpoints and ~280 WS RPCs are the expensive
part of a T3 Code Environment. Rebuilding them from scratch would make the app rediscover required
behaviour by trial and error.

## Decision

- Build Kiteport on upstream T3 Code **stable tag `v0.1.17`**, pinned in `docs/upstream-sync.md`
  and `scripts/kiteport/upstream-policy.json`.
- Public repo `kiteport/kiteport` is a **standalone repository** (not a GitHub fork, no unrelated
  history): `main` is upstream `v0.1.17` history + Kiteport commits; `upstream` remote points at
  `pingdotgg/t3code`; future syncs are rebases onto the next stable tag. Nightlies are never merged
  automatically.
- Keep the diff small: Kiteport code lives in new owned files (`packages/claude-cloud`,
  `apps/server/src/kiteport`, launcher scripts, docs) plus a documented touched-upstream list.
  CI (`scripts/kiteport/check-upstream-diff.mjs`) fails when an upstream file outside the lists
  differs.
- Renaming the server package to `kiteport` changes Effect `Context.Service` deterministic keys
  (`t3/...` → `kiteport/...`); those one-line renames across `apps/server/src` are allowed by the
  policy as `contextKeyRenameRoots`.

## Consequences

- Full T3 protocol compatibility on day one, including T3 Connect (public relay identifiers kept).
- Upstream edits must be recorded in `docs/upstream-sync.md`; upstream `t3` hard-coded names in
  updater/build scripts are patched to Kiteport's release identity.
- **Reopen trigger:** if the WS-RPC census shows normal Kiteport flows use only ≤ ~25–35 distinct
  RPC methods/subscriptions (vs ~280 upstream), revisit building the environment from scratch.
- **Census update (2026-12-23):** the automated WS-RPC/CLI normal-flow E2E in
  `scripts/kiteport/e2e.ts` uses 7 distinct WS-RPC methods/subscriptions (3 requests, 4
  subscriptions; recorded in `docs/t3-compatibility.md`), below the ~25–35 reopen threshold. The
  trigger is not met for the recorded core flow; the census does not cover optional panels/features.
