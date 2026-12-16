---
name: vibe-edit-motion-3d
description: Build and render deterministic HTML/CSS/JS, Three.js WebGL, and headless Blender 3D motion graphics with ProRes 4444 alpha transparency in Vibe Edit.
---

# Vibe Edit — HTML, Three.js & Blender 3D Graphics

1. **HTML / CSS / Canvas / Three.js overlays**:
   - Write a self-contained HTML file that exposes `window.vibeSeek(seconds)` to set exact animation state at time `seconds` (zero wall-clock `setInterval` or `Date.now()` drift).
   - Scaffold a starter with `python3 -m engine.setup_tools scaffold threejs --out ./gfx` (or `html`).
   - **Check layout before rendering**: call `vibe_render_html_graphic` with `previewOnly: true` (and `overSec` at the target timeline second) to verify overflow, viewport clipping, missing fonts, JS errors, and placement over the real footage in seconds.
   - Once the preview is clean, render deterministically to transparent ProRes 4444 alpha `.mov` (or MP4) using `vibe_render_html_graphic` (or `vibe-edit render-html scene.html --duration 3.0 --fps 30 --out plate.mov`).
2. **Blender 3D scenes**:
   - Scaffold a starter script with `python3 -m engine.setup_tools scaffold blender --out ./scene3d`.
   - Render headlessly via `vibe_render_blender_scene` (or `vibe-edit render-blender --script scene.py --end-frame 90 --fps 30 --alpha --out plate.mov`).
3. **Inspect every graphic**: inspect the layout preview contact strip (or call `vibe_contact_sheet` on the rendered plate) before compositing or exporting NLE handoff plates.
