# Free Local 4-Mic Audio Mastering & Auto-Log Color Recipes

Vibe Edit runs **one deterministic mastering pass** right after you lock the cut in Tab 2. That guarantees you never waste render time polishing deleted mistakes, and never stack double-compression artifacts across revisions.

## 1. Free Local 4-Mic Audio Mastering (Auphonic-Class Architecture)

Every mic profile follows the same broadcast-grade signal chain using free local tools (`DeepFilterNet3` Rust binary when installed, automatic `FFmpeg arnndn / afftdn` fallback otherwise):

1. **Pre-Denoise Headroom (`-6 dB`)**: Prevents neural denoiser clipping on loud plosives.
2. **Neural Noise & Room Reverb Reduction**:
   - **No Mic (Phone / Laptop)**: Strongest denoise + `100 Hz` high-pass filter + boxy `320 Hz` dip + clarity shelf at `3.8 kHz`.
   - **Wireless / Lav Mic**: Moderate denoise + `85 Hz` high-pass + chest resonance dip (`240 Hz`) + clothing-rustle tame + crisp `4 kHz` presence.
   - **Dynamic Mic (SM7B / MV7 / PodMic)**: Light denoise + `75 Hz` high-pass + gentle proximity tame (`160 Hz`) + smooth `3.2 kHz` articulation + airy `9 kHz` sheen.
   - **Shotgun / Boom Mic**: Light-moderate denoise + `80 Hz` high-pass + room reflection cut (`420 Hz`) + balanced `3.5 kHz` vocal presence.
3. **Vocal Dynamics**: Smooth speech-tuned compressor + gentle de-esser (`6.5 kHz` sibilance control).
4. **Two-Pass Deterministic Loudness Normalization**:
   - Pass 1 measures true integrated loudness (`loudnorm=I=-16:TP=-2:LRA=11:print_format=json`).
   - Pass 2 applies a **fixed linear gain** (`volume=<exact_gain>dB`) followed by a lookahead true-peak limiter (`alimiter=limit=-2dB:latency=true`) and `aresample=48000` mono (`-ac 1`).
   - **Why never single-pass FFmpeg `loudnorm` output?** Single-pass `loudnorm` silently falls back to dynamic AGC mode on speech, causing audible volume pumping over 30–60s and upsampling internally to 192 kHz. Fixed linear gain + lookahead limiter keeps every syllable natural and locks squarely on `-16.0 LUFS` with `<= -1.5 dBTP` true peak.

> Prefer **Auphonic**? Vibe Edit supports optional Bring-Your-Own Auphonic API key (`AUPHONIC_API_KEY`) as a toggle in Tab 1/Tab 2, while keeping the free local 4-mic engine as the zero-cost default.

## 2. Auto-Log Detection & 3-Tier Color Grading

Before applying any look, Vibe Edit probes the clip's color transfer characteristics (`ffprobe` color transfer / primaries / Apple QuickTime / Sony / DJI / Panasonic metadata):
- **Auto-Log Transform**: If Log footage (`S-Log3`, `Apple Log`, `D-Log M`, `V-Log`, `C-Log`) is detected, Vibe Edit applies a clean Rec.709 base transform first so highlights and skin tones stay natural.
- **HDR transfer**: PQ (`smpte2084`) and HLG (`arib-std-b67`) are tonemapped to Rec.709 before the look, using the stream's own transfer tags. If that tonemap fails, the grade still finishes without it.
- **Custom LUT**: A `.cube` file is applied only on the **Heavy** grade. Passing one with any other level is refused, and the file is copied to a generated name before `lut3d` so the original path never enters the filter graph.
- **3 Clean Grade Levels**:
  - **Light**: Subtle contrast lift + gentle shadow anchor + clean neutral white balance.
  - **Normal** *(Default)*: Polished studio Rec.709 contrast, healthy skin saturation, crisp highlight roll-off.
  - **Heavy**: Richer cinematic contrast, deeper shadows, warm highlight bias, subtle editorial punch.
