---
name: vibe-edit-hook-fit
description: Pick a cold-open hook and fit a Vibe Edit cut to a target runtime by dropping whole low-value sentences.
---

# Vibe Edit: Hook and Fit to Length

Triggers: `/hook`, `/fit-length`.

## Cold-open hook
1. `vibe_find_hooks` returns short, standalone, specific lines from later in the video, scored with reasons (numbers, strong words, direct address) and lines that lean on earlier context marked down.
2. Audition the top two with `vibe_extract_audio_clip`. Pick the one that the video actually pays off. Never promise what the video does not deliver.
3. Place the chosen span at the start as a 3 to 6 second tease, then cut to the original opening. Keep the line in its original place unless hearing it twice feels repetitive.

## Fit to length
1. `vibe_fit_length` with `targetSec` previews which sentences to drop: hedges, restatements, short connectives and long low-density lines go first. The first two and the last sentence are protected (`keepFirst`, `keepLast`).
2. Read every proposed drop. If one carries a setup that a later line needs, lower its priority by protecting more lines or drop it by hand with `vibe_batch_edit_cuts` instead.
3. Apply with `apply: true`. The drops become pending cut edits marked `trim`, so they render or reset like hand edits.
4. Run `vibe_review_cut` and fix any `fix` item before rendering.
