---
name: vibe-edit-vlog
description: Edit a vlog or lifestyle story in Vibe Edit with location color matching, natural pacing, B-roll transitions, and ducked music.
---

# Vibe Edit: Vlog and Lifestyle Story

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Keep personality intact**: use `balanced` pacing (`vibe_run_first_cut`) so reactions and ambient beats survive while retakes and dead gaps go.
2. **Match outdoor/indoor lighting**: inspect scenes with `vibe_analyze_color` (including HDR/Log auto-conversion) and match mismatched shots with `vibe_match_color`.
3. **Weave A-roll and B-roll**: connect location changes with J/L cuts (`vibe_split_edit`) and purposeful whip/dissolve transitions (`vibe_apply_transition`).
4. **Music bed**: detect beats (`vibe_detect_beats`) for montage sequences and keep music under the dialogue (`vibe-edit-music-duck`).

## Before you call it done

Run `vibe-edit-final-review` on the final file and report every line.
