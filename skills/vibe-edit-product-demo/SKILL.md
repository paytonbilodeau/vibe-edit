---
name: vibe-edit-product-demo
description: Produce a tight, benefit-first product demo or launch video in Vibe Edit with beat-synced reveals and crisp motion callouts.
---

# Vibe Edit: Product Demo and Launch

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Lead with the payoff**: keep the first 5 seconds tightly cut (`vibe_run_first_cut` `tight`) showing the concrete result immediately.
2. **Map the music track**: call `vibe_detect_beats` on your music bed to align visual transitions and product reveals to downbeats.
3. **Zoom into hero UI moments**: locate active controls with `vibe_detect_screen_activity` and apply crisp zooms (`vibe_reframe_punch_in`) or transitions (`vibe_apply_transition` `whip` / `zoom`).
4. **Add callout graphics**: render crisp transparent overlays via `vibe_render_motion` or `vibe_render_html_graphic` (HTML/Three.js).
5. **Mix voice and music**: lock and master the narration first (`vibe_lock_cut_and_master`), then add the bed as a `music` edit on the mix (`vibe-edit-music-duck`), about 27 LU under the voice.

## Before you call it done

Run `vibe-edit-final-review` on the final file. Every number and claim on screen must be said in the video or come from a source.
