---
name: vibe-edit-final-review
description: Check a finished video before delivery and report the evidence and remaining review work.
---

# Vibe Edit: Final Review

Run this on the final file before you hand it over, and again after any change to it. Every recipe skill ends here.

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`; `vibe_list_tools { name }` shows their inputs.

## How to report

Report every line, in order, with one of three results:

- **checked:** a tool or a look at the frames confirmed it, and nothing needed changing.
- **fixed:** something was wrong; say what you changed and that you checked it again.
- **not checked:** no tool covers it and you could not see or hear it, or it does not apply. Say why.

If your AI app accepts audio, use `vibe_hear { projectId, versionId, atSec, includeAudio: true }` for up to 10 s of a rendered version. Map source flags with `vibe_map_time` to the current dialogue cut after pending changes render. For a saved mix, use its returned version ID and mix seconds. A file-only mix has no version ID. Never substitute the underlying cut.

If images are supported, inspect the JPEGs from `vibe_extract_frame`, `vibe_contact_sheet` and `vibe_sound_picture`. Otherwise read the timed transcript, `joinMetrics`, edge levels and QA. Mark every unseen or unheard check open. Ask the creator to check those times on the review MP4 from `vibe_export_deliverable { projectId, format: "mp4", preset: "review", mixId }` after the full final render. Omit `mixId` for the active cut. For a standalone export, give the creator that exact file. Wait for jobs with `vibe_job { action: "wait", jobId }`, repeating while running.

## Review the file you will deliver

For a mix (a 9:16 short, or any version with captions and graphics), look at the mix render, not the cut it came from. `vibe_extract_frame`, `vibe_contact_sheet` and `vibe_sound_picture` take `mixId` and then read the latest render of that mix; leave out `versionId` when you pass it. Render the mix again after any change before you check it.

## When a check is a false alarm

A check can flag something that is correct: a name the transcript check calls a split word, a comma in a list it calls a missing period, a join it calls inside sound that is room tone when you listen. Never change correct content to quiet a check, and never leave a flag unexplained.

1. Confirm it is a false alarm: look at the frame, listen to the moment, or read the source words. Keep the flag open if the necessary evidence is unavailable.
2. For a transcript item from `vibe_check_transcript`, dismiss it: `vibe_call` with `vibe_fix_transcript { projectId, replacements }`, one entry per item with `op: "dismiss"`, the `index` and `kind` copied from the check, and a `reason` that says what you verified (for example "Product name, said as one word"). A dismissed item stops counting against QA. Run `vibe_check_transcript` again to confirm it is gone.
3. For a `vibe_review_cut` join or a `vibe_check_repeats` repeat that is correct after listening, dismiss it: `vibe_call` with `vibe_dismiss_review_item { projectId, kind: "join", atSec, reason }`, where `atSec` is the join item's source time from `vibe_review_cut`, or `kind: "repeat"` with `atSec` set to the repeat's `secondSrcStart`. The `reason` says what you heard. Run the check again to see it under `dismissed`. `undo: true` reverses it.
4. For a check with no dismiss option, report the line as checked with the flag and the time, and say what you saw or heard and why it is correct. Tell the user, so they can listen to the same moment.
5. Dismiss one verified item at a time. Never dismiss a whole check because most of it was wrong.

## The twelve lines

### 1. Joins
- Run `vibe_review_cut { projectId }`. Resolve every open `tail_contact` and `head_contact` item. Check every `connected_cut` item.
- `vibe_call` with `vibe_audit_joins { projectId }` for the level at each edge.
- Read `joinMetrics` in `vibe_get_project { projectId, include: ["cutRanges"] }`. On camera, aim for a median near 0.05 s. Flag joins over 0.10 s. Keep full words even if a join needs more room.
- After a re-cut, read the join numbers again from the new version. Numbers from an earlier version do not describe this cut. If `joinMetrics` is missing, run `vibe_call` with `vibe_audit_joins { projectId }` on the active cut and use its numbers, or report the line as not checked.
- Move a rough edge with `vibe_cut_span` and `snap: "words"`. If there is no quiet frame, try keeping or dropping the next whole word. If the join sounds clean after listening, dismiss that join as described above (`vibe_dismiss_review_item` with `kind: "join"`, its `atSec` and a reason). Run `vibe_review_cut` again to confirm the dismissal. A new cut at that join ends the dismissal, so check it again after any cut there.
- Check the tightest joins with `vibe_hear` or ask the creator to check them on the review MP4.

### 2. Takes
- `vibe_review_cut`: no open `proposal`, `repeat_across_join` or `dangling_line` item the user has not decided. Keep one take with `vibe_select_take`; a group that is not one line said twice is closed with `vibe_call` and `vibe_reject_take { projectId, groupId }`.
- `vibe_call` with `vibe_check_repeats { projectId }`: no repeated phrase and no stray short clip left.
- Read all of the kept text (`vibe_get_transcript { projectId }`, then each `nextOffset` as `offset` until it is null; one reply is one page of 60 phrases). Look for any 3-word phrase said twice within about 10 s, and any piece under 0.5 s with no word in it.
- Ask the creator to check for a half-said word that no transcript shows.

### 3. Breaths and noises
- A short has no inhale between phrases; a long video has most of them gone. A breath that sets up a new thought may stay.
- Clicks, lip smacks and throat clears in the gaps are gone.
- Any sound the user asked to keep is still in the cut (`vibe_get_project { projectId, include: ["cutRanges"] }`).
- Check with audio or ask the creator to check the review MP4. `vibe_call` with `vibe_sound_picture { projectId, atSec }` shows the level around a moment.

### 4. Opening
- The first frame carries the first word of the hook with its full start. No blank frame and no leading "So" or "And" fragment.
- `vibe_call` with `vibe_extract_frame { projectId, atSec: 0 }` (add `mixId` for a mix), and the first words from `vibe_get_transcript { projectId, startSec: 0, endSec: 4 }`.
- On a short, the first caption and any hook card are on screen from frame 0.
- QA reports a blank first frame in `blankFirstFrames`.
- The hook line the user chose is still there.

### 5. Ending
- `vibe_review_cut`: no `final_line_removed` or `ends_mid_sentence` item.
- The last word completes the point and nothing runs into the next sentence. On camera, the mouth closes before the cut. Check with `vibe_call` and `vibe_sound_picture` on the last second.
- The close tells the viewer what to do next, or ends clean. It does not end on an ask to follow or comment unless the user wants that.

### 6. Captions
- Before captions: `vibe_call` with `vibe_check_transcript { projectId }` lists hidden characters, split words, missing periods and possible ghost words. It covers every word the captions show: `silent_word` is a kept word with no voice under it, and `cut_edge_word` is a word a cut edge splits while the voice runs across it. Fix real ones with `vibe_fix_transcript`; dismiss a verified false alarm as described above.
- Timing: the final `vibe_render_plan` checks caption words against the voice. It passes when the median offset is within 0.05 s and at most 5% of words are more than 0.10 s off. A failed check fails QA and names the fix.
- 9:16: one line of 1 to 4 words at a time, no word alone on a line, captions on for the whole short.
- Words match what was said. No caption sits over the face, the mouth, the throat, the mic, hands or a logo (frames from `vibe_extract_frame { projectId, mixId, atSec }`).
- Ask the creator to check a few captions at full speed.

### 7. Safe zones
- On a 9:16 render from `vibe_render_plan { projectId, mixId, mode: "final" }`, QA measures every caption and title box against the all-apps safe zone. `safeZonesChecked: true` and an empty `safeZoneViolations` pass. Read the reported checks and skips. A missing layout leaves safe zones unverified.
- When `safeZonesChecked` is false, or a graphic plate carries text (a one-shot `vibe_burn_captions` render, a hook card, a beat graphic), look at frames of the actual render with `vibe_call` and `vibe_extract_frame { projectId, mixId, atSec }`, and report the line as not checked if you could not see every text layer.
- Text stays centered. Picture may run under the platform controls; text may not.

### 8. Framing
- On a reframed short, no sideways jump at a cut: `vibe_call` with `vibe_contact_sheet { projectId, mixId, mode: "scene" }`. When it says it fell back to even spacing, add frames on each side of the cuts with `vibe_extract_frame`.
- Eye height holds through every push, hold and return: frames before and after each punch-in (`vibe_call` with `vibe_extract_frame` and `mixId`). `vibe_call` with `vibe_detect_faces` gives the eye line. A result with `method: "fallback"` means framing was a fixed center crop; say so in the report.
- On a vertical crop, try 1.12 to 1.2. Hold each punch-in for about 3 s or more, to the next card or sentence.
- Punch-ins sit on existing cuts or strong lines, never inside a word.

### 9. Motion and graphics
- `vibe_call` with `vibe_plan_validate { projectId, mixId }`: no edit anchored to removed words, no overlap, nothing offscreen, no missing file.
- Keep each card about a tenth of the frame height. In a tight shot, use clear space beside or below the head. Check a frame inside every punch-in a card overlaps. No card covers the head, cap, face, eyes or captions.
- Each graphic settles before the next change. Full-frame wipes stay rare (about one a minute at most). Marks stay off the face. Arrows have two equal barbs.
- Every number on screen was said in the video or comes from a source.
- Ask the creator to check every graphic once at full speed.

### 10. Audio
- Read the final mix job's `qa.audioMetrics`, or use `vibe_run_qa { projectId }` for the active version. Check for -16 LUFS integrated (QA allows 1 LU) and true peak at or below -1 dBTP on the encoded file. If the user set another `targetLufs`, QA uses that.
- `channels` is 1 for single-mic speech.
- For phone playback, start music 22 to 24 LU under the voice and effects 18 to 22 LU under. Use `luUnderVoice` in the edit params. The default of 27 LU is quiet. Check speech clarity with the audio procedure above and check rights to the track.
- If any cut changed after the lock, `vibe_lock_cut_and_master` ran again before the final render.
- The voice was mastered by `vibe_lock_cut_and_master` from the cut, never on top of a master.
- Check loud and quiet passages with the audio procedure above. For a saved version, find them with `vibe_call` and `vibe_analyze_loudness { projectId, versionId }`.

### 11. Picture and file
- Check the final render’s QA for a mix or `vibe_run_qa` for the active version. Confirm there are no flash frames or blank frames, and sound and picture stay within one frame (`lipSyncMaxDriftFrames`).
- Frame rate and size match the source unless the user asked for another format. Compare `vibe_get_project` with the version in `vibe_call` and `vibe_list_versions`.
- Ask the creator to play the export through and check the first and last 4 s for missing sound.

### 12. Length
- As short as the idea allows. Every hold over 2 s has a reason: an action, a result or reading time. `vibe_review_cut` lists kept pauses as `long_pause_kept`.
- Nothing was removed that a later line depends on.
- For a target length, `vibe_call` with `vibe_fit_length { projectId, targetSec }` previews which whole sentences to drop.

## Then export

Export when every line is checked or fixed, or the user accepts what remains unchecked.

- **A Short or other mix.** Run `vibe_render_plan { projectId, mixId, mode: "final" }` for the whole mix if needed. Read that job's QA. Export with `vibe_export_deliverable { projectId, format: "mp4", mixId }`. Keep the same `mixId` for `preset: "review"` and `preset: "phone"`. Omitting it can deliver the wide master.
- **The active version.** Use `vibe_export_deliverable { projectId, format: "mp4", source: "active" }`.

Report the job's `result.outputPath` and verified picture and audio properties. If `audioOnly` is true, the phone copy has no picture. Use the review preset for a video. Report any QA flags that remain.
