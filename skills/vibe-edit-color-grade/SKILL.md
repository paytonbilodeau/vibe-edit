---
name: vibe-edit-color-grade
description: Balance exposure and color across shots, verify input conversion and protect detail in the export.
---

# Vibe Edit color and shot matching

1. **Identify the input.** Inspect the original and its metadata. Use `vibe_contact_sheet` with `versionId: "source"` to separate lighting setups. The sheet can show a converted preview. Flat contrast alone cannot identify Log. Check `detectedLog` and `detectedHdr` with `vibe_analyze_color` on the original. Set `fromLog` only for a confirmed curve.
2. **Measure comparable frames.** For each setup, sample the same face and a known neutral surface at ordinary, shadowed and bright moments. Use `vibe_analyze_color { projectId, atSec, scopes: true, skin: true }`. Limit `area` to left, top, right and bottom percentages when needed. Compare `clipPct`, channel balance and `shadowDetail`. Preserve intentional warmth and individual skin tones.
3. **Test the smallest correction.** If the picture holds up, skip embellishment. Otherwise try `vibe_apply_grade` with `level: "light"` on the ungraded version. For a comparable reference, test `vibe_match_color` in similar light. Wait for render jobs with `vibe_job`. Remeasure at the same seconds using `sourcePath` set to the test output. Check the actual filter and `hdrApplied`. Even `level: "off"` can include an automatic display conversion. Avoid a second transform in a LUT.
4. **Carry the choice forward.** For a full finish, use the selected `colorGrade` and any `colorLook` in the same `vibe_lock_cut_and_master` as the voice. If a global fix spoils another setup, use bounded `grade` edits in `vibe_edit_add` for local adjustments. Grade the footage before adding artwork. Keep a test export separate from the input.

## Before you call it done

Use `vibe-edit-final-review` check 11. Compare the encoded result across cuts and at a different moment in each setup. Check bright texture, shadow separation, faces in motion and neutral graphics. Report uncertain conversion or altered output properties.
