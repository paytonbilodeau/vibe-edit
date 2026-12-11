<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/vibe-edit-logo-on-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/vibe-edit-logo-on-light.svg" />
    <img alt="Vibe Edit" src="assets/brand/vibe-edit-logo-on-dark.svg" width="440" />
  </picture>
</p>

<p align="center">
  <strong>Free, open-source AI video editor built for the AI subscription you already pay for.</strong><br />
  3-tab guided cutting · Free local 4-mic audio mastering · Auto-Log color grading · Circle-to-feedback · Live motion graphics library · Portable style locking.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-0F583D.svg" /></a>
  <a href="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://claude.ai/artifact/Lz9Db9n4xAwXoZ7UF7V39a"><img alt="Open Vibe Edit Feedback in Claude" src="https://img.shields.io/badge/Claude%20Artifact-Open%20Vibe%20Edit%20Feedback-3F7F5E.svg" /></a>
  <a href="https://vibeeditors.com"><img alt="Vibe Editors" src="https://img.shields.io/badge/Community-Vibe%20Editors-252525.svg" /></a>
</p>

---

## Why Vibe Edit Exists

Most AI video editors lock you into per-minute credit bills, ship 300-button cluttered timelines, or break lip-sync with sloppy multi-pass cuts.

**Vibe Edit** runs **100% locally on your own machine** and plugs directly into **Claude Code, Codex, Antigravity, Cursor, OpenCode, or Grok Build** via a lean 18-tool MCP server and portable skills. Zero per-minute fees. Zero extra API bills.

### Paste This One Line Into Your AI Agent to Set Up

```text
Clone https://github.com/paytonbilodeau/vibe-edit, install dependencies, build Vibe Edit, connect the vibe-edit MCP server to my AI client, and launch Vibe Edit Studio in my browser.
```

Or run it yourself in three commands:

```bash
git clone https://github.com/paytonbilodeau/vibe-edit.git
cd vibe-edit
npm install && npm run build && npm start
```

Open `http://127.0.0.1:4173` (or build the standalone native desktop app `Vibe Edit.app` via Tauri 2 below).

---

## Three Simple Tabs. Zero Timeline Clutter.

### Tab 1: Submit (First Cut)
Drop your raw talking-head or tutorial clip (or click **Try sample project** to test the entire 3-tab workflow with zero footage) and pick four clear controls:
1. **Cut Level**: `Conservative` (natural breaths, cuts dead air & mistakes), `Balanced` (clean YouTube pacing), or `Tight` (fast short-form).
2. **Microphone Profile**: `No Mic` (phone/laptop), `Wireless / Lav`, `Dynamic` (SM7B / MV7), or `Shotgun / Boom`.
3. **Color Grade**: `Off`, `Light`, `Normal`, or `Heavy` (plus optional `.cube` LUT) with automatic Log detection (`S-Log3`, `Apple Log`, `D-Log M`, `V-Log`, `C-Log`).
4. **Aspect Ratio & Spoken Markers**: `16:9`, `9:16`, or `1:1`, plus automatic handling for `"cut cut"`, `"full stop restart"`, and `"command ... command"`.

Vibe Edit detects speech relative to your clip's actual room-tone floor, tightens word boundaries cleanly, flags loud breaths without clipping fricatives, and assembles `v1` in a **single-pass FFmpeg graph** so audio stays frame-locked from start to finish.

