---
name: vibe-edit-frame-screen
description: Frame a screen recording so the instruction, control and result stay easy to follow.
---

# Vibe Edit screen framing

1. Match `vibe_detect_screen_activity { projectId, versionId: "source" }` to `vibe_extract_frame` on the same source. Look just before the click, while the menu is open and after the change. A moving cursor can make the detected region larger than the task.
2. Start with `vibe_mix_update { projectId, mixId, reframe: "fit" }` on the screen mix. Keep enough of the window to identify the pane. Include dropdowns, changed values and confirmation messages. When the control and result are far apart, establish the whole view, then switch views when the result appears.
3. Use `vibe_edit_add` for a `zoom` with source bounds and `params: { scale, face: false, anchor: { x, y } }`. Measure fractions from the top left of the fitted picture including its margins. The anchor holds its position during the zoom. Check the far edge after magnification. Keep the crop stable through related clicks.
4. Preview `vibe_render_plan` with `includeProposed: true`. Wait with `vibe_job`. Inspect frames from `mixId` at the target viewing size. Can the viewer identify the exact label and read the changed value before the next step? Widen a clipped view, move an obstructing inset or hold a dense result longer. Keep the effective framing with `vibe_edit_review`.

## Before you call it done

Use `vibe-edit-final-review` on the actual mix. Repeat the smallest-text check after any aspect change.
