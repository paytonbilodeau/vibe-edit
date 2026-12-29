---
name: vibe-edit-music-duck
description: Mix licensed music and sound effects under speech without hiding a word.
---

# Vibe Edit: Music Under Speech

Use this after the cut is locked and the voice is mastered (`vibe_lock_cut_and_master`). Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## Where the music comes from

Vibe Edit supplies a few sound effects and **no songs**. Ask once: "Do you have a music file you may use on the platform where you will post this?" Check that the license covers that platform, paid or sponsored posts if this is one, and any credit line. Buying a song or hearing it in an app's library does not give the right to put the file in an export. Keep the license note with `vibe_call` and `vibe_asset_add { projectId, path, license, attribution }`.

Say what would fit, so they can search: "About 90 beats per minute, no singing, light drums, few high notes, at least 45 seconds, with a clear ending." Singing fights speech. A busy melody fights it too.

**No file? Finish the video without music and say so.** Speech and natural sound are a complete mix. Never download a song from a video page, invent a license or leave the edit waiting.

## Levels

- On a phone, start the bed 22 to 24 LU under the mastered voice. The default of 27 LU is quiet. Increase the number to lower a busy track.
- Ask the creator to check the mix review MP4 on a phone speaker. If the music masks a word, lower it or let it dip under speech.
- Start effects 18 to 22 LU under the voice and check speech at each hit.
- Single-mic speech stays mono, and music and effects fold into the mono mix.
- The final mix is measured on the encoded file and corrected to -16 LUFS with a true peak at or below -1 dBTP.

## Steps (on a mix)

1. **Music edit.** Use `vibe_edit_add { projectId, mixId, edits }` with `kind: "music"`, `srcStart` where the bed enters (after the hook on a short), `srcEnd` where it stops and `params: { path, luUnderVoice: 23, fadeInSec: 1, fadeOutSec: 1.5 }`. Leave out `gainDb`.
2. **A louder bed with ducking:** set `params: { path, luUnderVoice: 20, duck: "words", duckDb: -8 }`. `duck: "words"` dips the bed under every spoken phrase and lets it rise in the gaps.
3. **Long videos:** usually no bed. Ask before adding one.
4. **Effects.** Use `vibe_call { name: "vibe_list_sfx", arguments: {} }` for built-in WAVs. Add `kind: "sfx"` at the frame of the word or visual, with `params: { path, luUnderVoice: 20 }`. Use few effects. Vary the sample and leave out bells and chimes unless requested.
5. **Keep and render:** `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`, then `vibe_render_plan { projectId, mixId, mode: "preview" }` to preview, and `mode: "final"` for delivery. The final job reports the loudness it measured and corrected, and the QA result.
6. Check the entrance, loudest line and fade. If the mix job returned a saved version and your AI app accepts audio, use `vibe_hear { projectId, versionId, atSec, includeAudio: true }`. Otherwise read final QA and ask the creator to check the mix review MP4 at those times.

## One-shot file with precise duck timing

Start with `vibe_duck_music { projectId, musicPath, depthDb: -18, fadeDownSec: 0.3, fadeUpSec: 0.8, minGapSec: 2 }`. This drops the music about 18 dB from its own level. Set the bed's starting level separately. Aim to finish the 0.3 s descent as the first word starts, then rise over 0.8 s only in pauses of at least 2 s. Ask the creator to check the first word after each swell for masking or pumping on the returned MP4. These timing controls belong to the separate file route.

The job writes a separate export. It does not correct final loudness. Check that file with `vibe-edit qa <file>`. Use the mix route for a measured final render.

## Before you call it done

Run `vibe-edit-final-review`, line 10 (audio) at least, on the final file.
