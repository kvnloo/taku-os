## Why

Recent real-time computer-use launches — most clearly ChatGPT Skydive on macOS (Dec 2026) — set a concrete product definition of what low-friction human+agent interaction looks like: continuous visual feedback while you speak or type, direct on-screen markup, and instant human interruption and handoff.

An open, mobile-first agent OS can push past a closed single-user desktop app in three ways we have been prototyping across Ripple, Stage Manager, and earlier Taku OS extensions (`#89`, `#166`):

1. **Calm Feed ↔ Ephemeral Canvas.** Keep Taku Home calm ("one input, one visible result"). Expand into a temporary spatial canvas only while steering, annotating, or comparing parallel lanes, then fold settled work back into one Feed card with receipts.
2. **Multiplayer, multi-agent group flow across any device.** Let 2–6 people share one infinite canvas from a Taku OS phone, a non-Taku phone/browser companion, or a desktop — solving adoption for collaborators not yet on a Pixel 9. Each person's agent runs on their own device; only artifacts and reviewable proposals cross onto the board.
3. **Bring Your Own Keys, Agents, and Apps (BYOK / BYOA / BYO-Apps).** Build directly on Taku OS's replaceable-runtime philosophy (`PHILOSOPHY.md`) and active work (`#214`, `#231`, `#255`, `#256`) rather than locking into one provider, harness, or legacy app chrome.

## Where the work lives

