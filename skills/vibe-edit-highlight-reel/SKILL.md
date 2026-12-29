---
name: vibe-edit-highlight-reel
description: Build an event recap, montage or best-moments reel from the strongest shots. Use when energy and pictures lead and few people speak.
---

# Vibe Edit: Highlight Reel and Recap

A reel is as strong as its weakest shot. Choose hard, order by energy, then fit the music. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Choose the shots

Write one line: "After this, the viewer feels ___." Then look at every clip with `vibe_contact_sheet { projectId, versionId: "source", mode: "activity", count: 24 }` and list the good ones with the time of the peak. For loose files, `vibe-edit contact-sheet <file> --mode activity --out sheet.jpg` works in a terminal without a project.

A shot earns a place if it has one of these: a face with a clear feeling, an action that reaches its peak, a view that shows the scale, or a detail only this event had. Leave out backs of heads, people waiting for the camera, empty rooms and shaky searching. When two shots do the same job, keep one.

Stop when the strong shots run out. A great 40 seconds beats two fair minutes.

## 2. Order by energy

1. Open on your second best moment, already moving.
2. Go small: hands, faces, arrivals.
3. Build: wider, faster, more people.
4. **One breath:** 1 to 3 s of real sound with the music out. A held look, a crowd inhaling.
5. The best moment.
6. A quiet last picture.

Keep real time order when the result is the story, as in a race or a ceremony. Never cut a crowd's cheer onto something it did not cheer for.

## 3. Hold long enough

- A wide view needs about 2 s. A face stays until the expression lands. An action starts just before it moves and ends after contact.
- Nothing shorter than about 0.7 s, except a run of three or four matching shots.
- Vary the lengths. Same length every time feels like a slideshow.

## 4. Use the beat, then ignore it

`vibe_read` with `vibe_detect_beats { projectId, audioPath }` returns beats counted from the start of the song file. Compare a few with the sound first. Put section changes and the best moment on strong beats. Between them, cut on movement.

Do not cut on the beat when it clips an action, a laugh or a word, or when you did it on the last four beats already.

Spoken lines: one or two, complete, under five seconds. End one `music` edit before the line and start another after it.

## 5. Build it

**One long recording.** Run `vibe_run_first_cut` only to get a cut list. Then set your own ranges with `vibe_cut_span { projectId, srcStart, srcEnd, kept }` and render with `vibe_apply_cut_feedback`. Reorder with `{ kind: "move", srcStart, srcEnd, params: { mode: "move", to: "before", toSrc } }`.

**Many clips.** Skip the first cut.

1. With FFmpeg, make a plain black clip with a silent audio track, exactly as long as the reel, at the footage's size and frame rate. Create the project from it.
2. Add shots back to back with `vibe_edit_add`: `{ kind: "overlay", srcStart: 0, srcEnd: 2.4, params: { path, mode: "full", inSec: 11.2, audio: "mute" } }`. Use `audio: "replace"` where the real sound matters. A clip shorter than its slot freezes on its last frame.
3. Add the song: `{ kind: "music", srcStart: 0, srcEnd, params: { path, gainDb: -9, duck: "none", inSec, fadeInSec: 0 } }`. Set `inSec` so the song's real ending lands on your last picture.
4. Preview, keep the edits with `vibe_edit_review`, then use `vibe_render_plan` with `mode: "final"`. It sets the loudness. There is no voice to master.

A `grade` edit colors the main picture only. Correct an overlay clip in its own project with `vibe_match_color` and `vibe_apply_grade`, then use that output.

Prefer plain cuts. One whip or zoom may mark the biggest change. No song: `vibe-edit-music-duck`.

## Example

A town rowing race, 70 clips, 45 seconds. First try: time order, a cut on every beat, four boats leaving the dock. New order: an oar hitting water, taped fingers, a cold breath, boats lining up, two seconds with only the starter's voice, the sprint, the photo finish, wet shoes on a step. Eighteen shots of the seventy stayed. The dock is gone, and the race now feels as long as it was.

## Before you call it done

- Run `vibe-edit-final-review` checks 4 (opening), 5 (ending), 9 (motion), 10 (sound) and 12 (pace) on the exported file. Say "done" only when that file exists and plays.
- Watch it muted. The feeling should still rise, pause and land.
- Look at the first and last frame of each shot. No blank frames, no half blinks.
