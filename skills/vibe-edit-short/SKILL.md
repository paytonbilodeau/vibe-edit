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

### 0. Check face detection first

`vibe_call` with `vibe_detect_faces { projectId, atSec }` at a moment where the speaker faces the camera. `method: "opencv_haar"` with `facesDetected: 0` means face detection is installed but found no face in that frame: try another `atSec`. `method: "fallback"` means face detection is not installed, so the 9:16 crop and every `face: true` punch-in use a fixed center crop. Ask the user, then install it: `vibe_call` with `vibe_setup_install { toolId: "opencv", confirm: true }`, or `vibe-edit setup opencv --confirm` in a terminal. If the user says no, tell them the framing is center only and keep punch-ins small enough that the eyes stay in frame.

### 1. Cut tight

1. `vibe_create_project { name, sourceVideoPath, cutLevel: "tight", aspectRatio }`, or use the user's project. `aspectRatio` is the recording's own shape.
2. `vibe_run_first_cut { projectId, cutLevel: "tight" }`: every pause of 0.15 s or more and every breath between phrases goes, without clipping words.
3. Find the moment: `vibe_get_transcript { projectId, scope: "all" }`. To pull a cold-open line from later in the video, `vibe_call` with `vibe_find_hooks { projectId }`.
4. Keep only the short: `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }` for everything outside it, and `vibe_cut_words { projectId, phrase }` for lines inside it that do not move the answer.
5. **Trim the body, keep the close.** Make the part before the call to action get to the point faster; do not shorten the call to action itself. For a target length, `vibe_call` with `vibe_fit_length { projectId, targetSec, keepLast, apply: false }` previews whole sentences to drop. It keeps every step of a closing call to action; when the close is longer than that, raise `keepLast` to cover it. Read each proposed drop before you apply it. A take proposal that would remove part of the close is usually wrong: keep the close and close the proposal with `vibe_call` and `vibe_reject_take { projectId, groupId }`.
6. Review and fix with `vibe_review_cut { projectId }` until no `fix` item is left. Keep the speaker's clean asides; flag doubtful ones. Render with `vibe_apply_cut_feedback { projectId }`.
7. Send a phone copy when the user reviews away from the desk: `vibe_export_deliverable { projectId, format: "mp4", preset: "phone" }`.

### 2. Lock the voice

`vibe_lock_cut_and_master { projectId, micProfile }` when the user approves the cut. The voice is mastered once here and every later render reuses it.

**Lock again after every cut change.** Any cut edit after the lock (a word cut, a span, a take, a note applied with `vibe_apply_cut_feedback`) ends the lock. Run `vibe_lock_cut_and_master` again before the final render, or the mix uses the unmastered cut.

### 3. Build the 9:16 mix

1. `vibe_call` with `vibe_mix_create { projectId, name: "Short", aspect: "9:16", platform: "all" }`. With face detection installed, the crop follows the face, holds still while the speaker stays in place, and sets the caption safe zone for one file posted to every vertical app.
2. **Captions over the whole short:** `vibe_edit_add { projectId, mixId, edits }` with one `captions` edit that starts at or before the first kept word and has no `srcEnd`, so it runs to the last word. Fix the transcript first (`vibe-edit-captions`).
   - **Placement:** look at a frame first. Before the mix has a render, `vibe_call` with `vibe_extract_frame { projectId, atSec }` shows the cut; after a preview render (step 4), add `mixId` to see the 9:16 frame as it ships. Put captions in the clear band below the chin and above the chest, off logos, hands, the throat and the mic. `params: { position: "middle", offsetY: 0.15 }` centers them at about 65% of the height; move `offsetY` a few hundredths up or down to clear what is there. The engine keeps them inside the safe zone.
   - **Size:** bigger than the default on 9:16. `size` is in pixels of a 1080-wide frame and defaults to 54; about 70 to 76 reads well on a phone. Long phrases split into shorter groups before the type shrinks.
   - **First caption on frame 0:** `firstCueAtZero: true` in the params, so the opening words are on screen from the first frame.
   - The vertical defaults give one line of 1 to 4 words, each word starting on its sound. Leave `offsetSec` at 0 and word highlight off. Captions stay on for the whole short.
3. **Punch-ins that hold:** a `zoom` edit with `srcStart` on an existing cut and `srcEnd` on a later cut, `params: { scale: 1.15, face: true }`, so the zoom pivots on the eyes and holds until the next change. On a vertical crop, about 1.12 to 1.2 is visible in motion; smaller pushes read as no change. Without `srcEnd` a zoom lasts 2 s, so set it. Return on a later cut, not inside a phrase. Never zoom in and out on a timer or to hide a clipped word.
4. **Hook card on the first second:** a short line of text that states the hook, on screen from frame 0 for about 1 to 2 s, in the top band above the head and clear of the captions. Build it as a transparent plate: write a 1080x1920 HTML page with the text in the top band, render it with `vibe_call` and `vibe_render_html_graphic { projectId, htmlPath, width: 1080, height: 1920, durationSec }`, then add a `graphic` edit with `params: { path, mode: "full" }` that starts on the first frame of the short: pass `timeBase: "output"` to `vibe_edit_add` and `srcStart: 0`, since source second 0 is often cut away. Check the layout first with `previewOnly: true` and `overSec: 0`.
5. **Simple beat graphics:** at the two or three moments that carry the answer (a number, a name, a step), add the same kind of plate: one short label, a simple icon or a list that builds. One graphic at a time, each settled before the next change, never over the face. A full-frame `title` with `style: "card"` covers the speaker, so keep it for a pause with nothing to see.
6. **Music bed:** use music the user owns or has a license for. Free sources include the YouTube Audio Library and Pixabay Music; read each track's license, since some ask for a credit. Vibe Edit does not supply or vouch for any music. Add a `music` edit that starts on the cut that ends the hook, with `params: { path, luUnderVoice: 28, fadeOutSec: 1.5 }` and no `gainDb`. About 27 to 30 LU under the voice needs no ducking. Skip the bed when the user has no track they can use.
7. **Effects (optional):** an `sfx` edit lands on the frame of its word or visual. No `gainDb` puts it about 27 LU under the voice. Use few, never the same sample for different events in a row, and no bells or chimes by default.
8. Keep what the user approves: `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`. Then `vibe_call` with `vibe_plan_validate { projectId, mixId }`.

### 4. Render and check

1. `vibe_render_plan { projectId, mixId, mode: "preview" }`. Look at the mix itself, not the source: `vibe_call` with `vibe_contact_sheet { projectId, mixId, mode: "scene" }` and `vibe_extract_frame { projectId, mixId, atSec }`. Check for no sideways jump at a cut, eyes at the same height through every punch-in, captions clear of the face, mic and logos, and the hook card readable on frame 0. If the crop jumps, create the mix again with `reframe: "center"`.
2. If any cut changed since the lock, run `vibe_lock_cut_and_master` again now.
3. `vibe_render_plan { projectId, mixId, mode: "final" }`. The final render measures the encoded mix and corrects it to -16 LUFS with a true peak at or below -1 dBTP, checks caption timing against the voice, checks every caption and title box against the safe zone, and runs QA. The job result has the MP4 path in the project's exports folder and the QA report. Text drawn into a plate is not measured by the safe-zone check, so look at those frames yourself.

## Before you call it done

Run `vibe-edit-final-review` on the final 9:16 file. For a short, lines 3 (no breaths), 4 (hook), 6 (captions) and 7 (safe zones) need the most care.
