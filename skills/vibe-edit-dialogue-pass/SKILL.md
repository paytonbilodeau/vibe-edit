---
name: vibe-edit-dialogue-pass
description: Articulation-safe dialogue cleanup in Vibe Edit. Removes abandoned starts, repeated takes (picking the cleanest take), stutters, optional fillers, and dead air while preserving consonant tails and natural rhythm.
---

# Vibe Edit — Dialogue Pass

Use this workflow to clean raw talking-head or narration recordings without chopping consonant releases or word endings.

## Workflow
1. **Run first cut** with `vibe_run_first_cut` (`tight` for Shorts/Reels, `balanced` for YouTube long-form, `conservative` for mistakes/markers only).
2. **Inspect multi-take groups**: call `vibe_get_project` with `include: ["cutRanges"]`. Review every `takeGroupId` and swap takes with `vibe_select_take` whenever an earlier delivery has stronger energy or authenticity.
3. **Audit cut edges**: call `vibe_audit_joins` to inspect RMS dBFS level strips (`-52 -48 | -54 -36`) around every join. Any join touching speech or clipping a `/t/`, `/k/`, `/p/`, or `/s/` release must be nudged outward via `vibe_toggle_cut_range` (`srcStart`/`srcEnd`).
4. **Check for leftovers**: call `vibe_check_repeats` to catch any remaining repeated phrases, stray sub-0.45s clips, or awkward pauses.
5. **Confirm by ear & eye**: pull a quick audition clip (`vibe_extract_audio_clip`) or paired `vibe_sound_picture` at disputed joins before calling `vibe_lock_cut_and_master`.
