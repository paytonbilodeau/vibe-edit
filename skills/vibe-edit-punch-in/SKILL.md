---
name: vibe-edit-punch-in
description: Add a motivated change of shot size while preserving natural eye and hand movement.
---

# Vibe Edit punch-ins

Use a closer view when a reaction or a key distinction deserves attention. If the wider picture shows what the hands are doing, keep it through the action. Repair jumpy cuts before changing scale.

1. Establish the base crop for the destination. Find the midpoint of the eyes on a neutral frame with `vibe_extract_frame`. Treat `vibe_detect_faces` as a starting estimate. A fallback result provides no measured eye position.
2. Add a `zoom` via `vibe_edit_add` on the intended mix. Set `srcStart` and `srcEnd` at meaningful source boundaries. Try `params: { scale: 1.1, face: false, anchor: { x, y } }` using fractions of that base frame. For example, eyes at 600 px in a 1920 px tall crop give `y: 0.3125`. Hold one pivot through natural nods. Recalculate after a layout change.
3. Cut directly to the closer view or use `rampSec` for a push and return. Leave time in between to read the expression. Avoid a second move while the viewer is following an animated label.
4. Preview with `vibe_render_plan` and `includeProposed: true`. Compare corresponding frames before, during and after the move. If the zoom adds a vertical hop, correct the pivot. If it crops the head, softens the eyes or loses a hand, reduce the scale or remove the move. Check fixed graphics against the moving subject. Keep the better shot with `vibe_edit_review`.

## Before you call it done

Use `vibe-edit-final-review` check 8 on the rendered framing, including the return shot.
