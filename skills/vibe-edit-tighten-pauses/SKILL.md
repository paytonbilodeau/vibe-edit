---
name: vibe-edit-tighten-pauses
description: Tighten one dragging section without cutting through speech, reactions or visible work.
---

# Vibe Edit pause timing

1. Locate the section on the dialogue cut. Convert each end with `vibe_map_time { projectId, cutSec }`. A retimed mix has a different clock. Find the original words or action there first.
2. Use `vibe_sound_picture` with `versionId: "source"` and compare the picture with timed words. Protect the beat before a joke, time to read a result, a breath that introduces a contrast and the full reach of a hand. A silent stretch may show the only view of a step.
3. Preview `vibe_tighten_range { projectId, startSec, endSec, maxPauseSec: 0.3, apply: false }` in source seconds. Match the cap to neighboring phrases. Omitting it requests the tightest trim. Split the range around protected moments and leave `trim_skipped` edges alone.
4. Repeat only the useful ranges with `apply: true`. Inspect `vibe_review_cut` and `vibe_audit_joins`. Render pending edits with `vibe_apply_cut_feedback` and wait with `vibe_job`. If the thought now runs into the next one or a hand jumps, restore the affected span with `vibe_cut_span` and `kept: true`, render and recheck. Preserve other pending work.

## Before you call it done

Use `vibe-edit-final-review` checks 1 and 12. Compare the revised section with both unchanged neighbors and report the actual time saved.
