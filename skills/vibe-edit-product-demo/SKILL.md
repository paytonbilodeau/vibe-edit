---
name: vibe-edit-product-demo
description: Produce a tight, benefit-first product demo or launch video in Vibe Edit with beat-synced reveals and crisp motion callouts.
---

# Vibe Edit — Product Demo & Launch

1. **Lead with the payoff**: keep the first 5 seconds tightly cut (`vibe_run_first_cut` `tight`) showing the concrete result immediately.
2. **Map the music track**: call `vibe_detect_beats` on your music bed to align visual transitions and product reveals to downbeats.
3. **Zoom into hero UI moments**: locate active controls with `vibe_detect_screen_activity` and apply crisp zooms (`vibe_reframe_punch_in`) or transitions (`vibe_apply_transition` `whip` / `zoom`).
4. **Add callout graphics**: render crisp transparent overlays via `vibe_render_motion` or `vibe_render_html_graphic` (HTML/Three.js).
5. **Mix voice & music**: lock narration at `-16 LUFS`, then duck the music bed cleanly under speech (`vibe_duck_music`).
