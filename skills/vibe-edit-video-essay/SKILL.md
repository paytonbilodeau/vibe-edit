---
name: vibe-edit-video-essay
description: Edit a narrated documentary or video essay in Vibe Edit with deliberate pacing, filmic color, J/L transitions, and chapter cards.
---

# Vibe Edit: Documentary and Video Essay

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Preserve cadence**: cut retakes and dead air with `balanced` or `conservative` pacing (`vibe_run_first_cut`), leaving breathing room between major chapters.
2. **Cohesive filmic color**: grade with `film_matte` or `warm_editorial` Look presets (`vibe_apply_grade`) and match archival/B-roll clips via `vibe_match_color`.
3. **Smooth narrative joins**: bridge interviews and B-roll using J-cuts and L-cuts (`vibe_split_edit`) plus restrained dissolves (`vibe_apply_transition` `dissolve` or `dip`).
4. **Chapter cards & motion evidence**: render styled chapter cards and data explainers via `vibe_plan_beats` + `vibe_render_motion`.
5. **Score under narration**: add the score as a `music` edit on the mix (`vibe-edit-music-duck`), about 27 LU under the voice. For a louder score, set `luUnderVoice` lower and `duck: "words"`.

## Before you call it done

Run `vibe-edit-final-review` on the final file. Every number on screen must be said in the narration or come from a source.
