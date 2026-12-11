<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/vibe-edit-logo-on-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/vibe-edit-logo-on-light.svg" />
    <img alt="Vibe Edit" src="assets/brand/vibe-edit-logo-on-dark.svg" width="380" />
  </picture>
</p>

<p align="center">
  <strong>The free, open-source AI video editor built for the AI subscription you already pay for.</strong><br />
  Cut dead air and retakes, clean up dialogue, grade color, circle frame changes, and render motion graphics locally on your machine.
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#editing-skills">Skills</a> ·
  <a href="#desktop-app">Desktop app</a> ·
  <a href="https://github.com/paytonbilodeau/vibe-feedback">Vibe Feedback</a> ·
  <a href="https://github.com/paytonbilodeau/vibe-package">Vibe Package</a> ·
  <a href="docs/API_CONTRACT.md">Docs</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-0F583D.svg" /></a>
  <a href="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://vibeeditors.com"><img alt="Community: Vibe Editors" src="https://img.shields.io/badge/Community-Vibe%20Editors-252525.svg" /></a>
</p>

<p align="center">
  <img src="assets/readme/studio-hero.png" width="100%" alt="Vibe Edit Studio showing the Review and Lock Cut workspace with video player, Before/After flip, safe-zone guides, waveform timeline, and Cut Audit panel." />
</p>

> "Cut the dead air, keep the laugh, clean up my shotgun mic to -16 LUFS, and bring up the stat card right when I say 'three times faster.'"

Video editing is tedious, and most AI video editors either charge per-minute credit bills on top of the AI plans you already pay for, bury you in 300 timeline buttons, or break lip-sync with sloppy cuts.

**Vibe Edit** runs 100% locally on your own computer and plugs straight into **Claude Code, Codex, Antigravity, Cursor, OpenCode, or Grok Build** through a clean 18-tool MCP server and portable Markdown skills. Your original footage stays untouched, and your AI handles the repetitive work so you can spend your time on the idea, the hook, and the story.

## What you get

