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
  <img src="assets/readme/studio-hero.png" width="100%" alt="Vibe Edit Studio showing the Review workspace with video player, Before/After flip, safe-zone guides, waveform timeline, and cut list." />
</p>

## Set this up for my AI

```text
Set up https://github.com/paytonbilodeau/vibe-edit for my AI. Check Node.js 20+, Python 3, FFmpeg and ffprobe. Build the app, start it on loopback, verify /api/health and open Try sample project. Check that Field Notes shows two pauses and plays. Ask before connecting a client or sending media to a provider.
```

[Download the desktop app](https://github.com/paytonbilodeau/vibe-edit/releases/latest) or [build from source](#install). The desktop installer includes the Studio and media engine. The tools above must be on your PATH.

## What you get

- **First cut** trims pauses and retakes while keeping your source intact.
- **Review** shows how much time came out. Hear the original pause, play the edit or put a section back. Search for a phrase and jump to any match.
- **Finish** adds audio and color after you approve the cut. Add frame notes, preview motion templates, then export video, captions or an editable timeline.
- **AI support** connects your existing client through 18 MCP tools. The sample works without an AI account.

## How it works

### 1. Drop your footage and pick your defaults

Choose a video or drag it in. The browser copies it to the local project store with progress and cancel controls. Drag onto the desktop app or expand **Use a local file path** to edit in place. Leave the original at that path.

Pick **Tight**, **Balanced** or **Conservative** pacing. Open **Audio & color** to change the mic profile or grade. Those settings apply after you approve the edit. **Try sample project** opens a ready-to-review story with two pauses.

<p align="center">
  <img src="assets/readme/studio-submit.png" width="100%" alt="Vibe Edit import, with Choose video, local path and a Field Notes sample project." />
</p>

The first cut uses room tone and optional word timing. Review the opening, closing, and every spoken restart. Transcription can miss speech or add words. In **Transcript**, press Enter to advance through matches, Shift+Enter to go back or **At playhead** to return to your position.

### 2. Review at up to 3x and lock the cut

Scrub at `1x`, `1.5x`, `2x`, or `3x`, press `\` to flip instantly between Before (Raw) and After (Edit), toggle `9:16` or `16:9` safe-zone guides, search the word-level transcript to jump straight to any line, or use `Q / W / S` and `-1f / +1f` inside **Review** to restore or trim any cut.

The sample uses original music and timed titles. Amber bands mark the two pauses. Pick **Original** to hear a pause, then **Play edit** to check the transition. Try **Put back** and choose **Render changes** for a new version or **Reset edits** to undo pending trims. Versions made in 1.4 save their cut ranges with the picture.

Pause anywhere to queue a timestamped note, hold `V` to dictate by voice, or type `/` to insert a quick editing skill. When the cut feels right, click **Lock cut & master** to run one clean local mastering and grading pass.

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
Set up https://github.com/paytonbilodeau/vibe-edit using the instructions above. Open the sample and verify it plays.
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

Click **Setup** in the top bar of Vibe Edit Studio (or run `vibe-edit connect-mcp <claude|claude-desktop|codex|antigravity|cursor|opencode>`). Vibe Edit backs up your existing config file (`.bak`) before adding its 18-tool local MCP server.

## Desktop app

[Download the latest desktop build](https://github.com/paytonbilodeau/vibe-edit/releases/latest). Install Node.js 20+, Python 3, FFmpeg and ffprobe first. The Mac builds use an ad hoc signature for integrity. They have no Apple Developer ID or notarization, so macOS may ask for verification. The local Studio in your browser is also available from the source checkout.

The desktop launcher uses `VIBE_EDIT_PYTHON` when set. Otherwise it checks for a trusted virtual environment named `python-env` inside its application data directory (on Mac, `~/Library/Application Support/com.vibeeditors.vibeedit/`). This lets a Finder launch use installed speech tools. Without that environment it uses system Python. Keep the model cache local if you need to work offline.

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

- **Local storage.** The CLI uses `.vibe-edit/` by default. The desktop server uses the application data folder. AI requests can send transcripts, notes and other context to your selected provider.
- **Zero telemetry.** Vibe Edit does not collect analytics, usage metrics, or error telemetry.
- **No silent API spending.** Optional BYO Auphonic or cloud GPU offload ([docs/COMPUTE-OFFLOAD.md](docs/COMPUTE-OFFLOAD.md)) only runs if you explicitly configure and choose it.

## Documentation, License & Trademarks

- [Local HTTP, WebSocket & MCP Contract](docs/API_CONTRACT.md)
- [Audio DSP & Auto-Log Color Recipes](docs/AUDIO-COLOR-RECIPES.md)
- [Optional Cloud Offload Tips](docs/COMPUTE-OFFLOAD.md)
- [Upstream Open-Source Engine Radar](docs/UPSTREAM-RADAR.md)
- [Contributing](CONTRIBUTING.md) · [Third-Party Notices](NOTICE.md) · [Trademarks and Forks](TRADEMARK.md) · [MIT License](LICENSE)
