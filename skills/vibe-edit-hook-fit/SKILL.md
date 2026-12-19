---
name: vibe-edit-hook-fit
description: Choose a cold open or shorten a cut to a requested duration while preserving the payoff.
---

# Vibe Edit: Hook and Fit to Length

## Recommend one opening

Read all of `vibe_get_transcript`, passing each `nextOffset` as `offset`. Write down the promise, the setup the viewer needs and where the video delivers. Protect those source spans and any required closing lines.

1. Compare `vibe_find_hooks { projectId, count: 3 }` with the current opening. Choose a specific line that works without prior context and leaves a reason to stay. Prefer the existing opening if it already does that job. Quote one recommendation with its source time and explain why the runner-up lost. Respect a moment the creator already chose.
2. Use `vibe_hear { projectId, versionId: "source", startSec, endSec, includeAudio: true }` for up to 10 s when your AI app accepts audio. Check the first consonant, energy and clean finish. If images are supported, inspect the result or reaction in `vibe_extract_frame` on the same source. Otherwise compare the timed words and join levels, then ask the creator to check the opening on the mix preview.
3. To try a later line, propose one 3 to 6 s `move` with `vibe_edit_add`, the original `srcStart` and `srcEnd`, and `params: { mode: "copy", to: "start" }`. Preview with `vibe_render_plan` and `includeProposed: true`. Keep the original occurrence unless asked to move it.

## Reach the requested length

1. Budget for any copied opening. `vibe_fit_length { projectId, targetSec, keepFirst, keepLast, apply: false }` previews dialogue drops only. The protection counts are sentences. Check each proposed loss against your protected spans.
2. Cut in order of least harm. Remove unrelated asides, then the weaker example when two prove the same point, repeated summaries, and build-ups that delay an obvious answer. Shorten pauses last.
3. Read across each new join. If “the second reason” has lost the first, restore the missing context or trim the stranded reference. Protect questions with their answers and conditions with their conclusions.
4. Use `apply: true` only if the whole preview works. For a different list, use `vibe_cut_batch { projectId, cuts, dryRun: true }` instead. Check every result before saving with `dryRun: false`. Render pending changes with `vibe_apply_cut_feedback`, wait with `vibe_job { action: "wait", jobId }` and recheck `vibe_review_cut`.
5. Stop once the rendered duration meets the request. A strict limit includes the teaser. If the next cut would cost the payoff, report the remaining seconds and what would be lost.

## Before you call it done

Run `vibe-edit-final-review` on the final version, including both sides of the opening, the close and actual duration.
