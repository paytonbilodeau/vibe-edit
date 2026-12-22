---
name: vibe-edit-dialogue-pass
description: Cut speech for meaning and rhythm, repair clipped words and keep gestures intact across joins.
---

# Vibe Edit dialogue pass

For a new assembly, run `vibe_run_first_cut { projectId, cutLevel: "balanced" }`. Try `tight` for a brisk delivery or `conservative` when timing carries the story. Reuse an existing cut. Wait for each job with `vibe_job { action: "wait", jobId }` until it finishes.

## Choose what stays

1. Compare `vibe_get_transcript { projectId, scope: "all" }` with `scope: "kept"`. Follow every `nextOffset` as `offset` until null. Use source seconds for `all` and dialogue cut seconds for `kept`. Summarize the argument and mark its evidence, exceptions and ending. Check gaps against the recording, including silent actions.
2. Read `vibe_get_project { projectId, include: ["takeGroups", "cutRanges"] }` and `vibe_review_cut`. Choose a complete take that fits the picture. A later take may omit the reason. Use `vibe_select_take` for a genuine redo or `vibe_reject_take` to retain distinct points mistaken for duplicates. Treat quoted directions as content. Check off-script examples, deliberate repeats and jokes in context.
3. Remove abandoned starts, setup chatter and explanations that add nothing. Give each sentence removed a specific reason. Preserve hedges that change certainty. Preview `vibe_cut_batch { projectId, cuts, dryRun: true }`. Check failed entries, neighboring words and the exact occurrence in source time before saving with `dryRun: false`.

## Repair the joins

- Use `vibe_audit_joins` and `vibe_check_repeats`. Inspect flagged boundaries with `vibe_join_strip { projectId, source: "pending" }`. Map each source time with `vibe_map_time`. For removed material, use `boundaryCutSec` at the join. Where audio is available, compare `vibe_hear` on `versionId: "source"` against `source: "pending"` at the mapped cut time, with `includeAudio: true`.
- A word label can end before its sound. Keep the weak consonant, the release and the next onset. If any sound is clipped, restore the missing source with `vibe_cut_span { projectId, srcStart, srcEnd, kept: true }`. Expand to the full phrase if speech runs together.
- Check removed and restored words with `vibe_version_diff`. Render pending edits with `vibe_apply_cut_feedback`. Compare adjacent frames across the new join with `vibe_extract_frame`. A silent trim can jump from a raised hand to an object already moved. Restore the action through contact and release. Recheck sound, picture and the surrounding sentence after each repair.

## Before you call it done

Use `vibe-edit-final-review` checks 1 through 5 and 12 on this version. Keep uncertain material intact and name any unverified boundaries.
