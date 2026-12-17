---
name: vibe-edit-music-duck
description: Mix music and sound effects under a locked, mastered voice in Vibe Edit. Set levels for phone playback, keep single-mic speech mono and check loudness on the final mix.
---

# Vibe Edit: Music Under Speech

Use this after the cut is locked and the voice is mastered (`vibe_lock_cut_and_master`). Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## Levels

- On a phone, start the bed 22 to 24 LU under the mastered voice. The default of 27 LU is quiet. Increase the number to lower a busy track.
- Listen on a phone speaker. If the music masks a word, lower it or let it dip under speech.
- Start effects 18 to 22 LU under the voice and listen for a clear word at each hit.
- Single-mic speech stays mono, and music and effects fold into the mono mix.
- The final mix is measured on the encoded file and corrected to -16 LUFS with a true peak at or below -1 dBTP.

## Steps (on a mix)

1. **Music edit.** Use `vibe_edit_add { projectId, mixId, edits }` with `kind: "music"`, `srcStart` where the bed enters (after the hook on a short), `srcEnd` where it stops and `params: { path, luUnderVoice: 23, fadeInSec: 1, fadeOutSec: 1.5 }`. Leave out `gainDb`.
2. **A louder bed with ducking:** set `params: { path, luUnderVoice: 20, duck: "words", duckDb: -8 }`. `duck: "words"` dips the bed under every spoken phrase and lets it rise in the gaps.
3. **Long videos:** usually no bed. Ask before adding one.
4. **Effects.** Use `vibe_call { name: "vibe_list_sfx", arguments: {} }` for built-in WAVs. Add `kind: "sfx"` at the frame of the word or visual, with `params: { path, luUnderVoice: 20 }`. Use few effects. Vary the sample and leave out bells and chimes unless requested.
5. **Keep and render:** `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`, then `vibe_render_plan { projectId, mixId, mode: "preview" }` to listen, and `mode: "final"` for delivery. The final job reports the loudness it measured and corrected, and the QA result.
6. **Listen** to the first entrance, one loud line and the fade out on the rendered mix. Check that the voice stays clear over every bar.

## One-shot file (no mix)

`vibe_call` with `vibe_duck_music { projectId, musicPath }` mixes a bed under a rendered version by file gain (`musicGainDb`, default -14) and dips it under speech (`depthDb`, default -18). It writes a file to the project's exports folder, does not measure against the voice and does not correct the final loudness. Check the level by ear and the file with `vibe-edit qa <file>` in a terminal. Prefer the mix route above.

## Before you call it done

Run `vibe-edit-final-review`, line 10 (audio) at least, on the final file.
