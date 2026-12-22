---
name: vibe-edit-tutorial
description: Edit a walkthrough so the viewer can repeat each action and recognize its actual result.
---

# Vibe Edit tutorial

## Follow the demonstration

1. For each step note the starting state, instruction, visible action and resulting state. Preserve a failed attempt if the lesson explains the failure. A progress bar alone cannot support a success title.
2. For a new assembly use `vibe_run_first_cut` and wait with `vibe_job`. Compare `vibe_detect_screen_activity { projectId, versionId: "source" }` with `vibe_get_transcript { projectId, scope: "all", startSec, endSec }` at each wait. Follow `nextOffset` as `offset` until null. Check the source frames too. Restore silent typing, playback, reading or a brief confirmation removed by the first cut using `vibe_cut_span` with `kept: true`.
3. Cut only the idle middle of a wait. Leave the click and result in sequence. For progress worth showing without narration, preserve the source range and place a `speed` edit over its `srcStart` and `srcEnd` with `params: { speed: 3, audio: "mute" }`. Keep real-time explanations, timed comparisons and meaningful sound intact.
4. Apply pending cuts with `vibe_apply_cut_feedback`. Check the actual sequence before choosing the finish. For an audio comparison, protect the contrast using `vibe-edit-audio-cleanup`. A global leveling pass can erase the lesson.

## Make the action readable

Use `vibe-edit-frame-screen` to frame the control through its response. If needed, add a `zoom` or synchronized `overlay` via `vibe_edit_add` on the intended mix. Check that an inset never hides the menu, error or output. Inspect the result in mix seconds. Recheck synchronization after cuts or speed changes.

Scan scene changes with `vibe_contact_sheet` and inspect transient menus, notifications and the frames on both sides of edits. Trim or fully cover private details through their last visible frame. If exposure remains uncertain, keep the draft private and flag the affected times without reproducing the information.

## Before you call it done

Use `vibe-edit-final-review` on the rendered mix. Verify the sequence with `vibe_extract_frame` at the instruction, click and settled result. Describe any shortened wait honestly.
