<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/vibe-edit-logo-on-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/vibe-edit-logo-on-light.svg" />
    <img alt="Vibe Edit" src="assets/brand/vibe-edit-logo-on-dark.svg" width="380" />
  </picture>
</p>

<p align="center">
  <strong>The free, open-source AI video editor built for the AI subscription you already pay for.</strong><br />
  Word-safe cutting that keeps every ending, automatic best-take and redo removal, cut review before export, camera Log color grading &amp; scopes, audio mastering and phrase leveling, a reviewable edit plan, motion graphics, 3D rendering, 106 MCP tools, and full CLI control locally on your machine.
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#creative-stack-setup">Creative Stack</a> ·
  <a href="#mcp--cli">MCP &amp; CLI</a> ·
  <a href="#editing-skills">32 Skills</a> ·
  <a href="#desktop-app">Desktop app</a> ·
  <a href="docs/API_CONTRACT.md">API Docs</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-0F583D.svg" /></a>
  <a href="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://vibeeditors.com"><img alt="Community: Vibe Editors" src="https://img.shields.io/badge/Community-Vibe%20Editors-252525.svg" /></a>
</p>

<p align="center">
  <img src="assets/readme/studio-hero.png" width="100%" alt="Vibe Edit Studio showing the Review workspace with video player, Before/After flip, safe-zone guides, waveform timeline, and cut list." />
</p>

## Set this up for my AI

Paste this prompt into Claude Code, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Grok, VS Code, Windsurf, or Zed:

```text
Set up https://github.com/paytonbilodeau/vibe-edit for my AI. Check Node.js 20+, Python 3, FFmpeg and ffprobe, build the app, run `vibe-edit doctor`, preview `vibe-edit setup recommended` and run it with --confirm after I agree, connect Vibe Edit's 106-tool MCP server and 32 skills with `vibe-edit connect <my client>`, start Studio on loopback, verify /api/health, and open Try sample project. Ask before installing optional large tools like Blender or sending media to any external provider.
```

