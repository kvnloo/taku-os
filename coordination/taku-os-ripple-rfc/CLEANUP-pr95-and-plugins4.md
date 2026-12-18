# Upstream PR Body Cleanups (Ready to Apply After Rebase / Kevin OK)

## 1. `Taku-OS/taku-os#95` (`docs: fix first-change mismatches and add protocol error troubleshooting`)
> **Superseded on 2026-12-18:** kvnloo closed `#95` on 2026-12-16 to keep the queue on `#94`. Commit `60ef7b5b60` is kept on its branch. The steps below apply only if the PR is reopened.

- **Current issue:** Draft PR is `CONFLICTING/DIRTY` and its live body still begins with internal draft text (`PR (NOT OPENED)…`).
- **Action:** Rebase `docs/first-change-and-protocol-errors` onto `upstream/main`, verify `python3 scripts/check_structure.py && git diff --check`, strip the `NOT OPENED` header, replace body with Taku's exact `.github/pull_request_template.md`, and mark ready for review (clears 1 of 2 open PR slots under the `pr_cap=2` envelope).

## 2. `Taku-OS/taku-os-plugins#4` (`feat: add screen-owner plugin`)
- **Current issue:** Draft PR is `MERGEABLE`, body still begins with `<!-- NOT POSTED … -->`.
- **Action:** Strip the `<!-- NOT POSTED … -->` header, verify `taku-plugin validate` / `pack` output is byte-identical, mark ready for review, and ask maintainer to approve workflow runs.

## 3. `Taku-OS/taku-os-plugins#5, #6, #7` (`z0live-voice`, `orbitals-visualizer`, `elements-workspace`)
- **Verified root cause of red `security-review` check:** NOT a code security finding — the check summary is literally:
  > *"Maintainer approval required | External contributor PRs do not run the automated Review Agent; at least 1 non-author repository maintainer with write access must review and approve commit `<sha>` before merging."*
  And `Validate plugins` is `action_required` waiting on maintainer workflow approval.
- **Recommendation:** Keep `#4` (`screen-owner`) and `#5` (`z0live-voice`) aligned with the Master RFC Tier 1; optionally ask Kevin whether to pause/consolidate `#6` and `#7` after `#4`/`#5` land so maintainers aren't flooded with 4 simultaneous unreviewed plugin PRs.
