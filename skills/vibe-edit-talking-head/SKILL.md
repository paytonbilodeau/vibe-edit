---
name: vibe-edit-talking-head
description: Shape a long presentation into a clear argument, from complete takes to a finished local draft.
---

# Vibe Edit long presentation

1. **Find the thread.** For a new assembly start with `vibe_run_first_cut { projectId, cutLevel: "balanced" }` and wait with `vibe_job`. Read `vibe_get_transcript { projectId, scope: "all" }` using each `nextOffset` as `offset` until null. Mark where the recording raises a question, shows evidence and changes the viewer's understanding. Preserve its qualifications, even when the script differs.
2. **Build the opening.** Match the title to an actual result or conflict early. Let a short example answer the obvious doubt. Enter the first useful step without repeating the introduction. Check the opening in context before applying its visual choices across the video.
3. **Edit each section.** Use `vibe-edit-dialogue-pass`. Choose the complete take with the strongest explanation. Drop a second summary if it adds nothing. Keep a similar line that adds a counterexample or changes the stakes. Give a difficult explanation, reaction or demonstration room. Use `vibe-edit-tighten-pauses` only where the delivery stalls.
4. **Check the cut as a whole.** Read across chapter joins for missing references, skipped steps and repeated promises. Confirm that each question gets its answer. Inspect the last syllable and the speaker's return to rest. Apply pending edits and verify the latest cut before finishing.
5. **Finish once.** Use `vibe-edit-audio-cleanup` and `vibe-edit-color-grade` to choose settings for a single `vibe_lock_cut_and_master` on the clean cut. Reuse its sound for visual revisions.
6. **Direct attention.** Read `vibe_plan_get`. Use `vibe_edit_add` with `atWord` to anchor supporting footage on the relevant phrase. Show the real screen for a procedure, a diagram for a relationship and the speaker for an admission. After a dense sequence, return to an uninterrupted explanation. Hold important labels still. Use a restrained `zoom` for a turning point and let a chapter change reset the framing.

## Before you call it done

Use `vibe-edit-final-review` for the full draft. Preview the opening and the hardest section with `vibe_render_plan` and `includeProposed: true`. Keep the chosen layers with `vibe_edit_review`, validate the plan and render the full final mix. Compare the finished chapter sequence with the original argument to catch missing steps.
