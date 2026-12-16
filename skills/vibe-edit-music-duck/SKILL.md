---
name: vibe-edit-music-duck
description: Put a quiet music bed and sound effects under a locked, mastered voice in Vibe Edit, about 27 LU under the voice, mono with the dialogue, and check loudness on the final mix.
---

# Vibe Edit: Music Under Speech

Use this after the cut is locked and the voice is mastered (`vibe_lock_cut_and_master`). Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## Levels

- A bed sits about 27 LU under the voice, measured against the mastered dialogue. On a busy track go one LU lower; never closer than 25 LU.
- At that level a bed needs no ducking. Ducking is for a bed the user wants louder.
- Effects also sit about 27 LU under the voice. They are heard, never loud.
- Single-mic speech stays mono, and music and effects fold into the mono mix.
- The final mix is measured on the encoded file and corrected to -16 LUFS with a true peak at or below -1 dBTP.

## Steps (on a mix)

1. **Music edit:** `vibe_edit_add { projectId, mixId, edits }` with `kind: "music"`, `srcStart` on the cut where the bed should enter (on a short, the cut that ends the hook), `srcEnd` where it should stop, and `params: { path, fadeInSec: 1, fadeOutSec: 1.5 }`. Leave out `gainDb`: the engine then sets the bed `luUnderVoice` LU under the voice (27 by default) and does not duck it. To change the level, set `luUnderVoice` in params.
2. **A louder bed with ducking:** set `params: { path, luUnderVoice: 20, duck: "words", duckDb: -8 }`. `duck: "words"` dips the bed under every spoken phrase and lets it rise in the gaps.
3. **Long videos:** usually no bed. Ask before adding one.
4. **Effects:** `kind: "sfx"` at the frame of the word or visual it belongs to, `params: { path }` with no `gainDb`. Use few. Never use one sample for different events in a row, and leave out bells and chimes unless the user asks.
5. **Keep and render:** `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`, then `vibe_render_plan { projectId, mixId, mode: "preview" }` to listen, and `mode: "final"` for delivery. The final job reports the loudness it measured and corrected, and the QA result.
6. **Listen** to the first entrance, one loud line and the fade out with `vibe_call` and `vibe_extract_audio_clip { projectId, startSec, endSec }` on the rendered version. The voice must stay clear over every bar.

## One-shot file (no mix)

`vibe_call` with `vibe_duck_music { projectId, musicPath }` mixes a bed under a rendered version by file gain (`musicGainDb`, default -14) and dips it under speech (`depthDb`, default -18). It writes a file to the project's exports folder, does not measure against the voice and does not correct the final loudness. Check the level by ear and the file with `vibe-edit qa <file>` in a terminal. Prefer the mix route above.

## Before you call it done

Run `vibe-edit-final-review`, line 10 (audio) at least, on the final file.
