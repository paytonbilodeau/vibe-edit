<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/vibe-edit-logo-on-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/vibe-edit-logo-on-light.svg" />
    <img alt="Vibe Edit" src="assets/brand/vibe-edit-logo-on-dark.svg" width="380" />
  </picture>
</p>

<p align="center">
  <strong>An AI video editor that runs on your computer.</strong><br />
  Your AI edits through its skills and MCP tools; the desktop app is there when you want to watch, mark and steer.
</p>

<p align="center">
  <a href="#five-minute-setup"><strong>Setup</strong></a> ·
  <a href="#what-your-ai-can-do">What it does</a> ·
  <a href="#skills">Skills</a> ·
  <a href="#mcp-and-cli">MCP and CLI</a> ·
  <a href="#works-with-vibe-feedback-and-vibe-package">Vibe Feedback and Vibe Package</a> ·
  <a href="#desktop-app">Desktop app</a> ·
  <a href="#free-by-default">Free by default</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-0F583D.svg" /></a>
  <a href="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/paytonbilodeau/vibe-edit/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://vibeeditors.com"><img alt="Community: Vibe Editors" src="https://img.shields.io/badge/Community-Vibe%20Editors-252525.svg" /></a>
</p>

<p align="center">
  <img src="assets/readme/studio-hero.png" width="100%" alt="Vibe Edit Studio reviewing a cut: the player, the cut list with play and put back controls, and the source waveform with each cut marked." />
</p>

## Three ways to use it

| Way | What you do | What you need |
| --- | --- | --- |
| **Your AI** | Ask Claude Code, Codex, Cursor or another AI app to edit. It uses the Vibe Edit skills, MCP tools and CLI. | `vibe-edit setup` |
| **Desktop app** | Watch the cut, mark frames, leave notes and export. Your AI sees the same projects. | The installer from Releases |
| **CLI alone** | Run cuts, masters, grades and exports from a terminal or a script. | `vibe-edit --help` |

Vibe Edit always runs on your computer. The Studio opens in your browser at a local address (`vibe-edit serve`), but there is no hosted website to upload to: it edits files on your computer with FFmpeg, which a web page on the internet cannot do.

## Five-minute setup

