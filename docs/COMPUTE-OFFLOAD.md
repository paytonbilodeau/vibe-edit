# Free Local Compute First (And Optional Cloud Offload Tips)

**Vibe Edit is 100% free and runs completely on your own computer by default.** You never need a cloud subscription, API credits, or a GPU server to cut talking-head footage, run 4-mic local audio mastering, apply color grades, or render crisp motion graphics.

## Why Local First Wins for Most Creators
- **Zero upload wait**: Raw 4K ProRes or H.265 files stay right on your SSD.
- **Zero per-minute render tax**: FFmpeg hardware acceleration (`h264_videotoolbox` on Apple Silicon, `h264_nvenc` on NVIDIA, `h264_vaapi` on Linux) cuts and masters 10-minute videos in seconds.
- **Hybrid GPU Slice Rendering**: Instead of sending clean A-roll through a browser renderer, Vibe Edit renders only the seconds that actually contain motion graphics and stitches them into the locked video via single-pass FFmpeg.
- **Pro tip on local disk speed**: Keep your active `.vibe-edit/` workspace **outside** OneDrive, Dropbox, or iCloud-synced Desktop/Documents folders. Cloud sync daemons lock temporary `.mp4` chunks mid-render and can stall FFmpeg.

## Optional Offload Options (When You Want Multi-Video Speed)

If you render heavy 4K multi-layer motion videos all day or have an older laptop, you can optionally point your own AI CLI or render scripts at external compute on your own account:

1. **Modal (`modal.com`) — Serverless Burst Rendering**
   - Great when you want parallel browser/FFmpeg containers that spin up in seconds and shut down to `$0` when idle.
   - Modal offers a generous monthly free tier for individual developers, making occasional heavy 4K motion renders effectively free.
2. **Hetzner / Cheap Dedicated VPS**
   - A modest Linux box with NVMe storage lets you offload long batch renders or overnight multi-video pipelines without heating up your laptop.
3. **Cloud Devboxes (e.g., Boat.dev / Codespaces / Neoclouds)**
   - Useful when you want an always-on headless environment with Node, Python, FFmpeg, and Chromium preinstalled that your AI CLI can drive remotely.

Vibe Edit ships with zero vendor lock-in: everything runs locally out of the box, and every render command is transparent plain Python + FFmpeg + Node so you can move any step to your own server whenever you want.
