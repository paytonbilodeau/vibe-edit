---
name: vibe-edit-short
description: Make a self-contained vertical short from a recording, with readable text and a checked 9:16 export.
---

# Vibe Edit vertical short

Work through the first draft from the brief. Preserve a requested opening, ending and format. For a new dialogue cut from an existing long edit, use `vibe_create_project` with the original recording to keep the long edit intact. Mixes share those cuts.

## Make the point clear

1. Start a new cut with `vibe_run_first_cut` or use the existing assembly. Follow `vibe-edit-dialogue-pass`. Read `vibe_get_transcript { projectId, scope: "all" }` through every `nextOffset` as `offset` until null. Select a moment with a clear subject, a reason to care and an answer. Keep the detail that makes the answer surprising.
2. Test the opening silently and as speech. A viewer should recognize the subject in the first picture and understand the first line without a previous episode. Match the title to what the clip proves. Remove dead lead-in and repeated setup. Preserve the first sound, necessary context, the final syllable and the visible result.
3. Preview removals with `vibe_cut_batch` and `dryRun: true`. Check both sides, save with `dryRun: false` and render pending cuts with `vibe_apply_cut_feedback`. Wait for jobs with `vibe_job`. Compare any tight cut against the full gesture. Use `vibe-edit-hook-fit` for a time limit.
4. For a full finish, choose sound and color together and use `vibe_lock_cut_and_master` once on the settled dialogue cut. Reuse that master for picture changes. After changing dialogue, apply the new cuts and master that clean version.

## Compose the vertical mix

- Reuse the intended `mixId` or call `vibe_mix_create { projectId, name: "Short", aspect: "9:16", platform: "all", copyEdits: false }`. Read `vibe_plan_get` first. If face framing wanders, try `vibe_mix_update` with `reframe: "center"` or `"fit"` and check the hands and subject.
- Use `vibe_edit_add` on that mix. Follow `vibe-edit-captions` for a single track across speech. For an immediate hook use `firstCueAtZero: true` only if it reveals nothing early. If the picture needs identification, place a short built-in `title` with `params: { style: "lower_third", text, durationSec }`. Use the first kept source time as `srcStart`. Check the actual first frame after a move or copy. Drop a redundant title if it crowds the captions.
- Show the change when the speaker names it. Add a `graphic` or an `overlay` only when it clarifies that change. Vary the treatment by subject across a batch. Keep the best reaction visible.
- For phone playback, try cleared music 22 to 24 LU below the voice or effects from `vibe_list_sfx` at 18 to 22 LU below it using `luUnderVoice`. Match an effect to visible contact. Remove it if it masks speech.

## Before you call it done

Use `vibe-edit-final-review` on the vertical file. Preview with `vibe_render_plan` including proposals. Check frame zero, the last frame and text clearance inside every punch-in with `vibe_extract_frame` and `mixId`. Keep the selected edits with `vibe_edit_review`, validate with `vibe_plan_validate` and render the full mix in `mode: "final"`. Export with `vibe_export_deliverable { projectId, format: "mp4", mixId }`. Open the exported file and confirm the actual shape, sound and length. Check the critical action in that file, even when the preview was correct.
