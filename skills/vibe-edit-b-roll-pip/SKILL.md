---
name: vibe-edit-b-roll-pip
description: Plan supporting shots or place approved footage, screenshots and speaker insets over dialogue.
---

# Vibe Edit: B-Roll and Picture in Picture

## Plan the whole thought

Read the kept phrases with `vibe_get_transcript`, passing each `nextOffset` as `offset`. For each idea a picture would clarify, leave one ranged to-do with `vibe_add_note { projectId, timestampSec, endTimestampSec, text, category: "motion" }` in the rendered cut's seconds. Name the shot, layout and what changes on which words. Stop here for a planning request.

- Allow 3 to 6 s for an object or reference, 8 to 15 s for an example with a result, and 15 to 30 s for a sequence. Let a comparison develop across the whole explanation.
- For a long presentation, aim to keep the speaker visible 80 to 85% of the time. Around every 8 to 9 s, check whether a change would help. A reveal within the current shot counts. Stay on the speaker when another picture adds nothing.

## Build only selected shots

1. Start with the creator's footage and demos. For a cited claim, follow `vibe-edit-find-sources`. Next use a verified original page, post or photo with permission. Draw a diagram only to explain a process. Never fabricate a post, screenshot or number. Keep narration continuous and mute inserts unless their sound matters.
2. Give one detail the viewer's attention. Use a corner for a simple object, a split for a comparison, or full width for dense evidence. Aim for 6 to 12% of frame height for headlines and 3.5 to 5% for labels. Keep essential detail at least 2.5% high. Enlarge the relevant crop before adding text.
3. Map the cut boundaries with `vibe_map_time { projectId, cutSec }`. Propose an `overlay` in source seconds with `vibe_edit_add`. Use `params: { path, mode: "pip", position: "corner_br", audio: "mute" }` or `mode: "full"` with `speakerInset: true`. For two prepared videos, `vibe_compose_pip` can export a separate split with `layout: "split_lr"` or `"split_tb"`.
4. Preview the proposal with `vibe_render_plan { projectId, mixId, mode: "preview", includeProposed: true }`. If your AI app shows images, use `vibe_extract_frame { projectId, mixId, atSec }` on both sides of entry and exit and at each reveal. Check the exact words, moving hands, face, labels and captions. For a split export inspect the returned file. Ask the creator to check any unseen frames on the preview before keeping the edit with `vibe_edit_review`.

## Before you call it done

Run `vibe-edit-final-review` on the finished file, especially framing and graphics.
