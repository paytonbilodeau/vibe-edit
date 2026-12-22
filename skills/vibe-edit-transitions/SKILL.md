---
name: vibe-edit-transitions
description: Choose and test a transition when the viewer crosses a scene, time or chapter boundary.
---

# Vibe Edit transitions

Keep a direct cut for continuous speech or a change of layout. Compare adjacent frames first. Match the direction of a moving object and keep the viewer's point of attention near the same place. Repair missing action in the cut.

For elapsed time, try a short dissolve. For a chapter break, try a dip. A directional push can follow a deliberate shift between related views. Reserve full-frame wipes for major changes. Let the next shot settle before adding more movement.

Add one `transition` with `vibe_edit_add` at the intended join's source boundary, for example `params: { type: "dissolve", durationSec: 0.35 }`. Validate with `vibe_plan_validate` and preview with `vibe_render_plan` including proposals. Read `skipped` and `notes` for a missing join or shortened overlap.

**Timing example.** A door opens at 12.00 seconds in the source. Trimming 2 seconds earlier in the recording moves the action to 10.00 seconds on the dialogue cut. An earlier dissolve requests 12 frames, but the render can only overlap 6 frames at 30 fps. The door opens at 9.80 seconds in the mix, frame 294 counting from zero. If the dissolve was skipped, the action stays at 10.00 seconds. Anchor the label to the opening in source time, then verify the rendered change on the mix. Avoid subtracting the same overlap twice.

## Before you call it done

Use `vibe-edit-final-review` checks 1, 9 and 11. The transition overlaps sound as well as picture. Recheck downstream cues in mix seconds after that overlap. Check for doubled words, softened attacks, flashes and shifted captions. Keep it with `vibe_edit_review` only if the change reads more clearly than a direct cut.
