---
name: vibe-edit-short
description: Make a vertical 9:16 short in Vibe Edit that stands on its own. One question answered fully, a hook on the first frame, tight on-camera cuts with no breaths, the voice locked and mastered first, then one-line captions, eye-height punch-ins on existing cuts and a quiet music bed on a 9:16 mix, with loudness and QA checked on the final file.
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

### 1. Cut tight

1. `vibe_create_project { name, sourceVideoPath, cutLevel: "tight", aspectRatio }`, or use the user's project. `aspectRatio` is the recording's own shape.
2. `vibe_run_first_cut { projectId, cutLevel: "tight" }`: every pause of 0.15 s or more and every breath between phrases goes, without clipping words.
3. Find the moment: `vibe_get_transcript { projectId, scope: "all" }`. To pull a cold-open line from later in the video, `vibe_call` with `vibe_find_hooks { projectId }`. For a target length, `vibe_call` with `vibe_fit_length { projectId, targetSec, apply: false }` previews whole sentences to drop.
4. Keep only the short: `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }` for everything outside it, and `vibe_cut_words { projectId, phrase }` for lines inside it that do not move the answer.
5. Review and fix with `vibe_review_cut { projectId }` until no `fix` item is left. Keep the speaker's clean asides; flag doubtful ones. Render with `vibe_apply_cut_feedback { projectId }`.
6. Send a phone copy when the user reviews away from the desk: `vibe_export_deliverable { projectId, format: "mp4", preset: "phone" }`.

### 2. Lock the voice first

`vibe_lock_cut_and_master { projectId, micProfile }` when the user approves the cut. The voice is mastered once here and every later render reuses it.

### 3. Build the 9:16 mix

1. `vibe_call` with `vibe_mix_create { projectId, name: "Short", aspect: "9:16", platform: "all" }`. The crop follows the face, holds still while the speaker stays in place, and sets the caption safe zone for one file posted to every vertical app.
2. **Captions:** `vibe_edit_add { projectId, mixId, edits }` with one `captions` edit over the whole short. The vertical defaults give one line of 1 to 4 words, centered in the safe zone, each word starting on its sound. Leave `offsetSec` at 0 and word highlight off. Captions stay on for the whole short. Fix the transcript first (`vibe-edit-captions`).
3. **Punch-ins, only on existing jump cuts:** a `zoom` edit with `srcStart` on a cut, `params: { scale: 1.05, face: true }` so the zoom pivots on the eyes. Use 1.04 to 1.06 when the frame is already tight (a vertical crop of a wide shot), about 1.10 to 1.14 on a wide frame. Return on a later cut. Never zoom in and out inside a phrase, never on a timer, never to hide a clipped word.
4. **Music bed (optional):** a `music` edit that starts on the cut that ends the hook, with `params: { path, fadeOutSec: 1.5 }` and no `gainDb`. The engine sets it about 27 LU under the voice, and at that level it needs no ducking.
5. **Effects (optional):** an `sfx` edit lands on the frame of its word or visual. No `gainDb` puts it about 27 LU under the voice. Use few, never the same sample for different events in a row, and no bells or chimes by default.
6. Keep what the user approves: `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`. Then `vibe_call` with `vibe_plan_validate { projectId, mixId }`.

### 4. Render and check

1. `vibe_render_plan { projectId, mixId, mode: "preview" }`. Look at the cuts with `vibe_call` and `vibe_contact_sheet { projectId, mode: "scene" }`: no sideways jump at a cut, eyes at the same height through every punch-in. If the crop jumps, create the mix again with `reframe: "center"`.
2. `vibe_render_plan { projectId, mixId, mode: "final" }`. The final render measures the encoded mix and corrects it to -16 LUFS with a true peak at or below -1 dBTP, checks caption timing against the voice, checks every caption and title box against the safe zone, and runs QA. The job result has the MP4 path in the project's exports folder and the QA report.

## Before you call it done

Run `vibe-edit-final-review` on the final 9:16 file. For a short, lines 3 (no breaths), 4 (hook), 6 (captions) and 7 (safe zones) need the most care.
