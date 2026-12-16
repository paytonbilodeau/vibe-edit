---
name: vibe-edit-creative-stack
description: Set up and verify a complete local AI video editing stack for Vibe Edit (FFmpeg, Python, Whisper, DeepFilterNet3, Remotion, HyperFrames, Three.js, Blender, Playwright, OpenCV, yt-dlp, DaVinci Resolve, and MCP/skills).
---

# Vibe Edit — Creative Stack Setup

Give your AI every local superpower needed for studio-grade editing:
1. **Run diagnostics**: call `vibe_setup_check` (or `vibe-edit doctor --json`) to see installed vs missing tools across Core, Speech/Audio, Motion/3D, and Pro Media.
2. **Install missing free tools**: call `vibe_setup_install` (safe fixed non-sudo installers) for `ffmpeg`, `whisper`, `silero-vad`, `hyperframes`, `remotion`, `threejs`, `playwright`, `chromium`, `blender`, `opencv`, `pillow`, or `yt-dlp`. Always ask the user before installing large desktop apps like Blender.
3. **Scaffold ready-to-render starters**: run `python3 -m engine.setup_tools scaffold <html|threejs|blender|hyperframes|remotion> --out <dir>`.
4. **Connect MCP & skills**: run `vibe-edit connect-mcp <agent>` and `vibe-edit install-skills <agent>`, then verify with `vibe_status`.
