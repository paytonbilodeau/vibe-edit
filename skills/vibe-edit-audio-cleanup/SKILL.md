---
name: vibe-edit-audio-cleanup
description: Clean and master the voice in Vibe Edit with free local tools. Measure first, even out phrases if needed, master once after the cut is locked to -16 LUFS and a true peak at or below -1 dBTP in mono, and check the encoded file.
---

# Vibe Edit: Audio Cleanup and Mastering

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## One loudness truth

- **Target:** -16 LUFS integrated and a true peak at or below -1 dBTP, measured on the encoded file. The master lands within 0.5 LU of the target; QA allows 1 LU.
- **Limiter:** the master limits at -2 dBFS on purpose. The extra decibel is room for encoding so the file stays at or under -1 dBTP. It is not a second target.
- **Mono:** single-mic speech is mono. The master writes one channel at 48 kHz, and review copies are mono too.
- **Other targets:** only when the user asks. Pass `targetLufs` to `vibe_lock_cut_and_master`; QA and the final mix then use it.
- **Once:** process the voice once, after the cut is locked. Review copies before the lock stay unprocessed. Never master a file that is already mastered. Music and effects stay outside the voice chain.

## Steps

1. **Measure.** `vibe_call` with `vibe_analyze_loudness { projectId }`: integrated loudness, true peak, loudness range, room tone, signal to noise, and the loudest and quietest moments.
2. **Even the phrases (optional).** When the speaker leans away or jumps in level, `vibe_call` with `vibe_measure_levels { projectId }` first. A spread (`rangeP10P90Db`) over about 2 dB benefits from `vibe_call` with `vibe_even_levels { projectId }`. Do this before the master; it changes the integrated level. The `vibe-edit-even-levels` skill has the details.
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
5. **Check.** The result reports `integratedLufs`, `truePeakDbtp`, `channels` and the noise floor before and after. `vibe_run_qa { projectId }` checks the same on the version. Listen to a quiet pause and a loud line with `vibe_call` and `vibe_extract_audio_clip { projectId, startSec, endSec }`: no pumping, no hiss rising in the pauses, no dull or lisping voice.
6. **After the mix.** Music, effects and graphics come later on a mix. `vibe_render_plan { projectId, mode: "final" }` measures the encoded mix and corrects it to the target again, with the same limiter. Music and effects sit about 27 LU under the voice by default.

CLI: `vibe-edit loudness <file>`, then `vibe-edit master <file> --mic shotgun --target -16 --out master.mp4` (add `--declick` or `--dereverb`).

## Before you call it done

Run `vibe-edit-final-review`, line 10 (audio) at least, on the final file.
