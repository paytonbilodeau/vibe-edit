---
name: vibe-edit-hook-fit
description: Open a Vibe Edit cut on a strong hook and fit it to a target length by dropping whole low-value sentences, while keeping the hook, its setup and its payoff.
---

# Vibe Edit: Hook and Fit to Length

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## The opening

- The first frame carries the first word of the hook with its full start. No blank frame and no leading "So" or "And".
- The spoken hook, any on-screen text and the first picture promise the same thing.
- Before cutting anything, write down the source times of the hook, the reason it matters and its payoff. Check after every change that all three are still in the cut.

## Cold-open hook

1. `vibe_call` with `vibe_find_hooks { projectId }` returns short, standalone, specific lines from later in the video, scored with reasons. Lines that lean on earlier context score lower.
2. Listen to the top two with `vibe_call` and `vibe_extract_audio_clip { projectId, startSec, endSec }`. Pick the one the video actually pays off. Never promise what the video does not deliver.
3. Place it at the start as a 3 to 6 second tease, then cut to the original opening. Keep the line in its own place too, unless hearing it twice feels repetitive. Use `vibe_edit_add` with a `move` edit (`params: { mode: "copy", to: "start" }`) so the tease follows later cut changes.

## Fit to length

1. `vibe_call` with `vibe_fit_length { projectId, targetSec }` previews which sentences to drop: hedges, restatements, short connectives and long low-value lines go first. The first two sentences and the last one are protected (`keepFirst`, `keepLast`).
2. Read every proposed drop. If one sets up a later line, protect more lines or drop a different sentence by hand with `vibe_cut_words { projectId, phrase }`.
3. Apply with `apply: true`. The drops become pending cut edits, so they render or reset like hand edits.
4. `vibe_review_cut { projectId }` and fix every `fix` item. Render with `vibe_apply_cut_feedback { projectId }`.

## The close

End on the word that completes the point. Close on something the viewer can do next, or end clean; no ask to follow or comment unless the user wants one.

## Before you call it done

Run `vibe-edit-final-review`, lines 4 (opening), 5 (ending) and 12 (length) at least, on the final file.
