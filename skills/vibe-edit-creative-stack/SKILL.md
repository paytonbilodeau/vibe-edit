---
name: vibe-edit-creative-stack
description: Check, install and verify the local editing stack for Vibe Edit (FFmpeg, the managed Python environment, Whisper variants, Silero VAD, DeepFilterNet, Demucs, HyperFrames, Remotion, Three.js, Playwright, Blender, OpenCV, MediaPipe, yt-dlp, DaVinci Resolve, hardware encoders) and connect Vibe Edit's MCP server and skills to an AI client.
---

# Vibe Edit: Creative Stack Setup

Use this when a tool is missing, a render or transcription fails for lack of a dependency, or the user asks to set up or connect Vibe Edit.

## 0. The one-command setup

For a new computer, `vibe-edit setup` in a terminal shows the plan and asks first; `vibe-edit setup --confirm` runs it. It installs the free core set (an FFmpeg that can draw captions, a managed Python 3.12 or 3.11 and the speech model for this computer), connects every AI app it finds, installs the core skills and makes a first cut of the sample video. MCP: `vibe_setup_install { toolId: "setup" }`, then `confirm: true` after the user agrees.

## 1. Check

Call `vibe_setup_check` (or run `vibe-edit doctor`). Each row has a status (`ok`, `missing`, `outdated`, `broken`, `inactive`, `not_applicable`), the version, what the tool is for and the fix command. Pass `toolId` to re-check one tool and `detail: true` for install plans, folders and the setup prompt.

## 2. Install, with the user's approval

1. Preview: `vibe_setup_install { toolId }` with no `confirm`. This is a dry run and changes nothing. Show the user the commands.
2. After the user agrees: `vibe_setup_install { toolId, confirm: true }`. It returns a job id. Follow it with `vibe_setup_check { jobId }` until it finishes.
3. If the result has `needsUser: true`, give the user `userCommand` to run in their own terminal. Never retry with sudo and never ask for a password.
4. Blender, DaVinci Resolve and CUDA return the official download link and a verify step. Only pass `method: "package_manager"` if the user asks for a package-manager install.

Use `toolId: "recommended"` for the core set (FFmpeg, Node.js, the managed Python environment). Python packages go into the managed environment, not the system Python.

## 3. Prove a renderer works

`vibe_scaffold_starter { template }` (`html`, `threejs`, `blender`, `hyperframes`, `remotion`), then `vibe_render_starter { dir, projectId? }`. The job renders a 3 second ProRes 4444 alpha plate and checks it with ffprobe. With `projectId` the plate is copied into that project's exports.

## 4. Connect an AI client

`vibe_connect_agent { target, dryRun: true }` shows the entry and file first. Then run it without `dryRun`. Targets: `claude`, `claude-desktop`, `codex`, `antigravity`, `gemini`, `cursor`, `opencode`, `grok`, `vscode`, `windsurf`, `zed`, `detected`, `all`. It only adds or updates the `vibe-edit` entry, backs up the file first and copies the skills. Tell the user how to restart the client (the result's `restart` field).

From a terminal: `vibe-edit connect <client> --dry-run`, `vibe-edit connect <client>`, `vibe-edit clients`, `vibe-edit setup-prompt`.

## 5. Repair

When an AI app stops starting Vibe Edit (often after a Node.js update), `vibe-edit doctor` prints a `Repair:` line. `vibe-edit setup-mcp --repair` refreshes the launcher and rewrites every `vibe-edit` entry that is out of date, after a backup. MCP: `vibe_connect_agent { repair: true }`.

Reference: `docs/SETUP.md` in the Vibe Edit repo.
