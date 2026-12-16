---
name: vibe-edit-final-review
description: Final pass before export in Vibe Edit. Checks joins, endings, pauses, levels, color and captions, and fixes what a viewer would notice.
---

# Vibe Edit: Final Review

Trigger: `/final-review`. Run before every export.

1. **Cut**: `vibe_review_cut`. Fix every `fix` item (joins inside speech, repeats across a join). Play every `check` item (mid-sentence ending, dropped final line, tiny pieces). Note `info` items (long kept pauses) and keep them only when the pause is intentional.
2. **Joins by ear**: `vibe_extract_audio_clip` around the three joins with the least air. Listen for clipped consonants and doubled breaths.
3. **Levels**: `vibe_analyze_loudness` on the master. Long-form targets about -14 LUFS integrated with true peak under -1 dBTP unless the platform says otherwise.
4. **Picture**: `vibe_contact_sheet` across the edit. Look for flash frames, jump cuts on the same framing (add a punch-in with `vibe_reframe_punch_in`) and color shifts between shots (`vibe_match_color`).
5. **Captions**: if burned in, sample frames at the start, middle and end and check safe zones.
6. **QA**: `vibe_run_qa` on the final file. Only then `vibe_export_deliverable`.
