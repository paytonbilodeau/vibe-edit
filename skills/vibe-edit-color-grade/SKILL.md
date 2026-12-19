---
name: vibe-edit-color-grade
description: Correct exposure or a color cast, convert Log or HDR, or match camera angles.
---

# Vibe Edit: Color Grading and Shot Matching

1. **Group by lighting.** Review a scene sheet with `vibe_contact_sheet`. Sample a typical frame, a dark moment and a bright moment in each setup. A window changing light can divide one take into two setups. Do not average daylight and tungsten into one correction.
2. **Measure a baseline.** Use `vibe_analyze_color { projectId, atSec, scopes: true, skin: true }` to check exposure, channel balance and clipping. Compare the same person's cheek in similar light, avoiding glare, deep shadow and facial hair. Use `area` as left, top, right and bottom percentages. Preserve real differences between people and the intended warmth of the room.
3. **Test the smallest fix.** Confirm Log or HDR conversion before adding a look. Avoid a second conversion. Try `vibe_apply_grade { projectId, level: "light" }` for a separate test file. For another angle in matching light, `vibe_match_color { projectId, referencePath, atSec, refAtSec, saveLut: true }` can supply a LUT. Test on a different moment too.
4. **Compare like for like.** Wait with `vibe_job { action: "wait", jobId }`. Remeasure the same time with `vibe_analyze_color` using the export as `sourcePath`. If images are supported, compare the original `vibe_extract_frame` with `vibe-edit frame <file> --at <sec> --out graded.jpg`. Check separation in dark hair, clothing and shadowed faces, and texture in bright areas. Ask the creator to compare the test MP4 with the original if images are unavailable.
5. **Choose or decline.** If every option loses detail or looks worse, keep the original. A whole-file grade affects every setup. If they need incompatible fixes, test them on separate sources or report the affected times. For a consistent setup carry the chosen settings into `vibe_lock_cut_and_master` on the approved ungraded cut.

## Before you call it done

Run `vibe-edit-final-review` on the final file, including skin and shadow detail across cuts.