1. **Install** with one command, or install the [desktop app](#desktop-app).
2. **Connect your AI.** `vibe-edit setup` writes the MCP entry for every AI app it finds and installs the core skills.
3. **Dry run.** Setup ends with a real first cut on a sample project named **Setup check**, so you can see it work in the Studio or ask your AI about it. Run it again any time with `vibe-edit sample`.
4. **First real job.** Ask your AI to edit one of your recordings.

You need Git, Node.js 22.6 or newer and Python 3.10 or newer. On a Mac that is all: setup downloads a verified FFmpeg and ffprobe when none is installed, with no Homebrew. On Windows and Linux, install FFmpeg and ffprobe first. The installer stops with the exact command to run when something is missing.

macOS and Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.ps1 | iex
```

Then run setup. It shows the plan and asks before it changes anything:

```bash
vibe-edit setup
```

It installs the free core (an FFmpeg that can draw captions, a private Python 3.12 or 3.11 and the speech model for your computer), connects your AI apps, installs the core skills and runs the sample. `vibe-edit doctor` says **Ready to edit** when everything works, or prints one `Fix:` line with the command to run. Details: [docs/SETUP.md](docs/SETUP.md).

Or paste this into your AI and let it do the setup:

```text
Set up Vibe Edit from https://github.com/paytonbilodeau/vibe-edit for me. Follow the AGENTS.md file in that repo.
Install it, connect it to this AI, install its core skills, then run its sample so I can see it work.
Tell me each step in plain words and stop if something needs my approval.
```

`vibe-edit setup-prompt` prints a longer, step-by-step version. [AGENTS.md](AGENTS.md) is the guide any AI app reads when it opens this repo: setup, the edit loop and how to change the code.

## What your AI can do

- **Cut talking footage.** Three pacing levels remove pauses and breaths without clipping words. False starts and stutters go; repeated takes and fillers come back as proposals to approve. Cut any exact phrase or span, even inside a kept range.
- **Review before export.** `vibe_review_cut` lists cuts inside words, repeated words across a join, a dropped last line and tiny pieces. Join numbers, a contact sheet and the transcript let the AI check its own work.
- **Show you a fast copy.** A mono review copy, or a phone copy under 30 MB, for you to watch and mark.
- **Master the voice once.** Six mic profiles plus `off`, measured denoise, and a finish at -16 LUFS with a true peak at or below -1 dBTP. See [docs/AUDIO-COLOR-RECIPES.md](docs/AUDIO-COLOR-RECIPES.md).
- **Grade colour.** Camera Log and HDR conversion to Rec.709, light to heavy looks, your own `.cube` LUT, scopes and shot matching.
- **Build shorts and finished versions on a mix.** Captions, punch-ins, music, sound effects, titles, B-roll and graphics are proposed edits you keep or reject, then render once. A 9:16 mix follows the face and keeps text in the safe zone. See [docs/EDIT-PLAN.md](docs/EDIT-PLAN.md).
- **Check the final.** The final render measures loudness on the encoded mix, checks caption timing against the voice and runs QA with the safe-zone check.
- **Deliver.** MP4, FCPXML (opens in DaVinci Resolve and Final Cut Pro), OpenTimelineIO, EDL, SRT, WebVTT, WAV stems and ProRes 4444 alpha plates.

## Skills

Setup installs the six core skills that cover one full edit. `vibe-edit install-skills all` adds every recipe in [`skills/`](skills/README.md). In AI apps with slash commands, each skill runs as `/<skill name>`. Any AI can load one with the `vibe_get_skill` tool.

| Skill | What it does |
| --- | --- |
| [`vibe-edit`](skills/vibe-edit/SKILL.md) | The whole edit loop, from the first look to delivery |
| [`vibe-edit-dialogue-pass`](skills/vibe-edit-dialogue-pass/SKILL.md) | Pace, takes, fillers and clean joins in talking footage |
| [`vibe-edit-audio-cleanup`](skills/vibe-edit-audio-cleanup/SKILL.md) | Noise, even levels and loudness for the voice |
| [`vibe-edit-captions`](skills/vibe-edit-captions/SKILL.md) | Correct words, readable lines and safe placement |
| [`vibe-edit-feedback`](skills/vibe-edit-feedback/SKILL.md) | Turn review notes into edits and check each one |
| [`vibe-edit-final-review`](skills/vibe-edit-final-review/SKILL.md) | A twelve-point check before an edit is called done |

Recipes for shorts, talking-head videos, tutorials, podcasts and more are in the [skills list](skills/README.md). Every recipe ends at the final review.

## MCP and CLI

<!-- vibe-counts:start -->
Vibe Edit includes 122 MCP tools and 34 portable skills. The default list shows 24 tools, including `vibe_list_tools` and `vibe_call`. Every tool works by name in MCP and the CLI. Set `VIBE_EDIT_MCP=full` to list them all.
<!-- vibe-counts:end -->

The default list holds the core editing tools. Your AI calls any other tool with `vibe_call { name, arguments }` and reads its inputs with `vibe_list_tools`. Inputs are checked strictly: a misspelled key returns the list of accepted keys.

```bash
vibe-edit doctor                                  # is everything ready?
vibe-edit make recording.mp4 --out final.mp4      # one command: first cut, master, QA and export
vibe-edit bench                                   # encoder speeds, speech model and first cut time on this computer
vibe-edit watch ~/Recordings --make               # every new recording in a folder becomes a finished video
vibe-edit clients                                 # AI apps found here and whether they are connected
vibe-edit setup-mcp --repair                      # fix AI app entries after a Node update
vibe-edit tools                                   # every tool
vibe-edit tool vibe_status                        # call any tool from the terminal
vibe-edit tool vibe_review_cut '{"projectId":"<id>"}'
vibe-edit cut-words <projectId> "the phrase to cut"
vibe-edit export <projectId> --preset review      # fast mono review copy
vibe-edit tool vibe_list_sfx                       # built-in WAV names, paths and lengths
vibe-edit tool vibe_export_deliverable '{"projectId":"<id>","format":"mp4","mixId":"short"}'
vibe-edit cut raw.mp4 --level balanced --out ./cut-out
vibe-edit master ./cut-out/cut.mp4 --mic wireless --target -16 --out master.mp4
vibe-edit qa master.mp4
```

`vibe-edit --help` lists every command.

### One library

Studio, the desktop app, the CLI and every connected AI use one library folder, so edits made by your AI show up in an open Studio within a second or two.

- macOS: `~/Library/Application Support/Vibe Edit`
- Windows: `%LOCALAPPDATA%\Vibe Edit`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/vibe-edit`

Set `VIBE_EDIT_HOME` to use another folder. When no server is running, the MCP server starts one for the same library. Ask your AI to call `vibe_open_studio` to watch along.

## Works with Vibe Feedback and Vibe Package

[Vibe Feedback](https://github.com/paytonbilodeau/vibe-feedback) is for watching a cut, drawing on the frame and talking your notes. [Vibe Package](https://github.com/paytonbilodeau/vibe-package) is for testing thumbnails and titles side by side. Both are free and open source and run from their GitHub repos in any AI app: ask your AI to build the page from the repo, or to install its skills.

Notes move between them in one shared format, [vibe-note](docs/vibe-note-format.md). To bring notes into Vibe Edit:

- **Studio:** drop the notes `.json` file anywhere on the open project.
- **Your AI:** `vibe_import_feedback { projectId, path }`. Each note keeps its time when the notes match the active cut and follows the words it quotes after a recut. Then the `vibe-edit-feedback` skill works through them.
- **Terminal:** `vibe-edit tool vibe_import_feedback '{"projectId":"<id>","path":"notes.json"}'`

`vibe_export_notes` returns a version's notes in the same format.

### Page or repo?

| You want to | Use the page (Vibe Feedback, Vibe Package) | Use the repo |
| --- | --- | --- |
| Try it in one minute | Yes | |
| Work without installing anything | Yes | |
| Have your AI do the work for you (skills, MCP) | | Yes |
| Work on local files, large files, long sessions | | Yes |
| Send notes straight into Vibe Edit | Export `.json` and import | Direct |
| Make your own copy of the page | | Yes: the skill builds it in your AI |

Vibe Edit is only a repo, because editing video needs your files and FFmpeg.

## Desktop app

[Download the installer](https://github.com/paytonbilodeau/vibe-edit/releases/latest) for macOS, Windows or Linux. Install Node.js 22.6 or newer first, then open **Setup** in the app to check and install the rest.

- **macOS:** the app is free and not notarized. The first time, macOS may block it: go to **System Settings > Privacy & Security** and choose **Open Anyway**. Steps: [docs/INSTALL-MAC.md](docs/INSTALL-MAC.md).
- **Updates:** the app checks for signed updates at launch and every six hours. Choose **Releases** (the default, tagged versions only) or **Every update** (the newest build) in **Settings > Updates**. Details: [docs/UPDATES.md](docs/UPDATES.md).

Build it yourself:

```bash
git clone https://github.com/paytonbilodeau/vibe-edit.git
cd vibe-edit
npm install
npm run build
npm --prefix apps/desktop install
npm --prefix apps/desktop run build
```

## Free by default

- Every tool setup installs is free, and nothing needs a paid service or an API key.
- Projects stay in the library folder on your computer. The server answers only local requests.
- No analytics, usage metrics or error telemetry.
- Optional extras, such as cloud mastering with your own key or a cloud GPU ([docs/COMPUTE-OFFLOAD.md](docs/COMPUTE-OFFLOAD.md)), run only when you set them up and choose them. Your AI app may send transcripts and notes to its own provider.

## Documentation

- [Guide for AI agents](AGENTS.md) · [Setup](docs/SETUP.md) · [Audio and colour](docs/AUDIO-COLOR-RECIPES.md) · [Edit plan and mixes](docs/EDIT-PLAN.md) · [Sources and deliverables](docs/SOURCES.md)
- [HTTP, CLI and MCP contract](docs/API_CONTRACT.md) · [Note format](docs/vibe-note-format.md) · [Desktop updates](docs/UPDATES.md) · [Cloud offload](docs/COMPUTE-OFFLOAD.md) · [Upstream radar](docs/UPSTREAM-RADAR.md)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Third-party notices](NOTICE.md) · [Trademarks and forks](TRADEMARK.md) · [MIT License](LICENSE)
