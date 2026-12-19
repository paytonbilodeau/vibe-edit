---
name: vibe-edit-even-levels
description: Balance a speaker's quiet and loud phrases before the final loudness master.
---

# Vibe Edit: Even Levels

Use when the speaker drifts: they lean away from the mic, drop to an aside, or get excited and jump. A compressor works inside words; this works on whole phrases, like a mixer riding the fader, and puts every move in a pause so nothing pumps.

1. Measure: `vibe_call` with `vibe_measure_levels { projectId }` on the approved cut before mastering. Read `rangeP10P90Db`, the gap between quiet and loud phrases. Under 2 dB already sounds even; 2 to 4 dB benefits; over 4 dB needs it.
2. Check the quietest phrases it lists. If one is a deliberate whisper or a line meant to land soft, keep `strength` lower (0.5) so the shape survives.
3. Run `vibe_call` with `vibe_even_levels { projectId }` (defaults: lift up to 6 dB, cut up to 6 dB, strength 0.8). It is a background job: use `vibe_job { action: "wait", jobId }` until it finishes. The result holds `outputPath`, the spread before and after, and the largest moves with their times.
4. Check the largest moves. When the job returns a `versionId` and audio is supported, use `vibe_hear { projectId, versionId, atSec, includeAudio: true }`. Otherwise compare before and after levels and ask the creator to check `outputPath` for rising room noise. If needed retry from the original with `maxBoostDb: 4`.
5. On the current first cut, omitting `versionId` saves the result as a new version. Confirm it is active before `vibe_lock_cut_and_master`. Passing an explicit input version instead creates a separate export. Check the job result and master the chosen file only once.

Good result: spread under 2 dB, no move over 6 dB, every move inside a pause.

CLI: `vibe-edit levels <projectId | file>` and `vibe-edit even-levels <projectId | file --out out.mp4> [--max-boost 6] [--max-cut 6] [--strength 0.8]`.

## Before you call it done

Run `vibe-edit-final-review`, line 10 (audio) at least, on the final file.
