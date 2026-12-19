---
name: vibe-edit-captions
description: Fix transcript errors and add readable captions or subtitle files to a settled cut.
---

# Vibe Edit: Captions

Use this on a locked cut, or on a cut that will not change again. Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## 1. Fix the words first

1. `vibe_call` with `vibe_check_transcript { projectId }` lists hidden characters, empty words, two words in one slot, a comma before a capital at a cut, a missing period where a sentence ends, and words that were hard to hear. Each comes with the word index and a one-line fix.
2. Fix them with `vibe_call` and `vibe_fix_transcript { projectId, replacements }`, using `sourceIndex` from `vibe_get_transcript { projectId, format: "words" }` as the index. Take the number from the word object; do not count words inside a phrase line, because an empty word shifts the count. Read the transcript again after each fix.
3. Spell names, products and numbers the way the speaker means them. Never caption a word that was not said.

A final render with captions fails QA while the transcript check still lists a problem.

## Reading time

Aim for 15 to 17 characters per second or slower. Divide visible characters, including spaces, by the seconds the cue stays up. A 32-character cue needs about 2 s. Give unfamiliar terms more time.

Break at a natural pause. Never split a name, a number from its unit or an article from its noun. End the caption with its sentence. Begin the next sentence in a fresh cue. If a cue rushes by, regroup the words or use spare silence without covering the next line. Preserve the spoken wording.

Check exported SRT cues separately from burned text. If automatic breaks fail, adjust a local SRT and use `vibe_burn_captions { projectId, srtPath }` on the desired input. Check the returned file and any new active version. Timing QA alone cannot judge reading effort.

## 2. Burn captions on a mix (recommended)

1. For a short, create the vertical mix first: `vibe_call` with `vibe_mix_create { projectId, name, aspect: "9:16", platform: "all" }`. `all` is the safe zone for one file posted to every vertical app; `shorts`, `tiktok` and `reels` are single-app zones.
2. Add a captions edit over the whole cut: `vibe_edit_add { projectId, mixId, edits }` with `kind: "captions"`, `srcStart: 0` and no `srcEnd`, so it runs to the last word. The defaults are right for most videos:
   - Vertical: one line of 1 to 4 words, about 18 characters at most, bold, centered in the safe zone.
   - Landscape: up to two lines at the bottom.
   - Every word starts on its spoken sound (`snapOnsets` is on). Leave `offsetSec` at 0.
   - No word is left alone on a line. Word-by-word highlight is off; leave it off unless the user asks for it.
   - Placement on a talking head: look at a frame of the mix first. Keep captions off the face, mouth, throat, mic, hands and any logo. `position: "middle"` with `offsetY: 0.15` centers them at about 65% of the height, the clear band below the chin on most vertical crops; nudge `offsetY` to clear what is there. The engine keeps them inside the safe zone.
   - `size` uses a 1080-wide reference frame for vertical video and a 1080-tall frame for landscape. The vertical default is 54. Try 70 to 76 for phone viewing. Use the same value for HD and 4K because the renderer scales it.
   - `firstCueAtZero: true` shows the first caption from frame 0 instead of waiting for the first word's sound.
3. Keep the edit: `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`.
4. `vibe_render_plan { projectId, mixId, mode: "preview" }` to look, then `mode: "final"`.

The final render checks caption timing against the voice. It passes when the median word start is within 0.05 s of the sound and at most 5% of words are more than 0.10 s off. When it fails, QA fails and says to set `offsetSec` back to 0 or turn `snapOnsets` on.

## 3. Other routes

- **One-shot burn** on a rendered version: `vibe_call` with `vibe_burn_captions { projectId, style, safeZone: true }`. Styles: `clean`, `bold_pop`, `minimal`, `highlight`. Vertical video gets one centered line of 1 to 4 words. It does not run the timing check, and QA cannot measure its boxes, so ask the creator to check placement on that export.
- **Caption files:** `vibe_call` with `vibe_export_captions { projectId, format: "srt", lineStyle: "shorts" }` for vertical, or `vibe_export_deliverable { projectId, format: "vtt" }`. Deliver the file alongside the video so captions stay editable.
- **A caption file you already have:** `vibe_call` with `vibe_captions_import { projectId, path }`, then use its track.

## 4. Placement rules

- Text never touches the platform controls. Close is fine; touching is not. Picture may run under the controls.
- Keep captions centered. When a line does not fit, split it into another timed phrase before you shrink the type. One size and one baseline for every caption.
- Never over the face or the mouth. When the speaker is framed low, move captions with `position: "middle"` or `"top"` rather than off center.
- On a short, captions stay on for the whole video.

## 5. Check on the render

- Look for `safeZonesChecked: true` and an empty `safeZoneViolations` in the final render's QA. Inspect the longest captions and the start, middle and end using `vibe_call` with `vibe_extract_frame { projectId, mixId, atSec }`. Check every punch-in that overlaps a card. Keep both text layers clear of each other and the speaker's head.
- Compare cue times with the timed words. If images are supported, inspect frames across changes. Ask the creator to check reading speed and sync at normal playback on the captioned review MP4.

## Before you call it done

Run `vibe-edit-final-review`, lines 6 and 7 at least, on the final file.
