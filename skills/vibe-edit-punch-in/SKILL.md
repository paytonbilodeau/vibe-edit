---
name: vibe-edit-punch-in
description: Reframe a talking head for emphasis while keeping the eyes steady across cuts.
---

# Vibe Edit: Punch-Ins

Use this to make jump cuts feel chosen and to lift a key line. Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## Rules

- **Big enough to see, then held.** On a 9:16 crop, about 1.12 to 1.2; smaller pushes read as no change in motion. About 1.10 to 1.14 on a wide frame. Sharpness drops past about 1.15 on 1080p footage, so on a 1080p source prefer the low end and check a frame. Hold each punch-in to a later cut instead of snapping back out.
- **On a cut or a strong line.** Change scale on an existing jump cut, or ease in on a strong point. Never on a timer, never inside a word, and never to hide a clipped word.
- **Return later.** Go back out on a later cut, or reverse the same eased move. Hold each framing for about 3 s or more.
- **Eyes stay put.** Choose one base frame per camera setup with the eyes near the upper third. Every scale pivots on the measured eye line, so the eyes do not move during a push, a hold or the return. No re-centering during a move.
- **Do not overuse them.** The cut and the speaker carry the video; a punch-in is punctuation.

## On a mix (recommended)

1. Find the cuts: `vibe_get_project { projectId, include: ["cutRanges"] }`. Each kept range starts at a cut (`srcStart`).
2. Add a `zoom` edit per punch-in with `vibe_edit_add { projectId, mixId, edits }`: `srcStart` on a cut, `srcEnd` on a later cut, `params: { scale: 1.12 }`. The zoom pivots on the detected eyes by default (`face` is on unless you set an `anchor`). For an eased push on a strong line, add `rampSec`.
3. Keep the approved ones with `vibe_edit_review`, preview with `vibe_render_plan { projectId, mixId, mode: "preview" }`, and render `mode: "final"`.

## One-shot render

`vibe_call` with `vibe_reframe_punch_in { projectId, startSec, endSec }` renders a punch-in on the active version. Leave `zoom` out for 1.05 on a close frame and 1.12 on a wide one. A timed punch-in starts and ends on a cut or a phrase edge. `vibe_call` with `vibe_detect_faces { projectId, atSec }` returns the eye-line anchor if you need to check it.

## Check

Use `vibe_call` with `vibe_extract_frame { projectId, mixId, atSec }` just before, inside and after each punch-in. Check that the eyes stay level, the whole head fits and there is no sideways jump or flash. Check every overlapping card during the hold. Keep it clear of the head, cap, face and eyes. If the one-shot job returned a `versionId`, inspect that version. For an export file use `vibe-edit frame <file> --at <sec> --out check.jpg` on that file. If images are unavailable, ask the creator to check the preview or exported MP4 at those times.

## Before you call it done

Run `vibe-edit-final-review`, line 8 (framing) at least, on the final file.
