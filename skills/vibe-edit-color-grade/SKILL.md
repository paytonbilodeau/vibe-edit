---
name: vibe-edit-color-grade
description: Professional camera Log conversion, digital scope analysis, parametric grading, .cube LUT generation, and shot-to-shot matching in Vibe Edit.
---

# Vibe Edit — Color Grading & Shot Matching

1. **Measure first**: call `vibe_analyze_color` with `scopes: true` and `skin: true` (supplying a face crop `area` if checking skin vector angle & coherence). Check `detectedLog`, `detectedHdr`, `clipPct`, and shadow/midtone/highlight casts.
2. **Convert Log / HDR cleanly**: Vibe Edit automatically compiles exact mathematical 3D LUTs for S-Log/2/3, Apple Log, DJI D-Log / D-Log M, V-Log, C-Log/2/3, N-Log, F-Log/2, and ARRI LogC3/4, plus Hable tonemapping for PQ/HLG HDR.
3. **Grade or match**:
   - Apply a curated Look preset (`clean_rec709`, `warm_editorial`, `crisp_studio`, `film_matte`, `teal_orange`, `moody_dark`, `high_contrast_mono`) or custom parametric controls (`exposure`, `contrast`, `warmth`, `tint`, `shadows`, `highlights`, `saturation`, `fade`, `shadowTint`, `highlightTint`) via `vibe_apply_grade`.
   - Match another camera or reference still using `vibe_match_color` and export a portable `.cube` LUT via `vibe_create_lut` (usable directly in DaVinci Resolve, Premiere, or Final Cut).
4. **Verify visually**: inspect before/after frames with `vibe_extract_frame` and confirm zero crushed shadows or clipped highlights.
