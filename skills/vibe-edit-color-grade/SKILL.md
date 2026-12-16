---
name: vibe-edit-color-grade
description: Professional camera Log conversion, digital scope analysis, parametric grading, .cube LUT generation, and shot-to-shot matching in Vibe Edit.
---

# Vibe Edit: Color Grading and Shot Matching

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

On footage that is not log, use a light touch: fix a measured exposure or white balance problem and stop. Keep each change small, and never fit a grade to another video's finished master. Log footage gets its conversion first.

1. **Measure first**: call `vibe_analyze_color` with `scopes: true` and `skin: true` (supplying a face crop `area` if checking skin vector angle & coherence). Check `detectedLog`, `detectedHdr`, `clipPct`, and shadow/midtone/highlight casts.
2. **Convert Log / HDR cleanly**: Vibe Edit automatically compiles exact mathematical 3D LUTs for S-Log/2/3, Apple Log, DJI D-Log / D-Log M, V-Log, C-Log/2/3, N-Log, F-Log/2, and ARRI LogC3/4, plus Hable tonemapping for PQ/HLG HDR.
3. **Grade or match**:
   - Apply a curated Look preset (`clean_rec709`, `warm_editorial`, `crisp_studio`, `film_matte`, `teal_orange`, `moody_dark`, `high_contrast_mono`) or custom parametric controls (`exposure`, `contrast`, `warmth`, `tint`, `shadows`, `highlights`, `saturation`, `fade`, `shadowTint`, `highlightTint`) via `vibe_apply_grade`.
   - Match another camera or reference still using `vibe_match_color` and export a portable `.cube` LUT via `vibe_create_lut` for use in other editors.
4. **Verify visually**: inspect before/after frames with `vibe_extract_frame` and confirm zero crushed shadows or clipped highlights.

## Before you call it done

Run `vibe-edit-final-review`, line 11 (picture and file) at least, on the final file.
