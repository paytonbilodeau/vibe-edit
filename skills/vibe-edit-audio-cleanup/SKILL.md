---
name: vibe-edit-audio-cleanup
description: Check a voice recording for noise and uneven speech before mastering the approved cut.
---

# Vibe Edit: Audio Cleanup and Mastering

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## Diagnose before processing

Separate quiet speech, a hard “s”, a fading word and an unoccupied pause. Compare `vibe_analyze_loudness` and `vibe_measure_levels` with those moments. If audio is supported, audition them with `vibe_hear` using `includeAudio: true`. Otherwise ask the creator to check the unprocessed review MP4. Distinguish constant noise from room echo, sharp clicks and a speaker moving off mic.

Aim for a noise floor at or below -62 dBFS, hiss at or below -65 dBFS and signal to noise of at least 50 dB. These are listening guides. A loudness reading alone cannot establish the hiss floor. For a master, check `postNoiseFloorDbfs`, `postHissFloorDbfs` and `snrDb` when present in `vibe_get_project` audio metrics. Report missing measurements.

When speech is already clean and even, leave it alone. If only delivery loudness needs adjustment, use `micProfile: "off"` at lock. Do not process a finished master again. Back off if consonants soften or room tone pulses between words.

## Delivery levels

- **Target:** -16 LUFS integrated and a true peak at or below -1 dBTP, measured on the encoded file. The master lands within 0.5 LU of the target; QA allows 1 LU.
- **Limiter:** the master limits at -2 dBFS on purpose. The extra decibel is room for encoding so the file stays at or under -1 dBTP. It is not a second target.
- **Mono:** single-mic speech is mono. The master writes one channel at 48 kHz, and review copies are mono too.
- **Other targets:** only when the user asks. Pass `targetLufs` to `vibe_lock_cut_and_master`; QA and the final mix then use it.
- **Once:** process the voice once, after the cut is locked. Review copies before the lock stay unprocessed. Never master a file that is already mastered. Music and effects stay outside the voice chain.

## Steps

1. **Measure.** `vibe_call` with `vibe_analyze_loudness { projectId }`: integrated loudness, true peak, loudness range, room tone, signal to noise, and the loudest and quietest moments.
2. **Check phrase levels.** A spread (`rangeP10P90Db`) above 2 dB may merit a separate `vibe_even_levels` export. Follow `vibe-edit-even-levels` for that file. Locking the project uses its own cut, so do not assume it includes a separate export.
3. **Pick the mic profile** from what was used:
   - `no_mic`: phone or laptop microphone. Strongest cleanup and phrase leveling.
   - `wireless`: clip-on microphone. De-ess and de-click on.
   - `dynamic`: close dynamic microphone. Light cleanup.
   - `shotgun`: microphone on a boom or the camera. The default.
   - `podcast`: warm voice with de-ess, for spoken shows.
   - `broadcast`: brighter presence and firmer compression.
   - `off`: no cleanup; only the exact gain to the target.
   Every profile except `off` finds and notches 50 or 60 Hz mains hum on its own.
4. **Master once.** `vibe_lock_cut_and_master { projectId, micProfile }`. Add `declick: true` for mouth clicks and `dereverb: true` for a roomy recording. The chain: 6 dB of headroom, high-pass, measured denoise (DeepFilterNet when installed, otherwise FFmpeg's denoiser), mic EQ and dynamics, an exact gain to the target from a measurement, the limiter, mono 48 kHz, then a second measurement of the encoded file.
5. **Check the encoded master.** Read `vibe_run_qa { projectId }`. If audio is supported, use `vibe_hear { projectId, versionId, atSec, includeAudio: true }` on quiet speech, a pause and a loud line. Otherwise compare measured levels and ask the creator to check the mastered review MP4 for pumping, hiss and dull consonants.
6. **After the mix.** Music, effects and graphics come later on a mix. `vibe_render_plan { projectId, mode: "final" }` measures the encoded mix and corrects it to the target again, with the same limiter. Music and effects sit about 27 LU under the voice by default.

CLI: `vibe-edit loudness <file>`, then `vibe-edit master <file> --mic shotgun --target -16 --out master.mp4` (add `--declick` or `--dereverb`).

## Before you call it done

Run `vibe-edit-final-review`, line 10 (audio) at least, on the final file.
