# Audio mastering and colour grading

Vibe Edit masters the voice and grades the picture once, when you lock the cut (`vibe_lock_cut_and_master`, the CLI `master` and `grade` commands, or **Lock cut & master** in Studio). Doing it once, on the approved cut, means no render time is spent on footage that gets cut later and the voice is never compressed twice.

## The loudness target

| What | Value |
| --- | --- |
| Integrated loudness | -16 LUFS, within 0.5 LU after mastering |
| True peak | at or below -1 dBTP, measured on the encoded file |
| Channels | mono, 48 kHz, for single-mic speech |
| QA pass | within 1 LU of the target and at or below -1 dBTP |

The internal limiter sits at -2 dBFS on purpose. It leaves room for the encoder, so the encoded file still measures at or below -1 dBTP. It is headroom, not a second target.

A project can use another target with `targetLufs` (from -30 to -6). Final mix renders (`vibe_render_plan` with `mode: "final"`) measure the encoded mix and correct its gain to the same target, so music and sound effects never push the file off it.

## Mic profiles

Pick the profile that matches the microphone. `off` skips the voice processing and only sets the level.

| Profile | For | High-pass | EQ moves | Extras |
| --- | --- | --- | --- | --- |
| `no_mic` | phone or laptop mic | 80 Hz | cut 300 Hz, lift 3.2 kHz | strongest denoise, gentle level riding |
| `wireless` | clip-on mic | 80 Hz | cut 200 Hz, lift 3.8 kHz | de-esser, de-click |
| `dynamic` | close dynamic mic | 65 Hz | cut 140 Hz, lift 4 kHz | light denoise, skipped in a quiet room |
| `shotgun` | boom or camera-top mic | 70 Hz | cut 280 Hz, lift 3 kHz | moderate denoise |
| `podcast` | close studio mic | 65 Hz | warmth at 120 Hz, cut 260 Hz, lift 3.5 kHz | de-esser, de-click, denoise skipped in a quiet room |
| `broadcast` | bright, forward voice | 75 Hz | cut 250 Hz, lift 3.6 kHz and 8.5 kHz | de-esser, de-click, firmer compression |
| `off` | audio already finished | none | none | level only |

## The chain

1. **Headroom.** The voice drops 6 dB before anything else so the denoiser never clips on loud plosives. It is mixed to mono at 48 kHz.
2. **High-pass** at the profile's frequency.
3. **Measure the room.** Room tone, hiss and the starting level are measured, and mains hum at 50 or 60 Hz is detected.
4. **Denoise, measured.** The amount of noise reduction is worked out from the measured floors, not fixed. It uses DeepFilterNet when it is installed, RNNoise when a model is given, and FFmpeg's `afftdn` otherwise.
5. **Clean up.** A hum notch when hum was found, optional de-click (`--declick`) and room reduction (`--dereverb`), the profile EQ, a de-esser where the profile has one, and a speech-tuned compressor.
6. **Exact gain.** The level is measured, a fixed gain takes it to the target, and the limiter catches peaks. The encoded file is measured again and the gain corrected, up to three passes, until it sits within 0.5 LU. Loudness is only measured with `loudnorm`, never applied with it, so the level never pumps.
7. **Verify.** The result reports loudness, true peak, sample rate, channels, the denoiser used, the hum notch, and the noise floor and signal-to-noise ratio after mastering.

```bash
vibe-edit master cut.mp4 --mic wireless --target -16 --out master.mp4
vibe-edit loudness master.mp4
vibe-edit qa master.mp4
```

Free and local by default. An optional cloud mastering service with your own key (`AUPHONIC_API_KEY`) is off unless you set the key and choose it; nothing needs it.

## Colour grading

Before any look, Vibe Edit reads the clip's colour tags.

- **Log footage.** 15 camera Log curves are converted to Rec.709 with their published formulas, so skin and highlights stay natural.
- **HDR.** PQ and HLG are tone-mapped to Rec.709 from the stream's own tags. If that fails, the grade still finishes without it.
- **Levels.** `off`, `light` (a small contrast lift and neutral white balance), `normal` (clean studio contrast and healthy skin), `heavy` (deeper contrast and warmer highlights) and `custom` (your own look values).
- **Looks.** Seven presets: `clean_rec709`, `warm_editorial`, `crisp_studio`, `film_matte`, `teal_orange`, `moody_dark`, `high_contrast_mono`.
- **Your LUT.** A `.cube` file is read only with `heavy` or `custom`. It is checked and copied to a new name before use, so the original path never enters the filter.
- **Matching.** `vibe-edit color-match` matches one clip to a reference clip or still and can save the match as a `.cube` LUT.

```bash
vibe-edit color-analyze master.mp4 --at 4
vibe-edit grade master.mp4 --level light --out graded.mp4
vibe-edit grade master.mp4 --level custom --preset warm_editorial --out graded.mp4
```

For talking-head work, start light. Keep skin natural and avoid crushed blacks or clipped highlights.
