---
name: vibe-edit-tighten-pauses
description: Shorten the pauses in one stretch of a Vibe Edit cut ("tighten the pauses here") without touching the rest of the edit or clipping word endings.
---

# Vibe Edit: Tighten Pauses Here

Trigger: `/tighten-pauses-here`.

Use when one section drags while the rest of the pacing is right.

1. Find the stretch in SOURCE time. From a note at output time, map it with `vibe_get_project` (`include: ["cutRanges"]`): a kept range plays from `recStart` to `recStart + duration` and covers `srcStart` to `srcEnd`.
2. Preview: `vibe_tighten_range` with `startSec`, `endSec`, `apply: false`. It reports how many pauses it would shorten and how many seconds it saves.
3. Pick the pause length: `maxPauseSec` 0.15 (default) feels brisk, 0.25 natural, 0.4 thoughtful. Word decays and onsets are kept whatever the setting.
4. Apply (`apply: true` or omit it). The change is a pending cut edit: render it, or reset with the Studio's reset button or `POST /api/projects/:id/reset-cuts`.
5. `vibe_review_cut` to confirm no join lands inside speech.

CLI: `vibe-edit tighten <projectId> --from 42 --to 75 --max-pause 0.2 [--preview]`.
