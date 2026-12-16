---
name: vibe-edit-talking-head
description: Edit a long talking-head video in Vibe Edit. Protect the opening, compare whole takes, make a second pass inside every phrase, send a fast review copy, then master the voice once and build punch-ins, captions and graphics on the locked timing, with the camera as the spine.
---

# Vibe Edit: Talking-Head Video

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## 1. Protect the opening

Before choosing takes, find the hook, the reason it matters and its payoff in `vibe_get_transcript { projectId, scope: "all" }`. Write down their source times. Confirm all three survive every later cut.

## 2. First cut

`vibe_run_first_cut { projectId, cutLevel }`:

- `balanced` for most long videos: pauses under 0.3 s stay, longer ones become a short beat, most breaths go, a breath before a new thought stays.
- When the face is on screen and the user wants a brisk pace, use the same tight joins as a short: `tight` for the whole video, or `vibe_call` with `vibe_tighten_range { projectId, startSec, endSec }` on the on-camera stretches.
- Narration over graphics can breathe a little more than a face on camera.

## 3. Takes

`vibe_get_project { projectId, include: ["takeGroups"] }`. Compare whole takes for meaning, tone and what is on screen. Usually keep the latest clean, complete take, but check first. Switch with `vibe_select_take { projectId, groupId, takeIndex }`. Approve or reject each proposal in `vibe_review_cut { projectId }`. Keep the speaker's clean asides, even off script.

## 4. Second pass inside every phrase

Most of a careful edit is small cuts inside phrases and across joins, not long silences. Read every kept phrase in `vibe_get_transcript { projectId }` and:

- Cut false words and restarts the first pass missed with `vibe_cut_words { projectId, phrase }`.
- Give every quiet stretch over about 2 s a reason (an action, a result, reading time) or cut it with `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }`.
- Fix every `fix` item in `vibe_review_cut` by moving the cut.
- Let the last clip run until the mouth closes after the final word.

Render with `vibe_apply_cut_feedback { projectId }`.

## 5. Fast review, then lock

1. Send a fast review copy: `vibe_export_deliverable { projectId, format: "mp4", preset: "review" }`. Import any notes with `vibe_import_feedback { projectId, path }` and follow `vibe-edit-feedback`.
2. When the cut is approved: `vibe_lock_cut_and_master { projectId, micProfile, colorGrade }`. The voice is processed once here. On footage that is not log, use `colorGrade: "light"`: fix a measured exposure or white balance problem and stop. Log footage is detected and converted first.

## 6. Build on the locked timing

Add finishing work as edits on the main mix with `vibe_edit_add { projectId, edits }`, keep the approved ones with `vibe_edit_review`, and render once with `vibe_render_plan`.

- **Punch-ins:** a `zoom` edit on an existing cut or a strong line, about 1.10 to 1.14 on a wide frame. The zoom pivots on the eyes by default. Hold it until a later cut; never zoom in and out inside a phrase.
- **Graphics:** each one shows an action or relationship that helps the exact spoken point, settles fully, then gives way to the speaker. The camera is the spine of the video. As a starting point, about one visual change every 2.5 s or slower, one move at a time, and a hold of about 0.7 s after the last word a graphic illustrates. Full-frame wipes stay rare, about one a minute at most. An earlier video's density is a reference, not a quota.
- **Captions:** follow `vibe-edit-captions`.
- **Music:** long videos usually need no bed. If the user wants one, add a `music` edit with no `gainDb`; it sits about 27 LU under the voice.
- **Numbers on screen** were said in the video or come from a source.

Preview with `vibe_render_plan { projectId, mode: "preview" }`. The final render (`mode: "final"`) corrects loudness on the encoded mix to -16 LUFS with a true peak at or below -1 dBTP and runs QA.

## 7. Deliver

`vibe_export_deliverable { projectId, format: "mp4" }`, plus `fcpxml`, `otio`, `srt` or `vtt` when the user finishes elsewhere.

## Before you call it done

Run `vibe-edit-final-review` on the final file and report every line.
