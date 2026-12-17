---
name: vibe-edit-short
description: Make a vertical 9:16 short in Vibe Edit that stands on its own. One question answered fully, a hook on the first frame, tight on-camera cuts with no breaths, the voice locked and mastered first, then one-line captions over the whole short, punch-ins that hold, a hook card, simple beat graphics and a licensed music bed on a 9:16 mix, with loudness and QA checked on the final file.
---

# Vibe Edit: Make a Short (9:16)

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## What a good short does

- **One question, answered fully.** It makes sense to someone who never saw the longer video.
- **Hook on the first frame.** The first frame carries the first word of the hook. Make any "this" clear even with the sound off. The spoken hook, the on-screen text and the first picture promise the same thing.
- **Shorter usually wins.** Cut every sentence that does not move the answer forward. Remove inside references such as "in this video" or "at the end".
- **End on the point.** Put the most useful line last and end on the word that completes it. Close with something the viewer can do next, or end clean. No ask to follow or comment unless the user wants one.
- **Vary the look in a batch.** No two shorts in a set should look built from one template.

## Steps

### 0. Create the project and check face detection

Start with the user's project or call `vibe_create_project { name, sourceVideoPath, cutLevel: "tight", aspectRatio }`. Use the recording's shape for `aspectRatio`.

Use `vibe_call` with `vibe_detect_faces { projectId, atSec }` on a frame where the speaker faces the camera. If `method: "opencv_haar"` finds no face, try another frame. If `method: "fallback"` appears, read `note`. Face detection is missing or unavailable, so the crop stays centered. With permission, run `vibe-edit setup opencv --confirm` and check the same frame again. If the user declines, explain the fixed crop and keep the eyes in frame.

### 1. Cut tight

1. Start with `vibe_run_first_cut { projectId, cutLevel: "tight" }`. Check pauses of 0.15 s or more and breaths between phrases. Keep whole words even when a join needs more air.
2. Find the moment: `vibe_get_transcript { projectId, scope: "all" }`. To pull a cold-open line from later in the video, `vibe_call` with `vibe_find_hooks { projectId }`.
3. Keep only the short: `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }` for everything outside it, and `vibe_cut_words { projectId, phrase }` for lines inside it that do not move the answer.
4. **Trim the body, keep the close.** Make the part before the call to action get to the point faster; do not shorten the call to action itself. For a target length, `vibe_call` with `vibe_fit_length { projectId, targetSec, keepLast, apply: false }` previews whole sentences to drop. It keeps every step of a closing call to action; when the close is longer than that, raise `keepLast` to cover it. Read each proposed drop before you apply it. A take proposal that would remove part of the close is usually wrong: keep the close and close the proposal with `vibe_call` and `vibe_reject_take { projectId, groupId }`.
5. Run `vibe_review_cut { projectId }`. If there is no quiet frame, try keeping or dropping the next whole word. Listen across the join. Dismiss only a join that sounds clean: `vibe_call` with `vibe_dismiss_review_item { projectId, kind: "join", atSec, reason }`, using the item's `atSec` and a reason that describes what you heard. Check again for open `fix` items. Keep the speaker's clean asides and flag doubtful ones. Render the changes with `vibe_apply_cut_feedback { projectId }`.
6. For a phone review of the Short, make the vertical copy in step 4 after rendering the mix.

### 2. Lock the voice

`vibe_lock_cut_and_master { projectId, micProfile }` when the user approves the cut. The voice is mastered once here and every later render reuses it.

**Lock again after every cut change.** Any cut edit after the lock (a word cut, a span, a take, a note applied with `vibe_apply_cut_feedback`) ends the lock. Run `vibe_lock_cut_and_master` again before the final render, or the mix uses the unmastered cut.

### 3. Build the 9:16 mix

