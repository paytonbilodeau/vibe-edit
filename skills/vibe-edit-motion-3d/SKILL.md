---
name: vibe-edit-motion-3d
description: Build a timed graphic or 3D insert, place it on the mix and verify the finished composite.
---

# Vibe Edit motion and depth

## Decide what moves

Choose the spoken change a viewer needs to see. For a blocked pipe, trace the flow until it stops at the obstruction. Show resumed flow only if the blockage clears. Try the settled picture without a headline. If the cause is unclear, revise the scene before animating it.

Keep the subject easy to find through each cut. Bring in the main object first, then the change, then the label. Slow movement into a crisp hold. Reserve space for the final state and for captions. Give connectors and labels shared anchor points so they stay attached as the diagram grows.

## Put it on the timeline

1. Read `vibe_plan_get`. Use a built-in `title` for identification or `graphic` with `params: { text, subtext }` for a simple animated label. Prefer real footage when it explains the action better.
2. For depth, use a trusted local scene if available. Give moving parts separate geometry, believable contact, lighting and occlusion. With Blender already available, `vibe_render_blender_scene { projectId, blendPath, startFrame, endFrame, fps, alpha: true }` renders a transparent plate. Match the mix shape and cadence. Wait with `vibe_job` and use the returned `outputPath`. Without that renderer, use a local asset or a built-in graphic and describe the substitution.
3. Add the layer via `vibe_edit_add { projectId, mixId, edits }`. Set `kind: "graphic"`, `srcStart`, `srcEnd` and `params: { path, mode: "full" }` for a frame-sized plate. For a smaller insert use `mode: "pip"`, `position: "custom"`, `scale` as a width fraction and `x`, `y` as top-left fractions. For a repeated instruction, `atWord: { phrase: "open", occurrence: 2 }` can replace `srcStart`. If the plate takes time to reach the key action, start it earlier so contact lands on the word.
4. The picture order is zoomed and graded footage, overlay, graphic, title, then captions. A plate sits above the presenter. To put text behind a person, prepare a composite with a foreground mask. Recheck placement after any crop or retime.

## Before you call it done

An animated label must be an edit in the intended mix. A finished asset on disk can still be missing from the video. Use `vibe-edit-final-review` check 9. Preview with `vibe_render_plan` and `includeProposed: true`. Inspect entry, fastest movement, contact, hold and exit over the footage. Keep the chosen edit with `vibe_edit_review`, validate and match its ID to `rendered` in the final job. Inspect those frames again for halos, clipped text and occlusion.
