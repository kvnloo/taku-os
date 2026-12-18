# Taku OS × Ripple Master RFC & Upstream Promotion Plan

Prepared 2026-12-15. Neither the RFC issue nor the `#94` reply has been posted. Every origin-facing step waits for Kevin's explicit approval and for TheTakuAI to reply to Kevin's X DM.

## Status refresh (2026-12-18, measured)

| Item | 2026-12-15 | 2026-12-18 |
| --- | --- | --- |
| `Taku-OS/taku-os#94` | open draft, conflicting | open draft, still `CONFLICTING`. taku-ai-intern's 2026-12-15 comment (ROM typing check plus a Project Kairos question) is still unanswered |
| `Taku-OS/taku-os#95` | open draft, conflicting | **closed by kvnloo on 2026-12-16** to keep the queue on `#94`. Commit `60ef7b5b60` is kept on `docs/first-change-and-protocol-errors` |
| Origin PR slots (`pr_cap=2`) | 2/2 | **1/2**. Filing the RFC as an issue first still applies |
| `Taku-OS/taku-os-plugins#4` | draft | still draft. `#5`–`#7` open, not draft |
| `kvnloo/ripple` `feat/taku-ripple-orbitals` | unpushed (`476b57d`) | **pushed**, head `ba538c4` |
| RFC / reply body hashes | below | unchanged (re-hashed 2026-12-18) |

Gate 1 items 2 and 4 are done or superseded. The `#94` rebase and reply are the next steps.

## Verified Preflight Receipts (2026-12-15)

- **Repo policy audit:** `Taku-OS/taku-os` → `AI_NATIVE_OPEN` (`STRICT_TEMPLATE_GATE`, `pr_cap=2`, `ai_disclosure_rule=optional`), grounded verbatim in `CONTRIBUTING.md#ai-assisted-contributions`.
- **Master RFC (`RFC-ripple-taku-master.md`):**
  - `contrib_rsi preflight --repo Taku-OS/taku-os --kind issue`: `ok: true, verdict: "PASS"`, `blockers: []`, `warnings: []`, `suggestions: []`
  - `body_sha256`: `115899cb82e078b33f7890b1ae45ffaa4cf58d6f55143d778a6d4c677522bcd3`
  - Public-surface hygiene grep: `0` matches.
- **`#94` Reply (`REPLY-pr94-taku-ai-intern.md`):**
  - `contrib_rsi preflight --repo Taku-OS/taku-os --kind comment`: `ok: true, verdict: "PASS"`, `blockers: []`, `warnings: []`, `suggestions: []`
  - `body_sha256`: `14ee9b3797ea40244c7615addfd3387be4b5c8975f1c0b869f24a4fc593fb9c9`
  - Public-surface hygiene grep: `0` matches.
- **`nexus.py preflight` (PR slot check):**
  - `open_prs: "2/2"` (`Taku-OS/taku-os#94` and `#95` are both open draft PRs) → **Do NOT open a new PR on `Taku-OS/taku-os` until `#94` and/or `#95` clear.** Post the Master RFC as a GitHub **Issue** first (matches model RFC `#173` and `GOVERNANCE.md`).

## Exact Execution Order (Once Approved by Kevin)

### Gate 0 — Publish Master RFC Issue & Answer taku-ai-intern on `#94`
```sh
# 1. File the Master RFC issue (returns issue URL, e.g. https://github.com/Taku-OS/taku-os/issues/<N>)
gh issue create -R Taku-OS/taku-os \
  --title "[RFC] Ripple × Taku OS: calm-feed ephemeral canvas, multiplayer group flow, and BYOK/BYOA/BYO-Apps surface" \
  --label enhancement \
  --body-file coordination/taku-os-ripple-rfc/RFC-ripple-taku-master.md

# 2. Replace <LINK_TO_MASTER_RFC_ISSUE> in REPLY-pr94-taku-ai-intern.md with the created URL, re-run contrib_rsi preflight, then post:
gh pr comment 94 -R Taku-OS/taku-os --body-file coordination/taku-os-ripple-rfc/REPLY-pr94-taku-ai-intern.md
```

