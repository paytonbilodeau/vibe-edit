---
name: vibe-edit-audio-cleanup
description: Clean noisy dialogue and master to broadcast loudness in Vibe Edit with zero paid APIs required.
---

# Vibe Edit — Audio Cleanup & Mastering

1. **Inspect before processing**: run `vibe_analyze_loudness` to measure raw LUFS, true peak, room tone, SNR, and loudest/quietest moments.
2. **Pick the true mic profile**: `no_mic` (phone/laptop), `wireless` (lav), `dynamic` (SM7B/MV7), `shotgun` (boom), `podcast` (warm broadcast), or `broadcast` (punchy short-form).
3. **Run one clean pass after cut lock**: call `vibe_lock_cut_and_master` (or CLI `vibe-edit master <file> --mic <profile> --declick --dereverb`). Never double-process an already mastered track.
4. **Verify**: confirm `integratedLufs` sits within `+/-0.5 LU` of target (`-16.0` web, `-14.0` short-form, `-19.0` mono podcast), `truePeakDbtp <= -1.0`, and audition a quiet pause via `vibe_extract_audio_clip`.
