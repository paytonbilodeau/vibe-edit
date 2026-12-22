---
name: vibe-edit-audio-cleanup
description: Clean uneven speech without losing articulation, intentional dynamics or demonstration sound.
---

# Vibe Edit voice and mix

## Decide what needs repair

Compare `vibe_analyze_loudness` and `vibe_measure_levels` on the current dialogue cut. Inspect a quiet aside, a loud phrase, a gap and a fading consonant. Use `vibe_hear { projectId, versionId, atSec, includeAudio: true }` when audio is available. A large `rangeP10P90Db` can mean a drifting mic or an intentional whisper. Level accidental jumps only. Preserve expressive differences.

- For accidental phrase jumps, try `vibe_even_levels { projectId }` on the applied first cut. Wait with `vibe_job`, compare the before and after spread, and confirm the returned version is active with `vibe_list_versions`.
- For clean speech, `micProfile: "off"` skips cleanup but still adjusts delivery level. Otherwise match the known recording with `wireless`, `dynamic`, `shotgun` or `no_mic` for a built-in mic. For an unknown clean setup, keep the lighter treatment. Use `declick` for observed clicks and `dereverb` for intrusive room reflections. Avoid guessing the microphone from tone.
- Mark any demonstration where the difference in volume, silence or stereo placement matters. The speech master uses mono and affects the whole track. Compare the same passages before and after processing. Where available, use a separate, synchronized playback track. For an inseparable comparison, preserve the unprocessed cut as an alternative and flag any loss of contrast.

## Master and check

For a full finish, combine sound and grade in one `vibe_lock_cut_and_master { projectId, micProfile, colorGrade }` on settled, unmastered dialogue. Reuse that master for graphics. After a recut, master the new unprocessed cut. If consonants dull or the background pulses, ease the treatment from the clean version.

Add cleared music or effects on the mix only where useful. Tie an effect to the visible impact. Compare the same quiet phrase before and after layering at similar playback volume. Lower the competing layer first.

## Before you call it done

Use `vibe-edit-final-review` check 10. Read `qa.audioMetrics` on the encoded mix or `vibe_run_qa` on the intended version. Default delivery is -16 LUFS integrated within 1 LU and true peak at or below -1 dBTP. Honor an explicit `targetLufs`. Check timbre and local masking separately.