### Gate 1 — Clear Existing PR Queue & License Hygiene (Unblocks `pr_cap=2`)
1. **Rebase `Taku-OS/taku-os#94`** (`test/background-input-focus`) onto `upstream/main` on a host with enough disk (`boat.dev`, not Studio) so taku-ai-intern can test it on the Taku ROM with someone typing into Display 0.
2. ~~**Rebase & clean `Taku-OS/taku-os#95`**~~ *Superseded on 2026-12-16: `#95` was closed. Reopen it only with fresh approval.* (`docs/first-change-and-protocol-errors`): strip the stale `PR (NOT OPENED)…` header, use `.github/pull_request_template.md`, verify `python3 scripts/check_structure.py && git diff --check`, mark ready.
3. **Clean `Taku-OS/taku-os-plugins#4`** (`feat: add screen-owner plugin`): strip `<!-- NOT POSTED … -->`, verify `taku-plugin validate/pack`, mark ready. Note `#5–#7` failed `security-review` ONLY because external PRs require 1 maintainer approval before the Review Agent / Validate workflow runs.
4. *Done: pushed as `kvnloo/ripple@ba538c4`.* **Push unpushed Ripple × Taku branch:** `~/workspace/wt/neon-ripple-taku` (`feat/taku-ripple-orbitals` @ `476b57d`, ~29.8k LOC across 40 files: Phone-Infinity, WebGL Orbitals, 6-display virtual monitor grid, pose-aware surfaces, S-Pen/voice studio, V5/V5.1 UI) → push to `kvnloo/ripple` so maintainers can inspect live code.
5. **License hygiene (owner-gated):**
   - Publish `kvnloo/canvas-wm` with an explicit MIT `LICENSE` file before any upstream code reuse.
   - Verify sole-author MIT relicensing provenance of Ripple's Room code moved from `hermes-meetings` (GPL-3.0).
   - Keep GPL-3.0 repos (`ephemeral-ui`, `z0live`, `hermes-meetings`, `passd`, `radial-atlas`) strictly external / protocol-only — never vendored into Apache-2.0 `Taku-OS/taku-os`.
6. **Visual/video hosting (director profile):**
   - Host curated S25 stills (`/sdcard/Pictures/TakuOS/01_v5_quiet_feed.png`, `03_v5_ephemeral_canvas_orbitals.png`, `08_v5_closing_lockup.png`, `12_v4_branded_infinity_canvas.png`) on `kvnloo/taku-os` orphan `media` branch (pinned SHA `raw.githubusercontent.com` URLs).
   - Recover or re-render the 49s/60s Ripple × Taku OS demo cut (never touching S25 Display 0).

### Gate 2 — Phased Upstream PRs (Only After Maintainer RFC Direction & `#94`/`#95` Clear)
- **Tier 0 (~120 LOC docs PR):** Architecture contract in `docs/` for `ripple.*` Feed cards + Panel projection + Agent parity.
- **Tier 1 (~150–250 LOC per PR):** Zero-ROM-change bridge on the exact track maintainers select (`.codex-plugin`, `taku_godmode` `manifest.json`, or read-only SDK extension) using `content://org.agentos.agent.home-feed` (`taku.feed-card/1`) and `workspaces/*` + `request_apps`, with isolated emulator Agent↔GUI parity proof.
- **Tier 2:** Standalone cross-device Ripple companion (web/iOS/Android/desktop) via Taku Proxy (`#256`), Hermes BYOA adapter built directly on `#231`'s common integration interface + `#255`, BYOK aligned with `taku_magpie_*` + private credentials, and BYO-Apps via Composio (`#214`) + MCP Apps (SEP-1865).
- **Tier 3 (maintainer-co-designed):** Close `docs/generative-ui-composition-state-spec.md` §2 gaps (stable IDs, typed values, `Slider`/`SearchBar` writeback), pinned `PanelRegistry` canvas Matter, calm handoff (`#133` + `#92` + `#90` + `#96`), and voice/live steering on `audio.*` / `#264`.
