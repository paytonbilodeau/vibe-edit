---
name: vibe-edit-music-duck
description: Mix a background music track cleanly under spoken dialogue using FFmpeg sidechain compression so music dips automatically under every word and swells naturally in pauses.
---

# Vibe Edit — Music Under Speech Skill (`/music-under-speech`)

Use this skill when the user wants a background music bed added under a mastered talking-head or explainer video.

## Deterministic FFmpeg Ducking Chain
Run music mixing AFTER the voice stem is locked at `-16.0 LUFS` mono `48 kHz`:

```bash
ffmpeg -y -i "$MASTER_VIDEO" -stream_loop -1 -i "$MUSIC_TRACK" \
  -filter_complex "\
    [0:a]asplit=2[voice][sc];\
    [1:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=-22dB,highpass=f=60,lowpass=f=12000[bed];\
    [bed][sc]sidechaincompress=threshold=0.02:ratio=6:attack=25:release=350:makeup=1[ducked];\
    [voice]aformat=channel_layouts=stereo[v_st];\
    [v_st][ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=-1.5dB:latency=true[mix]" \
  -map 0:v:0 -map "[mix]" -c:v copy -c:a aac -b:a 256k -ar 48000 -movflags +faststart "$OUT_VIDEO"
```

## Guardrails
- Keep music `18` to `24 LU` quieter than speech (`volume=-22dB` base before sidechain ducking).
- Use smooth attack (`20–30 ms`) and natural release (`300–450 ms`) so pauses swell gently without pumping.
- Never let background music push dialogue below `-16.0 LUFS` or cause true peaks above `-1.0 dBTP`.
- Verify the finished mix with `python3 -m engine.qa_checks "$OUT_VIDEO"`.