### Tab 2: Review First Cut (Lock + Master)
- Scrub at `1x`, `1.5x`, `2x`, or `3x` speed, press `\` to flip instantly between raw and edited at the exact spoken moment, toggle non-destructive `9:16` / `16:9` safe-zone framing guides, or open synchronized side-by-side compare.
- Flip between **Cut audit** (`Q / W / S`, `"Put back"`, and `-1f / +1f` frame-accurate In/Out edge nudging) and **Transcript** (search any spoken phrase and click any word to jump directly to that frame).
- Pause anywhere to auto-stamp the exact timecode and spoken quote, **hold `V` to dictate** notes by voice, press `?` for keyboard shortcuts, or type `/` to insert quick editing skills (`/dialogue-pass`, `/punch-in`, `/add-captions`, `/clips`, `/music-under-speech`, `/color-match`, `/b-roll`).
- When the A-cut feels right, click **Lock Cut & Master**. Vibe Edit runs **one deterministic pass** of:
  - **Free Local 4-Mic Audio Mastering** (Auphonic-class architecture: `-6 dB` headroom + pre-denoise high-pass filter -> adaptive DeepFilterNet3 neural denoise with automatic FFmpeg `arnndn`/`afftdn` fallback -> mic-matched EQ, compression, and de-ess -> two-pass fixed linear gain + lookahead true-peak limiter -> `-16.0 LUFS`, `<= -1.5 dBTP`, post-master SNR telemetry, mono `48 kHz`). Optional BYO Auphonic toggle supported.
  - **Auto-Log 3-Tier Color Grading**.

### Tab 3: Motion Graphics, Circle-to-Feedback & Style Locking
- **Circle directly on the paused video frame** (freehand draw, circle, box, arrow, or pin). Vibe Edit saves the annotated PNG + normalized `[0..1]` coordinates and hands them directly to your AI agent.
- **24 Live 60 fps Motion Graphics Templates** in `library/`: browse live interactive previews, curate (`Keep` / `Cut`), and isolate per-beat re-renders via Hybrid GPU Slice Rendering (only animating the seconds that actually need graphics).
- **Style Lab, Reverse Any Video Style & Shareable `.vibe-kit.json`**: customize palette, typography, card geometry, and pacing limits, reverse-engineer structural style tokens from any reference video for free via `skills/vibe-edit-reverse-style/SKILL.md`, export or import shareable `.vibe-kit.json` bundles (style + curated templates + permanent rules), and lock a portable `SKILL.md` + `style-tokens.json` usable across Claude, Codex, Antigravity, Cursor, or any future project.
- **Bike Method Learning Pass**: turn any feedback note (`what failed` / `why it hurts` / `permanent rule`) into a dated rule saved in `.vibe-edit/rules.md` so your editor stops repeating the same mistake.
- **Exports & 1-Click Downloads**: Final H.264/HEVC MP4, transparent **ProRes 4444 alpha motion plates**, **FCPXML** (Final Cut Pro / DaVinci Resolve), **OpenTimelineIO (`.otio`)**, **SRT & WebVTT (`.vtt`)** captions, and separate mastered **48 kHz 24-bit WAV** audio stems, listed directly in Tab 3 with 1-click download and path copy.

---

## Companion Claude Artifact: **Vibe Edit Feedback**

Want ultra-clean timestamped + circled video feedback right inside **Claude Web**, **Claude Explore**, or **Claude Desktop ("Install as App")** without installing anything locally?

- **Open live in Claude**: **[https://claude.ai/artifact/Lz9Db9n4xAwXoZ7UF7V39a](https://claude.ai/artifact/Lz9Db9n4xAwXoZ7UF7V39a)**
- **Run offline in any browser**: download [`artifacts/vibe-edit-feedback/index.html`](artifacts/vibe-edit-feedback/index.html) (single self-contained zero-CDN file) and double-click it.
- **Source & publish guide**: [`artifacts/vibe-edit-feedback/VibeEditFeedback.jsx`](artifacts/vibe-edit-feedback/VibeEditFeedback.jsx) and [`artifacts/vibe-edit-feedback/EXPLORE-PUBLISH-GUIDE.md`](artifacts/vibe-edit-feedback/EXPLORE-PUBLISH-GUIDE.md).

What it includes (100% browser-local, sandbox-safe):
- Drop any local video + optional `v2` clip for **draggable Wipe Curtain**, side-by-side, or instant `\` Before/After comparison.
- `1x / 1.5x / 2x / 3x` playback, frame-step shortcuts (`[` / `]`), `I` / `O` range marking, `9:16` / `16:9` safe-zone guides, hover preview tooltips on timeline pins, and automatic timestamp capture on pause.
- Optional SRT/transcript paste to auto-quote the spoken line at the exact frame, plus **Hold `V` voice dictation**, 1-click quick critique chips, open/resolved tracking, and review JSON import/export.
- Draw circles, boxes, arrows, or pins directly over the paused video (auto-hiding cleanly during playback) and export composite annotated PNGs.
- Bike Method permanent rule toggle + 1-click **AI Editor / Human Editor** mode toggle to copy either a structured AI Revision Prompt + Learning Pass or clean Human Editor revision notes.

---

## Standalone Desktop App (`Vibe Edit.app`)

Prefer a native desktop icon instead of a browser tab? `apps/desktop/` wraps Vibe Edit Studio in a lightweight **Tauri 2** shell using the official Vibe Edit app icon and boots the local server automatically on launch:

```bash
npm run build
npm --prefix apps/desktop install
npm --prefix apps/desktop run build
```

Tagged releases (`v*`) build signed/packaged installers via `.github/workflows/desktop-release.yml` for macOS (Apple Silicon & Intel `.dmg`), Windows (`.exe` / `.msi`), and Linux (`.deb`).

---

## Set Up My Free Editing Tools (Any AI Subscription)

Click **Setup** inside the top bar of Vibe Edit Studio to inspect and connect your local toolchain in one click:
- **Core Local Engines**: `ffmpeg` / `ffprobe`, `python3`, `node`, `deep-filter` (optional Rust DeepFilterNet3 denoiser), `whisper` / `faster-whisper` (optional local word-level transcription), `hyperframes` (Apache-2.0), and `remotion` (optional).
- **1-Click MCP Wiring**: Automatically detects and configures **Claude Code**, **Claude Desktop**, **Codex**, **Antigravity**, **Cursor**, and **Grok Build** (always backing up existing config files before writing).
- **8 Portable Open-Source Skills Included**: Copy any skill in [`skills/`](skills/) (`vibe-edit`, `vibe-edit-style-lock`, `vibe-edit-feedback`, `vibe-edit-reverse-style`, `vibe-edit-clips`, `vibe-edit-music-duck`, `vibe-edit-punch-in`, `vibe-edit-captions`) straight into any agent's skills directory.

---

## Architecture

```text
vibe-edit/
├── apps/
│   ├── web/                       # 3-Tab Vibe Edit Studio UI (React + Vite + Tailwind, dark & light)
│   └── desktop/                   # Tauri 2 native desktop wrapper (macOS / Windows / Linux)
├── artifacts/
│   └── vibe-edit-feedback/        # Standalone Claude Artifact & Explore feedback app (.jsx + guide)
├── packages/
│   ├── shared/                    # Shared TypeScript contracts (ProjectState, FeedbackNote, StyleTokens)
│   ├── server/                    # Local Hono HTTP/WS studio server, byte-range media, CLI & agent runner
│   └── mcp/                       # Lean 18-tool MCP server + 1-click multi-AI auto-configurator
├── engine/                        # Local Python + FFmpeg media engine (cut, 4-mic DSP, color, motion, QA, NLE)
├── library/                       # 24 live 60 fps motion templates + 2 clean MIT starter styles
├── skills/                        # Portable cross-AI editing, style-locking & feedback SKILL.md files
├── scripts/                       # Real FFmpeg E2E smoke test, privacy guard & weekly upstream radar
└── docs/                          # API contract, DSP/color recipes, compute tips & weekly upstream radar
```

---

## Compute, Licenses & Community

- **Compute**: 100% free local processing by default. Want burst speed for heavy 4K motion batches? See [`docs/COMPUTE-OFFLOAD.md`](docs/COMPUTE-OFFLOAD.md) for optional user-owned Modal, Hetzner VPS, or cloud devbox tips.
- **Audio & Color Technical Details**: See [`docs/AUDIO-COLOR-RECIPES.md`](docs/AUDIO-COLOR-RECIPES.md).
- **Weekly Ecosystem Updates**: Automated CI-gated tracking of open-source motion, audio, and transcription engines (HyperFrames, Earshot, DeepFilterNet, faster-whisper) lives in [`docs/UPSTREAM-RADAR.md`](docs/UPSTREAM-RADAR.md).
- **Licenses (Read [`NOTICE.md`](NOTICE.md))**:
  - **Vibe Edit core**: MIT License (`LICENSE`).
  - **HyperFrames**: Apache-2.0.
  - **Remotion (optional engine)**: Supported as an optional local motion renderer; subject to Remotion's Company License terms for larger organizations (see `NOTICE.md`).
  - **External proprietary editors (e.g., Tesseract)**: Not bundled, wrapped, or included in Vibe Edit. Users who want to evaluate third-party proprietary tools may install them independently under those vendors' own terms.
- **Want Payton's Private Signature Styles & Full Video Editing Training?** Vibe Edit is and stays free and open source. If you want Payton's private custom motion styles, Resolve finishing presets, and full step-by-step Vibe Editors curriculum, check out **[vibeeditors.com](https://vibeeditors.com)**.
