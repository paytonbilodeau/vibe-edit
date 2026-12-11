---
name: vibe-edit-punch-in
description: Add clean framing punch-ins (1.0x to 1.12x) on jump cuts and key emphasis lines so single-camera talking-head edits feel intentional and dynamic without jarring zooms.
---

# Vibe Edit — Talking-Head Punch-In Skill (`/punch-in`)

Use this skill when the user asks to smooth visible jump cuts or add subtle emphasis framing on a single-camera talking-head video.

## Rules
1. **Reserve punch-ins for cut joins and key claims**:
   - Alternate cleanly between wide (`1.0x`) and tight (`1.10x` to `1.14x`) only on real cuts or sentence-level emphasis shifts.
   - Hold each framing state at least `3.0` seconds before switching back so the viewer never feels seasick.
2. **Preserve head-room and eye-line**:
   - Anchor the zoom bias around eye height (`y = 0.36 * ih`, `x = 0.50 * iw`), never cutting off the top of the speaker's head.
   - Only punch in up to `1.15x` on `1080p` footage (or up to `1.35x` on `4K` footage delivered at `1080p`) so image sharpness never softens.
3. **Single-pass render**:
   - Apply the punch-in crop/scale inside one FFmpeg slice pass over the locked master audio stem so lip-sync stays locked at `0` frames drift.
4. **QA gate**:
   - Inspect frames right before and after each punch-in cut and confirm zero flash frames or misaligned framing.
