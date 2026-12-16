---
name: vibe-edit-tutorial
description: Edit screen-recording tutorials and coding walkthroughs in Vibe Edit with speed ramps, active pane framing, and speaker PiP.
---

# Vibe Edit — Tutorial & Walkthrough

1. **Cut spoken mistakes without rushing demos**: use `balanced` pacing; `protected_media` automatically preserves sustained silent demonstrations.
2. **Find dead waits**: run `vibe_detect_screen_activity` to locate static loading/install spans and identify the active screen bounding region.
3. **Speed through waits**: compress long installs/renders at `4x-8x` via `vibe_speed_ramp` while keeping all narration at `1.0x`.
4. **Frame the action & PiP**: punch in on the active code/UI pane (`vibe_reframe_punch_in` using `activeRegion`) and place the presenter in an unobstructed corner (`vibe_compose_pip`).
5. **Verify readability**: grab cropped stills (`vibe_extract_frame`) at every key step to confirm UI labels and code are legible.