- **Your existing AI subscriptions.** Vibe Edit does not resell tokens or ask for extra API keys. It drives the AI tools you already pay for.
- **Three clear tabs instead of a cluttered timeline.** Submit & First Cut, Review & Lock Cut, and Motion & Style. Whether you are a total beginner or a seasoned editor, you always know what happens next.
- **Original footage stays untouched.** Every version is immutable and non-destructive. Press `\` to flip instantly between raw footage and your cut at the exact same spoken word, or nudge any cut edge by `-1f / +1f`.
- **Broadcast-ready local audio and color for free.** Pick your mic (`No Mic`, `Wireless`, `Dynamic`, or `Shotgun`) and Vibe Edit runs a single local mastering pass (pre-denoise high-pass filter, adaptive neural/FFmpeg denoise, mic EQ, fixed linear gain, lookahead limiter to `-16.0 LUFS`) plus automatic Log-to-Rec.709 color grading.
- **Live 60 fps motion graphics and reusable styles.** Browse 24 live templates, draw circles or arrows directly on a paused frame to ask for changes, extract structural style tokens from reference clips, and export a reusable `SKILL.md` or `.vibe-kit.json`.
- **Zero telemetry.** Your clips, transcripts, edits, and renders stay on your hard drive, and Vibe Edit sends zero usage analytics anywhere.
- **MIT open source.** Read the code, customize your skills, or fork it under your own branding (see [TRADEMARK.md](TRADEMARK.md)).

## How it works

### 1. Drop your footage and pick your defaults

Drop in a talking-head video, tutorial, or screen recording (or click **Try sample project** to test the full workflow with zero footage). Pick your microphone type, cut tightness (`Tight`, `Balanced`, or `Conservative`), and color grade (`Off`, `Light`, `Normal`, or `Heavy` with auto-Log detection).

<p align="center">
  <img src="assets/readme/studio-submit.png" width="100%" alt="Vibe Edit Tab 1 Submit and First Cut showing the video dropzone, Try sample project button, 4 microphone cards, cut level choices, and auto-Log color grade." />
</p>

Vibe Edit measures your clip's actual room-tone floor, removes dead air and spoken retake markers (`"cut cut"`, `"full stop restart"`, `"command ... command"`), protects consonant tails so words never clip, and renders `v1` in a single FFmpeg pass so audio stays locked to video.

### 2. Review at up to 3x and lock the cut

Scrub at `1x`, `1.5x`, `2x`, or `3x`, press `\` to flip instantly between Before (Raw) and After (Edit), toggle `9:16` or `16:9` safe-zone guides, search the word-level transcript to jump straight to any line, or use `Q / W / S` and `-1f / +1f` inside **Cut audit** to restore or trim any cut.

Pause anywhere to queue a timestamped note, hold `V` to dictate by voice, or type `/` to insert a quick editing skill. When the cut feels right, click **Lock Cut & Master Audio + Color** to run one clean local mastering and grading pass.

### 3. Circle frame changes, browse motion templates, and lock your style

Once the cut is locked, draw circles, boxes, arrows, or pins directly on any paused frame so your AI sees the exact spot you want changed. Browse the 24 live 60 fps templates in **Library & beats**, keep what fits your channel, and save your palette, fonts, and pacing rules in **Style Lab** so every future video matches your taste.

<p align="center">
  <img src="assets/readme/studio-library.png" width="100%" alt="Vibe Edit Tab 3 Motion and Style showing live 60 fps motion graphic templates with 16:9 and 9:16 previews and Keep/Cut/Note curation." />
</p>

Turn any recurring feedback note into a dated permanent rule (what failed, why it hurt the viewer, and the permanent rule) saved in `.vibe-edit/rules.md` so your AI stops making the same mistake twice.

### 4. Export finished video or hand off to your NLE

Export directly from Tab 3 and download in one click:
- Final **MP4** video
- Transparent **ProRes 4444 alpha** motion graphic plates
- **FCPXML** (DaVinci Resolve and Final Cut Pro) and **OpenTimelineIO (`.otio`)**
- **SRT** and **WebVTT (`.vtt`)** caption tracks
- Separate mastered **48 kHz 24-bit WAV** audio stems

## Install

### Option 1: Paste one line into your AI coding agent

Copy this into Claude Code, Codex, Antigravity, Cursor, OpenCode, or Grok Build:

```text
Clone https://github.com/paytonbilodeau/vibe-edit, install dependencies, build Vibe Edit, connect the vibe-edit MCP server to my AI client, and start Vibe Edit Studio in my browser.
```

### Option 2: One-line terminal install

macOS / Linux (requires Git, Node.js 20+, Python 3, and FFmpeg):

```bash
curl -fsSL https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.ps1 | iex
```

Then run `vibe-edit` to open Studio at `http://127.0.0.1:4173`, or `vibe-edit doctor` to check your local tools.

### Option 3: Build from source

```bash
git clone https://github.com/paytonbilodeau/vibe-edit.git
cd vibe-edit
npm install
npm run build
npm start
```

### Connect your AI client in one click

Click **Set Up Free Tools** in the top bar of Vibe Edit Studio (or run `vibe-edit connect-mcp <claude|claude-desktop|codex|antigravity|cursor|opencode>`). Vibe Edit backs up your existing config file (`.bak`) before adding its 18-tool local MCP server.

## Desktop app

Prefer a native desktop app instead of a browser tab? `apps/desktop/` wraps Vibe Edit Studio in a lightweight **Tauri 2** desktop shell (`Vibe Edit.app`) with native macOS titlebar integration, native `Cmd+C/V/Z` shortcuts, zero-copy video drag-and-drop, and automatic local server startup:

```bash
npm run build
npm --prefix apps/desktop install
npm --prefix apps/desktop run build
```

Tagged releases (`v*`) build installers for macOS (`.dmg`), Windows (`.exe` / `.msi`), and Linux (`.deb`) via `.github/workflows/desktop-release.yml`.

## Editing skills

Type `/` in the feedback box or copy any portable Markdown skill from [`skills/`](skills/README.md) straight into your AI client:

