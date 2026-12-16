---
name: vibe-edit-video-essay
description: Edit a narrated documentary or video essay in Vibe Edit with deliberate pacing, filmic color, J/L transitions, and chapter cards.
---

# Vibe Edit — Documentary & Video Essay

1. **Preserve cadence**: cut retakes and dead air with `balanced` or `conservative` pacing (`vibe_run_first_cut`), leaving breathing room between major chapters.
2. **Cohesive filmic color**: grade with `film_matte` or `warm_editorial` Look presets (`vibe_apply_grade`) and match archival/B-roll clips via `vibe_match_color`.
3. **Smooth narrative joins**: bridge interviews and B-roll using J-cuts and L-cuts (`vibe_split_edit`) plus restrained dissolves (`vibe_apply_transition` `dissolve` or `dip`).
4. **Chapter cards & motion evidence**: render styled chapter cards and data explainers via `vibe_plan_beats` + `vibe_render_motion`.
5. **Score under narration**: duck background score via `vibe_duck_music` (`depthDb: -20`, `fadeDown: 0.4`, `fadeUp: 1.0`).