1. `vibe_call` with `vibe_mix_create { projectId, name: "Short", aspect: "9:16", platform: "all" }`. With face detection installed, the crop follows the face, holds still while the speaker stays in place, and sets the caption safe zone for one file posted to every vertical app.
2. **Captions over the whole short:** `vibe_edit_add { projectId, mixId, edits }` with one `captions` edit that starts at or before the first kept word and has no `srcEnd`, so it runs to the last word. Fix the transcript first (`vibe-edit-captions`).
   - **Placement:** look at a frame first. Before the mix has a render, `vibe_call` with `vibe_extract_frame { projectId, atSec }` shows the cut; after a preview render (step 4), add `mixId` to see the 9:16 frame as it ships. Put captions in the clear band below the chin and above the chest, off logos, hands, the throat and the mic. `params: { position: "middle", offsetY: 0.15 }` centers them at about 65% of the height; move `offsetY` a few hundredths up or down to clear what is there. The engine keeps them inside the safe zone.
   - **Size.** Set `size` in pixels of a 1080-wide frame. The default is 54. Try 70 to 76 for phone viewing. Use the same number on a 2160-wide mix. The renderer scales it. Split long phrases before shrinking the type.
   - **First caption on frame 0:** `firstCueAtZero: true` in the params, so the opening words are on screen from the first frame.
   - The vertical defaults give one line of 1 to 4 words, each word starting on its sound. Leave `offsetSec` at 0 and word highlight off. Captions stay on for the whole short.
3. **Punch-ins.** Put a `zoom` edit on an existing cut with `params: { scale: 1.15, face: true }`. On vertical video, start around 1.12 to 1.2. Set `srcEnd` explicitly so the shot holds for about 3 s or more, to the next card or sentence. Return on a cut between phrases. Never use a push to hide a clipped word.
4. **Set up HTML graphics.** HTML plates need Playwright. If it is missing, get permission and run `vibe-edit setup playwright --confirm` before building the hook card.
5. **Hook card.** Show one short line from frame 0 for about 1 to 2 s. Keep the card about a tenth of the frame height. On a tight shot, look for clear space beside or below the head. Keep every card off the head, cap, face, eyes and captions. If no band is clear, change the layout or skip the card.
   - Make a transparent 1080x1920 HTML page. Use `vibe_call` with `vibe_render_html_graphic { projectId, htmlPath, label: "Hook", width: 1080, height: 1920, durationSec }`. Try `previewOnly: true` first for layout. The `overSec` preview uses a project version. Verify placement on the rendered vertical mix in step 4.
   - Add the plate as a `graphic` with `params: { path, mode: "full" }`. Use `timeBase: "output"` in `vibe_edit_add` and set `srcStart: 0` to land on the first kept frame.
6. **Beat graphics.** Add a short label, icon or list at two or three moments that carry the answer. Show one graphic at a time. Let it settle before the next change. Save full-frame titles for a moment when the speaker can leave the screen.
7. **Music bed.** Use music the user owns or has a license for. Check any credit requirements for tracks from the YouTube Audio Library or Pixabay Music. Skip the bed if no cleared track is available. Start the `music` edit after the hook with `params: { path, luUnderVoice: 23, fadeOutSec: 1.5 }`. For phone playback, start 22 to 24 LU under the voice. The default of 27 LU is quiet.
8. **Effects.** Get the built-in WAV paths with `vibe_call { name: "vibe_list_sfx", arguments: {} }`. Place each `sfx` edit on its word or visual with `params: { path, luUnderVoice: 20 }`. Start 18 to 22 LU under the voice. Use few effects and vary the samples. Leave out bells and chimes unless requested.
9. Keep approved edits with `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`. Then use `vibe_call` with `vibe_plan_validate { projectId, mixId }`.

### 4. Render and check

1. Run `vibe_render_plan { projectId, mixId, mode: "preview" }`. Inspect the mix with `vibe_call` using `vibe_contact_sheet { projectId, mixId, mode: "scene" }` and `vibe_extract_frame { projectId, mixId, atSec }`. Check the hook on frame 0, eye height, sideways jumps and caption clearance. Check a frame inside every punch-in that overlaps a card while both are visible. Move any card that touches the head, cap, face or eyes. If the crop jumps, try `reframe: "center"`.
2. If any cut changed since the lock, run `vibe_lock_cut_and_master` again now.
3. `vibe_render_plan { projectId, mixId, mode: "final" }`. The final render measures the encoded mix and corrects it to -16 LUFS with a true peak at or below -1 dBTP, checks caption timing against the voice, checks every caption and title box against the safe zone, and runs QA. The job result has the MP4 path in the project's exports folder and the QA report. Text drawn into a plate is not measured by the safe-zone check, so look at those frames yourself.

## Before you call it done

Run `vibe-edit-final-review` on the final 9:16 file. Check breaths, hook, captions and safe zones closely.

Export the Short with `vibe_export_deliverable { projectId, format: "mp4", mixId }` using the same vertical mix ID. Keep `mixId` for `preset: "review"` or `preset: "phone"`. Omitting it can export the wide master. Check the returned file is vertical and plays with sound.
