---
name: vibe-edit-dialogue-pass
description: Articulation-safe dialogue cleanup in Vibe Edit. Removes abandoned starts, repeated and reworded takes (picking the cleanest one), stutters, optional fillers and dead air while keeping word endings, consonant releases and natural rhythm.
---

# Vibe Edit: Dialogue Pass

Clean raw talking-head or narration recordings without chopping word endings.

## What the cutter already does
- Ignores transcript ghosts (a decoder repeating the last line over room tone, or words with no sound under them), so the real final line is never treated as an earlier take.
- Groups restarts, including reworded ones after a reset pause ("If you're entering the game..." then "If you're trying to get into..."), and keeps the best-scoring take.
- Grows early-ending words to the end of their sound, then pushes every edge past decays, fricatives and stop releases.
- Splits only at measured pauses. Soft words in a noisy room stay in.
- Joins small gaps instead of cutting the picture for a few hundredths of a second.

## Workflow
1. **First cut** with `vibe_run_first_cut`: `tight` for Shorts and Reels, `balanced` for long-form, `conservative` for markers and mistakes only.
2. **Takes**: `vibe_get_project` with `include: ["cutRanges"]`. For each `takeGroupId`, swap with `vibe_select_take` when an earlier delivery has better energy.
3. **Review**: `vibe_review_cut` lists every problem a person would hear: joins inside running speech, the same word on both sides of a join, a dropped final line, a mid-sentence ending, long kept pauses and tiny pieces. Fix every `fix` item; play every `check` item.
4. **Pacing by section**: when one stretch drags, `vibe_tighten_range` with `startSec`/`endSec` (source time) shortens only the pauses there. Preview first with `apply: false`.
5. **Edges by hand**: `vibe_audit_joins` shows levels around each join. Nudge a range outward with `vibe_toggle_cut_range` (`srcStart`/`srcEnd`) when a release is touched.
6. **Leftovers**: `vibe_check_repeats` catches repeated phrases and stray short clips.
7. **Listen**: pull `vibe_extract_audio_clip` or `vibe_sound_picture` at any disputed join, then run `vibe_review_cut` again before `vibe_lock_cut_and_master`.
