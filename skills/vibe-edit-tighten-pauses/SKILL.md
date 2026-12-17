---
name: vibe-edit-tighten-pauses
description: Shorten the pauses in one stretch of a Vibe Edit cut ("tighten the pauses here") without touching the rest of the edit or clipping word endings.
---

# Vibe Edit: Tighten Pauses Here

Use when one section drags while the rest of the pacing is right.

1. Find the stretch in SOURCE time. From a note at output time, map it with `vibe_get_project` (`include: ["cutRanges"]`): a kept range plays from `recStart` to `recStart + duration` and covers `srcStart` to `srcEnd`.
2. Preview: `vibe_call` with `vibe_tighten_range` and `startSec`, `endSec`, `apply: false`. It reports how many pauses it would shorten and how many seconds it saves.
3. Pick the pause length. Leave `maxPauseSec` out to cut every pause of 0.15 s or more down to 10 ms after the last sound and 10 ms before the next: the on-camera standard for a fast pace. Or set `maxPauseSec` to shorten pauses to that length: 0.25 feels natural, 0.4 thoughtful. Edges only move inward and land on whole frames, and word decays and onsets are kept whatever the setting. A pause whose cut would land in sound is left as it is and listed under `trim_skipped`.
4. Apply (`apply: true` or omit it). The change is a pending cut edit: render it with `vibe_apply_cut_feedback { projectId }`, or drop it with `vibe_call` and `vibe_reset_cuts`.
5. `vibe_review_cut` to confirm no join lands inside speech.

CLI: `vibe-edit tighten <projectId> --from 42 --to 75 --max-pause 0.2 [--preview]`.

## Before you call it done

Run `vibe-edit-final-review`, lines 1 (joins) and 12 (length) at least, on the final file.
