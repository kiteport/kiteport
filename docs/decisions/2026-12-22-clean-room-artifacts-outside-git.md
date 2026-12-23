# Mobile app study artifacts live outside git; only derived facts and redacted fixtures are committed

Date: 2026-12-22 · Status: accepted (user constraint)

After the iOS IPA was downloaded, the user required a clean-room pass: no proprietary artifacts or
decompiled output in the repository **or its git history**. The IPA (68 MB), extracted app bundle,
strings dumps, disassembly (420 MB) and any future HARs/APKs/decompiler output live outside git; the
repo holds only our clean reimplementation, own notes, redacted API-call fixtures and derived facts
(endpoint paths, header names, app versions, observed shapes).

**Decision**

- Study artifacts go to the NAS `thinkbox:/pool0/main/agents/data/kiteport/mobile-apps/` (documented
  in `docs/DATA.md`) or gitignored `tmp/`. Never commit IPA/APK/AAB binaries, jadx/smali/IDA/
  class-dump dumps, extracted bundles, large string extracts, raw HARs or third-party icons/screenshots.
- `scripts/kiteport/compat-probe.mjs --check-mobile` downloads refreshed mobile artifacts to
  `KITEPORT_MOBILE_ARTIFACT_DIR` (default `~/.kiteport/mobile-apps/`) and records bytes + SHA-256 in
  a manifest outside the repo. (Amended 2026-12-23: the daily sentinel now runs in T3 Code and
  stores artifacts under `~/kiteport/tmp/mobile-apps/`, archiving new versions to the NAS; the
  GitHub Actions workflow and its `kiteport-mobile-artifacts` upload were removed.)
- Audit history (not just HEAD) before pushing. If an artifact slips in, strip it, rewrite the branch
  and `git push --force-with-lease`. When rewriting, carry the final blob into every later commit's
  tree as well — later commits hold the older blob and silently revert the change.
- The kickoff prompt (scratch `PROMPT.md` and `docs/research/2026-12-21-kickoff-prompt.md`) carries
  this rule as amended §15.

**Rejected**

- Keeping the IPA/dumps in git or Git LFS: proprietary artifacts in every clone and in history.
- Keeping artifacts only on the local machine: disposable Macs lose them; the NAS is canonical.
- Adding artifacts in a later commit: the history would still contain them; the audit covers history.

**Reopen if** an artifact itself becomes a required product fixture (unlikely; fixtures must stay
redacted and our own).