Once it is built, `vibe-edit setup-prompt` prints a longer step-by-step version. [Download the desktop app](https://github.com/paytonbilodeau/vibe-edit/releases/latest) or [build from source](#install). The desktop installer ships the Studio, media engine, and all 32 portable skills. Node.js 20+, Python 3, FFmpeg, and ffprobe must be on your PATH.

## What you get

- **Word-safe cutting & automatic best-take picker:** Trims dead air, breaths, stutters, and false starts without clipping word endings. Each cut follows the real sound: decays, stop releases (`/t/`, `/k/`, `/p/`) and soft onsets are measured, sentence ends get room to land, and pauses are cut after padding so even the Tight level keeps every ending. Retakes are grouped, the strongest complete take wins, a reworded redo after a spoken marker removes the whole first attempt, and you can swap takes in 1 click.
- **Cut review, tighten and fit:** `vibe_review_cut` flags joins inside running speech, repeated words across a join, a dropped final line, and tiny kept pieces before export. Tighten the pauses in any range, fit the edit to a target length, find the strongest hook, and find sponsor segments, from Studio's Checks panel, MCP, or the CLI.
- **Broadcast color grading & digital scopes:** True mathematical conversion for 15 camera Log curves (S-Log/2/3, Apple Log, V-Log, C-Log/2/3, N-Log, F-Log/2, LogC3/4, D-Log/M), PQ/HLG HDR tonemapping, 7 curated Look presets, tetrahedral 33^3 `.cube` LUT compiler, shot-to-shot color matching, and live Waveform / RGB Parade / Vectorscope / Histogram scopes.
- **Pro audio mastering & music tools:** 6 mic profiles (`no_mic`, `wireless`, `dynamic`, `shotgun`, `podcast`, `broadcast`), automatic 50/60 Hz hum notch filtering, optional de-click/de-reverb, loudness normalization to target LUFS, cross-correlation audio sync with clock drift, speech-driven music ducking, beat detection, loudness moment audits, and **even levels**: each spoken phrase rides toward one level with gain moves placed in the pauses. Mono dialogue stays mono through every operation.
- **Full video operations & AI eyes:** Labeled contact sheets, cropped frame inspection, paired sound+picture strips, eye-line face detection, punch-ins and aspect reframing (`16:9`, `9:16`, `1:1`, `4:5`), PiP & split-screen, 8 transition styles, speed ramps, J/L split edits, audio-synced active-speaker multicam, burned safe-zone captions, and standalone vertical Shorts extraction.
- **Sources, imports & deliverables:** Project assets (copy, link or reference), link import, watch folders, caption import, web page capture, openly licensed image search with attribution, local narration, and clip fetches from public video pages. See [docs/SOURCES.md](docs/SOURCES.md).
- **Reviewable edit plan & mixes:** Zooms, B-roll, graphics, captions, titles, transitions, speed, music and sound effects live on one timeline of proposed edits pinned to source words. Keep or reject each one, preview before and after, undo and redo, and render the whole plan in one pass. Separate mixes cover 16:9, 9:16 and other cuts. See [docs/EDIT-PLAN.md](docs/EDIT-PLAN.md).
- **Creative Stack setup (2D + 3D):** Checks and installs FFmpeg, Python with a private Python environment, MLX Whisper, faster-whisper, WhisperX, Silero VAD, DeepFilterNet, Demucs, HyperFrames, Remotion, Three.js, Playwright, Blender, OpenCV, MediaPipe, Pillow, ImageMagick, yt-dlp and DaVinci Resolve, and shows which hardware encoders work. Installs are dry runs until you confirm, and each starter renders a 3 second test plate with one command. See [docs/SETUP.md](docs/SETUP.md).
- **Works with any AI (106 MCP tools + full CLI + 32 skills):** Connect Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Grok, VS Code, Windsurf, or Zed in one click, or call every single tool straight from the terminal with `vibe-edit tool <name> '<json>'`.

## How it works

### 1. Drop your footage and pick your defaults

Choose a video or drag it in, or expand **Use a local file path** to edit in place with zero copying. Pick **Tight**, **Balanced**, or **Conservative** pacing, toggle automatic best-take detection and optional isolated filler trimming, and open **Audio & color** to pick your mic profile, Log/HDR grade, Look preset, or custom `.cube` LUT.

<p align="center">
  <img src="assets/readme/studio-submit.png" width="100%" alt="Vibe Edit import, with Choose video, local path and a Field Notes sample project." />
</p>

### 2. Review cuts, swap takes, and audit joins

Scrub up to `3x`, press `\` to flip between Raw and Edit, toggle `9:16` or `16:9` safe-zone guides, search the transcript, or use `Q / W / S` and `-1f / +1f` to refine any cut. Switch to the **Takes** tab to audition alternate takes and swap in one click, or run **Audit joins** to verify every cut boundary against real source audio levels.

Pause anywhere to queue a timestamped note, hold `V` to dictate by voice, or type `/` to insert an editing skill pass. Click **Lock cut & master** to run one clean local mastering and grading pass.

### 3. Circle frame changes, inspect color scopes, and render 2D/3D motion

Draw circles, boxes, arrows, or pins directly on any paused frame so your AI sees the exact spot you want changed. Inspect live frame luma histograms and clipping in **Color Scopes & Look Lab**, browse the 24 live 60 fps templates in **Library & beats**, lock your channel style in **Style Lab**, or render custom HTML/Three.js and Blender 3D ProRes 4444 alpha plates.

<p align="center">
  <img src="assets/readme/studio-library.png" width="100%" alt="Vibe Edit Motion Library showing live 60 fps motion graphic templates with 16:9 and 9:16 previews and Keep/Cut/Note curation." />
</p>

### 4. Export finished video or hand off to your NLE

Export directly from Finish (or via CLI / MCP):
- Final QA-checked **MP4** video
- Transparent **ProRes 4444 alpha** motion graphic & 3D plates
- **FCPXML** (DaVinci Resolve & Final Cut Pro), **OpenTimelineIO (`.otio`)**, and **CMX 3600 EDL (`.edl`)**
- **SRT** and **WebVTT (`.vtt`)** caption tracks (plus burned safe-zone captions)
- Reusable **33^3 `.cube` LUTs** and mastered **48 kHz 24-bit WAV** stems

## Creative Stack Setup

Open **Setup** in Studio or run `vibe-edit doctor` to see every tool with its status, version and what it unlocks. Installs are dry runs until you confirm, a step that needs a password hands you the exact command instead of hanging, and large apps (Blender, Resolve, CUDA) point to their official downloads. Full details: [docs/SETUP.md](docs/SETUP.md).

| Group | Tools |
| --- | --- |
| **Core** | FFmpeg, FFprobe, Python 3, Node.js, the Vibe Edit Python environment, hardware encoders (VideoToolbox, NVENC, Quick Sync, AMF) |
| **Speech and audio** | MLX Whisper, faster-whisper, WhisperX, Silero VAD, DeepFilterNet, Demucs, CUDA, Earshot SFX |
| **Motion and 3D** | HyperFrames, Remotion, Three.js, Playwright, Chrome or Chromium, Blender |
| **Framing and sources** | OpenCV, MediaPipe, Pillow, ImageMagick, yt-dlp, DaVinci Resolve |
| **AI clients** | Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Grok, VS Code, Windsurf, Zed |

```bash
vibe-edit doctor                          # readable report (--json for everything)
vibe-edit setup recommended               # dry run of the core set
vibe-edit setup recommended --confirm     # install it
vibe-edit setup faster-whisper --confirm  # any tool id from the doctor
```

Each starter renders a 3 second ProRes 4444 alpha test plate with one command. Add `--project <id>` to import the plate into a project:

```bash
vibe-edit scaffold threejs --out ./starter-3d --render
vibe-edit scaffold html --out ./starter-graphic --render
vibe-edit scaffold blender --out ./starter-blender --render
vibe-edit scaffold hyperframes --out ./starter-hf --render
vibe-edit scaffold remotion --out ./starter-remotion --render
vibe-edit render-starter ./starter-3d --project <id>
```

## MCP & CLI

Vibe Edit is 100% controllable from both **MCP** (106 tools) and the **CLI** (with `--json` output for scripting and agent workflows):

```bash
# Connect Vibe Edit MCP and its 32 skills to every AI client found on this computer
vibe-edit clients
vibe-edit connect detected --dry-run
vibe-edit connect detected

# Inspect every available MCP tool or call any MCP tool straight from the terminal
vibe-edit tools
vibe-edit tool vibe_status
vibe-edit tool vibe_analyze_color '{"projectId":"<id>","scopes":true,"skin":true}'

# Direct engine commands (zero server needed)
vibe-edit cut raw.mp4 --level tight --out ./cut-out
vibe-edit tool vibe_review_cut '{"projectId":"<id>"}'
vibe-edit audit raw.mp4 --ranges ./cut-out/cut_result.json
vibe-edit master ./cut-out/cut.mp4 --mic podcast --target -16 --out master.mp4
vibe-edit grade master.mp4 --level custom --preset warm_editorial --out graded.mp4
vibe-edit tool vibe_even_levels '{"projectId":"<id>"}'
vibe-edit duck graded.mp4 bed.wav --depth -18 --out mixed.mp4
vibe-edit punch-in mixed.mp4 --aspect 9:16 --zoom 1.12 --out short.mp4
vibe-edit clips graded.mp4 --count 3 --aspect 9:16 --cut ./cut-out/cut_result.json --out-dir ./shorts
vibe-edit render-html ./starter-3d/scene.html --duration 4 --out plate.mov
vibe-edit render-blender --script ./starter-blender/scene.py --end-frame 90 --alpha --out 3d.mov
```

### One library, live in Studio

Studio, the desktop app, the CLI and every connected AI use one library folder:

- macOS: `~/Library/Application Support/Vibe Edit`
- Windows: `%LOCALAPPDATA%\Vibe Edit`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/vibe-edit`

Set `VIBE_EDIT_HOME` to use another folder. A running server writes `server.json` in the library, and the CLI and MCP clients attach to it (`VIBE_EDIT_URL` first, then `server.json`, then `127.0.0.1:4173`). Edits made by any AI show up in the open Studio or desktop app within a second or two. When no server is running, the MCP server starts one in the background for the same library. Ask your AI to call `vibe_open_studio` to watch along.

Each bundled skill is also an MCP prompt, so clients with slash prompts can run a playbook directly.

```bash
vibe-edit migrate --from ./.vibe-edit   # bring projects from an older per-folder library (--copy keeps the old one)
vibe-edit diagnose                      # problem report zip: versions, tools, recent errors; no media or transcripts
```

## Install

### Option 1: One-line terminal install

macOS / Linux (requires Git, Node.js 20+, Python 3, and FFmpeg):

```bash
curl -fsSL https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.ps1 | iex
```

Then run `vibe-edit` to open Studio at `http://127.0.0.1:4173`, or `vibe-edit doctor` to inspect your Creative Stack.

### Option 2: Build from source

```bash
git clone https://github.com/paytonbilodeau/vibe-edit.git
cd vibe-edit
npm install
npm run build
npm start
```

## Desktop app

[Download the latest desktop build](https://github.com/paytonbilodeau/vibe-edit/releases/latest). Install Node.js 20+, Python 3, FFmpeg, and ffprobe first. The Mac builds use an ad hoc signature for integrity and have no Apple Developer ID or notarization, so macOS may ask for verification.

`apps/desktop/` wraps Vibe Edit Studio in a lightweight **Tauri 2** desktop shell (`Vibe Edit.app`) with native macOS titlebar integration, native shortcuts, zero-copy drag-and-drop, bundled skills, and automatic local server startup:

```bash
npm run build
npm --prefix apps/desktop install
npm --prefix apps/desktop run build
```

Tagged releases (`v*`) build installers for macOS (`.dmg`), Windows (`.exe` / `.msi`), and Linux (`.deb`) via `.github/workflows/desktop-release.yml`.

## Editing skills

Vibe Edit ships **32 portable Markdown skills** in [`skills/`](skills/README.md). Install them to every AI client at once with `vibe-edit install-skills all`, load any skill via MCP (`vibe_get_skill`), or type `/` in Studio's feedback bar:

- **Core workflows:** `vibe-edit`, `vibe-edit-dialogue-pass`, `vibe-edit-tighten-pauses`, `vibe-edit-final-review`, `vibe-edit-audio-cleanup`, `vibe-edit-even-levels`, `vibe-edit-color-grade`, `vibe-edit-feedback`, `vibe-edit-style-lock`, `vibe-edit-reverse-style`
- **Finishing & ops:** `vibe-edit-punch-in`, `vibe-edit-captions`, `vibe-edit-music-duck`, `vibe-edit-b-roll-pip`, `vibe-edit-transitions`, `vibe-edit-split-edits`, `vibe-edit-speed-waits`, `vibe-edit-multicam`, `vibe-edit-clips`, `vibe-edit-hook-fit`, `vibe-edit-sponsor-segue`
- **Formats & genres:** `vibe-edit-talking-head`, `vibe-edit-short`, `vibe-edit-podcast`, `vibe-edit-tutorial`, `vibe-edit-product-demo`, `vibe-edit-commentary`, `vibe-edit-vlog`, `vibe-edit-video-essay`, `vibe-edit-highlight-reel`
- **Creative Stack & 3D:** `vibe-edit-creative-stack`, `vibe-edit-motion-3d`

[Browse all 32 skills ->](skills/README.md)

## Companion free tools

Pair Vibe Edit with two other free open-source tools built for the same local AI workflow:

- [**Vibe Feedback**](https://github.com/paytonbilodeau/vibe-feedback) ([open live Claude Artifact](https://claude.ai/artifact/Lz9Db9n4xAwXoZ7UF7V39a)): zero-install browser video review tool to watch cuts up to `3x`, circle frame changes, hold `V` to dictate notes, compare `v1` vs `v2`, and copy revision briefs.
- [**Vibe Package**](https://github.com/paytonbilodeau/vibe-package) ([open live Claude Artifact](https://claude.ai/artifact/98WuK2yd9jo1yGYh1XohER)): YouTube thumbnail and packaging studio with pixel-accurate feeds, multi-expert scoring, circle-to-feedback, and an MCP server.

## "Wait, what are you selling me?"

Nothing here. Vibe Edit is free and MIT-licensed.

AI video editing is my favorite real-world use case of AI because editing raw footage is slow and repetitive, and the point of building this was to make a simpler, faster, local-first editor that works with the AI plans people already pay for instead of stacking another monthly credit bill on top. If you want to customize it or take it in a different direction, the entire codebase is right here.

P.S. If you ever want my private custom motion styles and full step-by-step AI video editing training, you can check out [vibeeditors.com](https://vibeeditors.com). Completely optional, and Vibe Edit works 100% on its own without it.

## Privacy & local-first

- **Local storage.** Projects live in one library folder on your computer (see [One library, live in Studio](#one-library-live-in-studio)), shared by Studio, the desktop app, the CLI and MCP. AI requests can send transcripts, notes, and other context to your selected provider.
- **Zero telemetry.** Vibe Edit does not collect analytics, usage metrics, or error telemetry.
- **No silent API spending.** Optional BYO Auphonic or cloud GPU offload ([docs/COMPUTE-OFFLOAD.md](docs/COMPUTE-OFFLOAD.md)) only runs if you explicitly configure and choose it.

## Documentation, License & Trademarks

- [Local HTTP, WebSocket, CLI & MCP Contract](docs/API_CONTRACT.md)
- [Audio DSP & Auto-Log Color Recipes](docs/AUDIO-COLOR-RECIPES.md)
- [Edit Plan and Mixes](docs/EDIT-PLAN.md) · [Sources and Deliverables](docs/SOURCES.md) · [Setup](docs/SETUP.md)
- [Optional Cloud Offload Tips](docs/COMPUTE-OFFLOAD.md)
- [Upstream Open-Source Engine Radar](docs/UPSTREAM-RADAR.md)
- [Contributing](CONTRIBUTING.md) · [Third-Party Notices](NOTICE.md) · [Trademarks and Forks](TRADEMARK.md) · [MIT License](LICENSE)
