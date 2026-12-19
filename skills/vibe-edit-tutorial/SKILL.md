---
name: vibe-edit-tutorial
description: Edit a screen tutorial so viewers can see each step and its result as it is explained.
---

# Vibe Edit: Tutorial and Walkthrough

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## What a good tutorial does

- Shows the action and its result on the spoken beat, both in frame and big enough to read.
- Cuts the waiting, searching, pasting and menu housekeeping, so the finished prompt or result appears when the speaker talks about it. Keeps the explanation and enough time to read what matters.
- Gives every hold a named reason: an action, a result or something to read. A visible screen on its own is not a reason to pause.
- Cuts straight to the next line at a layout change, unless the sentence is about the screen.
- Describes the demo honestly. If the take shows a failure and then explains it, the description says so.

## Steps

1. **First cut:** `vibe_run_first_cut { projectId, cutLevel: "balanced" }`. Long stretches of steady sound with almost no words (a demo playing audio, music, playback) are kept rather than cut as pauses.
2. **Find the waits:** `vibe_call` with `vibe_detect_screen_activity { projectId, versionId: "source" }` returns idle spans of 2.5 s or more and the box where the screen is active, in source seconds. Without `versionId` it reads the active version, in its own seconds.
3. **Check the words over each wait:** `vibe_get_transcript { projectId, scope: "all", startSec, endSec }`. Never speed through an explanation.
4. **Cut or speed up waits:**
   - Cut a wait that adds nothing: `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }`.
   - Speed through a wait that shows progress: a `speed` edit with `vibe_edit_add` (`srcStart`, `srcEnd`, `params: { speed: 6, audio: "mute" }`), so it follows later cut changes. For a one-off file, `vibe_call` with `vibe_speed_ramp { projectId, startSec, endSec, speed: 6 }` works on the active version's seconds; its sound is muted unless `keepAudio: true`.
5. **Frame the action** with `vibe-edit-frame-screen` using a `zoom` edit with `vibe_edit_add` that anchors on the active box (`params: { scale, anchor: { x, y } }`, 0 to 1). Change framing on a cut or as the speaker names the thing, not on a timer.
6. **Presenter:** with a separate camera file, `vibe_call` with `vibe_compose_pip { projectId, overlayPath, layout: "corner_br" }` puts the speaker in a corner that the action does not use. For a 9:16 version, `layout: "split_tb"` stacks the screen above the speaker. Each half is cropped to fill, so check that the action and its text stay in frame and that no caption covers them.
7. **Readability:** `vibe_call` with `vibe_extract_frame { projectId, mixId, atSec }` on the rendered mix at every key step if images are supported. For a standalone inset file, check that export directly. Labels, code and results must be readable at the size the viewer sees them.
8. **Private details:** sample scene changes (`vibe_call` with `vibe_contact_sheet { projectId, mixId, mode: "scene" }`) for notifications, email addresses, keys, tokens and personal data. A sheet can miss a single frame. Cut or cover sensitive details and have the creator check the full review copy before sharing.
9. **Render pending cuts** with `vibe_apply_cut_feedback`, then lock the approved timing and master with `vibe_lock_cut_and_master { projectId, micProfile }`. The master processes the whole sound track as voice. If the demo plays sound on purpose (for example a before and after of an audio change), compare those spans before and after using `vibe_hear` on each version if audio is supported. Otherwise compare levels and ask the creator to check the mastered review MP4.

## Before you call it done

Run `vibe-edit-final-review` on the final file. For a tutorial, lines 9 (graphics and numbers), 11 (picture) and 12 (every hold has a reason) need the most care.
