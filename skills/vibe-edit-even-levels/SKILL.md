---
name: vibe-edit-even-levels
description: Even out the speaker's level phrase by phrase in a Vibe Edit cut, so quiet asides stay audible and loud bursts stop jumping, before the loudness master.
---

# Vibe Edit: Even Levels

Use when the speaker drifts: they lean away from the mic, drop to an aside, or get excited and jump. A compressor works inside words; this works on whole phrases, like a mixer riding the fader, and puts every move in a pause so nothing pumps.

1. Measure: `vibe_call` with `vibe_measure_levels { projectId }` on the locked cut. Read `rangeP10P90Db`, the gap between quiet and loud phrases. Under 2 dB already sounds even; 2 to 4 dB benefits; over 4 dB needs it.
2. Check the quietest phrases it lists. If one is a deliberate whisper or a line meant to land soft, keep `strength` lower (0.5) so the shape survives.
3. Run `vibe_call` with `vibe_even_levels { projectId }` (defaults: lift up to 6 dB, cut up to 6 dB, strength 0.8). It is a background job: poll `vibe_get_project { projectId, jobId }`. The result holds `outputPath`, the spread before and after, and the largest moves with their times.
4. Listen to two or three of the largest moves. A lifted phrase should sit with its neighbours, with no room-noise swell in the pause before it. If the room rises audibly, rerun with `maxBoostDb: 4`.
5. Master loudness after this step, never before: evening changes the integrated level.

Good result: spread under 2 dB, no move over 6 dB, every move inside a pause.

CLI: `vibe-edit levels <projectId | file>` and `vibe-edit even-levels <projectId | file --out out.mp4> [--max-boost 6] [--max-cut 6] [--strength 0.8]`.

## Before you call it done

Run `vibe-edit-final-review`, line 10 (audio) at least, on the final file.