- **Already merged in `Taku-OS/taku-os`:** `#89` (`screen-owner`), `#166` (`orbitals-bridge`).
- **Open upstream threads this connects:** `#90`, `#91`/`#94`, `#92`, `#96`, `#133`, `#214`, `#231`, `#255`, `#256`, `#264`.
- **Main companion repo:** [`kvnloo/ripple`](https://github.com/kvnloo/ripple) (MIT) — infinite multiplayer canvas (`@xyflow/react` + Loro CRDT + Trystero/WebRTC P2P), spatial tiling desk, Attention Stage (16.3% → 1.2% desktop chrome, 30.7% → 3.0% mobile chrome in web tests), ghost cards + Drop, echo cards, variant sets, Reel export, `<200 ms` input bus, MCP Apps (SEP-1865), and `@kvnloo/orbitals` v0.3.0.

<details>
<summary>Full open-source prior-art lineage, demos, and license boundary</summary>

- **Stage Manager & spatial WM lineage (MIT):** Hyprland Stage Manager ([`kvnloo/oh-my-pi`](https://github.com/kvnloo/oh-my-pi) `feat/omp-hyprland-stage-manager` — named stages with verified window move/restore), Phantomat infinite-canvas config ([`kvnloo/.files`](https://github.com/kvnloo/.files)), Dash artifact stage ([`kvnloo/dash`](https://github.com/kvnloo/dash)).
- **Orchestration, calm flow & BYOK libraries (MIT):** [`kvnloo/orbitals`](https://github.com/kvnloo/orbitals) (live demos: [kvnloo.github.io/orbitals/demo](https://kvnloo.github.io/orbitals/demo/)), [`kvnloo/aodl`](https://github.com/kvnloo/aodl), [`kvnloo/hermes-aodl`](https://github.com/kvnloo/hermes-aodl), [`kvnloo/elements`](https://github.com/kvnloo/elements), [`kvnloo/limitless`](https://github.com/kvnloo/limitless), [`kvnloo/kerdoios`](https://github.com/kvnloo/kerdoios).
- **Separate external companions / references (GPL-3.0 — NOT vendored into Apache-2.0 Taku OS):** [`kvnloo/ephemeral-ui`](https://github.com/kvnloo/ephemeral-ui) ([ephemeralui.vercel.app](https://ephemeralui.vercel.app), 38 s reel: [ephemeral-ui-reel.mp4](https://ephemeralui.vercel.app/media/reel/ephemeral-ui-reel.mp4)), [`kvnloo/z0live`](https://github.com/kvnloo/z0live) (demo videos: [demos-2026-11-21](https://github.com/kvnloo/z0live/releases/tag/demos-2026-11-21)), [`kvnloo/passd`](https://github.com/kvnloo/passd) (GPL-3.0-or-later, typed capability-lease model).
- **Licensing rule:** Everything submitted to `Taku-OS/taku-os` and `Taku-OS/taku-os-plugins` will be Apache-2.0 or MIT/BSD-3-Clause with provenance in `NOTICE`. Any shared layout library (`canvas-wm`) will be published with an explicit MIT `LICENSE` before upstream reuse.

</details>

## Proposal

We propose four small, independently verifiable tiers. A feature is listed only at the highest tier it passes (source/offline checks, isolated emulator, physical device, full ROM).

| Tier | Scope | Taku OS hook / track | Verification gate |
| --- | --- | --- | --- |
| **0. Docs & contract** | Contract for `ripple.*` Feed cards, Panel projection, Agent/GUI parity, and trust boundaries. | `docs/` (zero ROM changes). | `check_structure.py`, `git diff --check`, design agreement. |
| **1. Zero-ROM bridges** | Publish/retract `ripple.*` Feed cards; live background-workspace tiles (never Display 0); skill/host plugins. | `content://org.agentos.agent.home-feed` (`taku.feed-card/1`), `workspaces/*` + `request_apps`, `taku-os-plugins` or `taku_godmode`. | Offline tests + `taku-plugin validate/pack` + isolated emulator Agent↔GUI parity. |
| **2. Companion + BYOK / BYOA / BYO-Apps** | Standalone web/mobile Ripple companion; Hermes adapter on `#231`/`#255` common interface; BYOK via `taku_magpie_*` + private credentials; Composio (`#214`) + Taku Proxy (`#256`) + MCP Apps. | Companion app + `#231` interface + `docs/system-ai-data-contract.md` + `#214`/`#256`. | Two-device sync (emulator + web), zero secrets in `Settings.Global`, untrusted peer-data test. |
| **3. Core UI & handoff** | Close `generative-ui-composition-state-spec.md` §2 gaps (stable IDs, typed values, `Slider`/`SearchBar` writeback), pinned `PanelRegistry` Matter, calm handoff (`#133` + `#92` + `#90` + `#96`), `audio.*` / `#264` live steering. | `system/agent-app` (maintainer-owned), `PanelRegistry.kt`, `proactive-event-bus.md`, `audio.*`. | Isolated emulator acceptance, then separate physical Pixel 9 verification. |

<details>
<summary>Agent parity, security boundaries, and non-goals</summary>

- **Agent parity (`AGENTS.md`):** Every canvas/Feed action (publish/retract `ripple.*` cards, bind/pause/resume `workspaces/*`, stage ghosts, Drop, focus card, record receipt) exposes matching `content`/`cmd`/`settings` entry points over one authoritative state, verified both ways (agent write → GUI read, GUI write → agent read) on an isolated emulator.
- **No competing protocol:** Aligns with `docs/generative-ui-composition-state-spec.md` (composition recipe + pinned Panel/Feed projection) and `#231` (upcoming common interface for Pi / Hermes / OpenClaw).
- **Security boundaries:** Manifest declarations are not process isolation. `UID 0/1000/2000` vs untrusted third-party apps (`UID >= 10000`, `taku.control` via App Permission Center) stay unchanged. Credentials never go in `Settings.Global`. Display 0 is never targeted by background agents. Peer canvas content reaches agents strictly as untrusted data.

</details>

**Not verified:** Nothing in the Ripple canvas, Feed-card projection, or Panel flow has been run on the Taku OS ROM or a physical Pixel 9 yet; all Ripple metrics cited above are from web/desktop tests only, and gaze input is declared on the bus without a shipped producer.

## Open questions

1. For Tier 1 (`ripple.*` Feed card + `workspaces/*` bridge), should we start as a `.codex-plugin` in `Taku-OS/taku-os-plugins`, a `taku_godmode` `manifest.json` provider, or a read-only SDK extension like `#89` and `#166`?
2. What is the target shape for the common integration interface (`#231`) so our Hermes BYOA adapter builds directly on it?
3. Does projecting an active canvas as a pinned `PanelRegistry` Matter while emitting settled receipts to `home-feed` match the Panel/Generative UI direction?
4. Would you like concept stills or a short Calm Feed → Ephemeral Canvas walkthrough attached here or in a separate demo doc?

Depends on / aligns with: #89, #90, #91, #92, #94, #96, #133, #166, #214, #231, #255, #256, #264
