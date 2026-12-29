---
name: vibe-edit-captions
description: Correct the transcript and set captions that remain readable through fast speech and moving shots.
---

# Vibe Edit captions

## Confirm the speech

Use `vibe_check_transcript`. Compare suspect words against the sound and screen, especially names, units, prices and negatives. A `cut_edge_word` may require restoring speech. Fix the cut first. For text errors, use `vibe_fix_transcript` with `index` from `sourceIndex` in `vibe_get_transcript { projectId, format: "words" }`. Follow `nextOffset` as `offset` until null. Read again after changes because indices can shift.

## Build a readable track

1. Read `vibe_plan_get` for the chosen `mixId`. Update an existing track with `vibe_edit_update` or use `vibe_edit_add` for one `captions` edit with `srcStart: 0` and no `srcEnd`. Only one captions track renders. Start with `snapOnsets: true` and `offsetSec: 0`.
2. Choose a stable lane clear of mouths, hands, controls and titles across the widest gesture and tightest crop. Use `position` and `offsetY`. Try one brief line in portrait and up to two lines in landscape. Adjust `maxChars` and `maxWords` before reducing `size`. Keep a number and its unit together and never split a word across cues. Default to calm type: a highlight on the current word is enough. Skip bounces, spins and emoji on every word, since they compete with the face and make text harder to read.
3. Preview with `vibe_render_plan` and `includeProposed: true`. Measure reading load including spaces. A 32-character phrase at 16 characters per second needs two seconds. Inspect the shortest cues and the last new word separately. Time it from its first legible frame. A highlight can occur after the word is already visible. Check that a completed reveal leaves every letter intact.
4. Test a different `maxWords` to regroup a flashing word, or extend `holdSec` into available silence. Avoid revealing an answer or negation early. A hold stops at the next cue or cut. Verify real breaks and timing after adjustments. Keep the chosen track with `vibe_edit_review`.

5. After any later change to the cut, preview the track again from the first changed join to the end. Text that matched the old cut can sit on the wrong words.

## Before you call it done

Use `vibe-edit-final-review` checks 6 and 7. Read `captionTiming` for measured `onsetWords`, fallback `transcriptWords` and `unmeasurableWords`. Check `vibe_extract_frame` with `mixId` at the first, densest and last cues. For editable subtitles use `vibe_export_captions` on the cut or `vibe_export_deliverable` with `format: "srt"` or `"vtt"` for the main plan. Compare timestamps to the intended file, especially after reordering or retiming a separate mix.
