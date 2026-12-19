---
name: vibe-edit-motion-3d
description: Build and preview transparent motion graphics in HTML, Three.js or Blender for an edit.
---

# Vibe Edit: HTML, Three.js and Blender 3D Graphics

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

Each graphic shows an action or relationship that helps the exact spoken point, settles fully before the next change, and gives way to the speaker when it has done its job. Every number on screen was said or sourced.

1. **HTML / CSS / Canvas / Three.js overlays**:
   - Write a self-contained HTML file that exposes `window.vibeSeek(seconds)` to set exact animation state at time `seconds` (zero wall-clock `setInterval` or `Date.now()` drift).
   - Scaffold a starter with `vibe-edit scaffold threejs --out ./gfx` (or `html`).
   - **Check layout before rendering**: call `vibe_render_html_graphic` with `previewOnly: true` (and `overSec` at the target timeline second) to verify overflow, viewport clipping, missing fonts, JS errors, and placement over the real footage in seconds.
   - Once the preview is clean, render deterministically to transparent ProRes 4444 alpha `.mov` (or MP4) using `vibe_render_html_graphic` (or `vibe-edit render-html scene.html --duration 3.0 --fps 30 --out plate.mov`).
2. **Blender 3D scenes**:
   - Scaffold a starter script with `vibe-edit scaffold blender --out ./scene3d`.
   - Render headlessly via `vibe_render_blender_scene` (or `vibe-edit render-blender --script scene.py --end-frame 90 --fps 30 --alpha --out plate.mov`).
3. **Inspect every graphic**: if images are supported, check the HTML preview strip before compositing. Ask the creator to check any unseen plates in the rendered mix preview. Place the plate on a mix as a `graphic` edit (`vibe_edit_add`), so the final render checks it with the rest of the video.

## Before you call it done

Run `vibe-edit-final-review`, line 9 (motion and graphics) at least, on the final file.
