---
name: vibe-edit-frame-screen
description: Reframe a screen recording when controls, code or results are too small to follow.
---

# Vibe Edit: Frame a Screen Recording

1. **Find the action.** Compare `vibe_detect_screen_activity { projectId, versionId: "source" }` with `vibe_get_transcript { projectId, scope: "all" }` (pass each `nextOffset` as `offset` until it is null). Use `changeTimes` as candidates. The combined `activeRegion` can include unrelated mouse travel. Identify the instruction, click and resulting change.
2. **Choose the smallest useful view.** Keep the entire relevant pane, prompt or chart and enough context to find it. Exclude notifications and unrelated windows. At delivery size, text the viewer must read should stand at least 2.5% of the picture height, or 27 pixels at 1080p. If a vertical crop loses the result, split the explanation into two views.
3. **Hold for at least 2 s**, longer for reading. Keep a single wider crop through several quick clicks. Ignore small cursor movements. Cut with a page change and move within a page only when attention shifts to a new area. Keep the presenter clear of menus and subtitles.
4. **Frame without face tracking.** For a screen mix, use `vibe_mix_update { projectId, mixId, reframe: "fit" }` to establish the whole view. Propose a `zoom` using `vibe_edit_add` with source bounds and `params: { scale, face: false, anchor: { x, y } }` in fractions from the top left. For a one-shot render, `vibe_reframe_punch_in { projectId, startSec, endSec, zoom, autoFace: false, anchorX, anchorY }` uses rendered seconds.
5. **Test at viewing size.** Preview the mix with `vibe_render_plan` and `includeProposed: true`. If images are supported, check `vibe_extract_frame { projectId, mixId, atSec, fullSize: true }` before the click, during the action and after it settles. Measure against the full picture, not a cropped preview. Ask the creator to check unreadable or unseen steps and any fleeting private details on the preview. Keep approved changes with `vibe_edit_review`.

## Before you call it done

Run `vibe-edit-final-review` on the delivered framing, especially labels, captions and reading time.