| Skill | What it does |
| --- | --- |
| [`vibe-edit`](skills/vibe-edit/SKILL.md) | Full 3-stage edit pipeline from raw clip to mastered export |
| [`vibe-edit-feedback`](skills/vibe-edit-feedback/SKILL.md) | Applies timestamped notes, circled frame PNGs, and permanent rules |
| [`vibe-edit-punch-in`](skills/vibe-edit-punch-in/SKILL.md) | Smooth 1.0x to 1.12x framing punch-ins on jump cuts and key lines |
| [`vibe-edit-captions`](skills/vibe-edit-captions/SKILL.md) | Safe-zone verified `.srt`, `.vtt`, and styled captions |
| [`vibe-edit-music-duck`](skills/vibe-edit-music-duck/SKILL.md) | Clean FFmpeg sidechain ducking for music beds under speech |
| [`vibe-edit-clips`](skills/vibe-edit-clips/SKILL.md) | Pulls 15 to 60s vertical 9:16 shorts from a locked long-form cut |
| [`vibe-edit-style-lock`](skills/vibe-edit-style-lock/SKILL.md) | Locks palette, typography, card style, and pacing into a portable `SKILL.md` |
| [`vibe-edit-reverse-style`](skills/vibe-edit-reverse-style/SKILL.md) | Extracts original structural design tokens from reference clips |

[Browse all skills ->](skills/README.md)

## Companion free tools

Vibe Edit is the full local AI video editor. Pair it with the two other free open-source tools built for the same AI workflow:

- [**Vibe Feedback**](https://github.com/paytonbilodeau/vibe-feedback) ([open live Claude Artifact](https://claude.ai/artifact/Lz9Db9n4xAwXoZ7UF7V39a)): zero-install browser video review tool and cross-AI skill to watch cuts up to `3x`, circle issues on the frame, hold `V` to dictate notes, compare `v1` vs `v2` with a wipe slider, and copy a revision brief for either an **AI Editor** or a **Human Editor**.
- [**Vibe Package**](https://github.com/paytonbilodeau/vibe-package) ([open live Claude Artifact](https://claude.ai/artifact/98WuK2yd9jo1yGYh1XohER)): YouTube thumbnail and packaging studio with pixel-accurate 2026 YouTube feeds, visual diagnostic lenses, BENS+IS and multi-expert scoring, video-context truth checks, circle-to-feedback, and a 9-tool MCP server.

## "Wait, what are you selling me?"

Nothing here. Vibe Edit is free and MIT-licensed.

AI video editing is my favorite real-world use case of AI because editing raw footage is slow and repetitive, and the point of building this was to make a simpler, faster, local-first editor that works with the AI plans people already pay for instead of stacking another monthly credit bill on top. If you want to customize it or take it in a different direction, the entire codebase is right here.

P.S. If you ever want my private custom motion styles and full step-by-step AI video editing training, you can check out [vibeeditors.com](https://vibeeditors.com). Completely optional, and Vibe Edit works 100% on its own without it.

## Privacy & local-first

- **100% local by default.** Media, transcripts, edits, previews, and exports live on your computer inside `.vibe-edit/`.
- **Zero telemetry.** Vibe Edit does not collect analytics, usage metrics, or error telemetry.
- **No silent API spending.** Optional BYO Auphonic or cloud GPU offload ([docs/COMPUTE-OFFLOAD.md](docs/COMPUTE-OFFLOAD.md)) only runs if you explicitly configure and choose it.

## Documentation, License & Trademarks

- [Local HTTP, WebSocket & MCP Contract](docs/API_CONTRACT.md)
- [Audio DSP & Auto-Log Color Recipes](docs/AUDIO-COLOR-RECIPES.md)
- [Optional Cloud Offload Tips](docs/COMPUTE-OFFLOAD.md)
- [Upstream Open-Source Engine Radar](docs/UPSTREAM-RADAR.md)
- [Contributing](CONTRIBUTING.md) · [Third-Party Notices](NOTICE.md) · [Trademarks and Forks](TRADEMARK.md) · [MIT License](LICENSE)
