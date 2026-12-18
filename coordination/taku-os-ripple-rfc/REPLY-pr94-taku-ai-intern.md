Thanks for taking a look! Two quick updates:

- **Rebase for ROM typing test:** This branch conflicts with current `main`. I will rebase it onto `upstream/main` so you can run the side-by-side focus check directly on the Taku ROM with an active text field on Display 0.
- **Project Kairos / what we're building:** `site/flow-engineering-concepts` was an early concept page exploring low-friction, bring-your-own-hardware voice/wearable ergonomics paired with background-display isolation (`#89`, `#90`, `#91`/`#94`, `#92`, `#96`).
- That work has converged with **Ripple** ([`kvnloo/ripple`](https://github.com/kvnloo/ripple), MIT) — a calm-feed to ephemeral infinite-canvas workspace for multiplayer, multi-agent group flow and BYOK/BYOA/BYO-Apps across Taku OS and companion devices.

I put together a phased master RFC connecting these pieces: `<LINK_TO_MASTER_RFC_ISSUE>`. Note that I still have not run the typing-field check on a physical Taku ROM myself, so emulator-only caveats stay as written until you or I verify it on ROM. Would love your take on the Tier 0/1 starting hooks there!
