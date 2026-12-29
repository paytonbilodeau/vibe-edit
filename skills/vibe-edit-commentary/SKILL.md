---
name: vibe-edit-commentary
description: Edit a reaction, review or response video so viewers understand the original clip and the speaker's answer to it.
---

# Vibe Edit: Commentary and Reaction

The viewer must know what was shown, what the speaker thinks and which one they are hearing. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. List the exchanges

For each clip in the recording, write: what it says, the speaker's point about it, and the least the viewer needs to see to judge that point. A clip with no point goes. A point with no clip can stay on the face.

Start with `vibe_run_first_cut { projectId, cutLevel: "balanced" }`. It can remove silent watching, so look for lost reactions in `vibe_get_project { projectId, include: ["cutRanges"] }`. Restore a real laugh or look with `vibe_toggle_cut_range { projectId, rangeId, kept: true }`. Cut the watching where nothing happens on the face.

## 2. Use enough of the original, and no more

- **Enough to be fair:** the full sentence, plus the line before or after if it changes the meaning. Never cut away the part that answers the criticism.
- **No more than the point needs.** Stop when the viewer has what they need. Then the speaker talks.
- **Break it up.** Clip, answer, clip, answer. A long untouched run replaces the original and adds nothing.
- Show who made it and where it comes from, on screen, while it plays.

**Rights are the creator's call.** Using someone's video may need permission. Rules on criticism and fair use differ by country, and a platform can still claim or block it. Say this once, list each clip with its length, and let the creator decide. Do not promise that a clip is safe. Never flip, crop or change speed to avoid detection. Download a clip only when the creator asks and says they may use it.

## 3. Decide whose sound wins

One voice at a time.

| Moment | Sound | Picture |
| --- | --- | --- |
| The original makes its point | Clip at full level, speaker silent | Clip full screen, small speaker inset if their face adds something |
| The speaker answers | Speaker only, clip paused or muted | Speaker full screen, or a still of the clip if they point at it |
| A quick aside over the clip | Speaker, clip about 15 dB lower | Clip full screen with inset |
| Both must be heard | Do not mix them. Play one, then the other | |

**Keep the clip full screen** when it has subtitles, small text, a fast action or a detail at the edge that the inset would cover. **Drop the clip** when the speaker says something personal or argues a point.

## 4. Place the clip

Approve the dialogue first with `vibe_lock_cut_and_master`. Then add an `overlay` with `vibe_edit_add` over the matching source range:

`{ kind: "overlay", srcStart, srcEnd, params: { path, mode: "full", inSec, audio: "replace", speakerInset: { position: "corner_br", scale: 0.25 } } }`

- To compare the clip with the speaker's own demonstration, use `mode: "split_lr"` without the inset.
- `replace` silences the speaker's track, `mute` silences the clip, `mix` plays both. Lower the clip with `gainDb`.
- If the clip was already audible in the room recording, `mix` gives an echo. Use `replace`, or keep the room sound and mute the clip.
- The clip plays straight on through any cut in the speaker's track. End the overlay at a cut and start a new one with the right `inSec`, or the reaction stops matching.
- Leave a short beat after the clip ends before the speaker answers.

Preview with `vibe_render_plan { projectId, mode: "preview", includeProposed: true }`. Compare frames with `vibe_contact_sheet` and the `mixId`. Keep good edits with `vibe_edit_review`.

## Example

A cook reacts to a video that says never to wash rice. The first draft played 70 seconds of it with both people talking. The new one plays the full claim, 9 seconds, including "for this dish". Then the cook, full screen: "For this dish, they are right." Then 5 seconds of the pot, and the cook's own pot beside it. Keeping "for this dish" made a fair video and a better disagreement.

## Before you call it done

- Run `vibe-edit-final-review` checks 1 (joins), 7 (clearance), 8 (framing), 10 (sound) and 11 (picture and file) on the exported file. Hand over the clip list with it.
- Would the person in the clip agree that their point was shown correctly?
- The inset covers no subtitles, hands or faces. Cards stay visible through the last frame before a cut.
- After any cut change, check every clip against its reaction again.
