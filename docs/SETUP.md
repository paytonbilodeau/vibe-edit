# Setup: give your AI the full editing stack

Vibe Edit checks, installs and connects everything an AI needs to edit video on your computer. The same setup runs from Studio (**Setup** drawer), the CLI and MCP, and all three share one engine (`engine/setup_tools.py`).

```bash
vibe-edit doctor                  # readable report: status, version, what each tool unlocks
vibe-edit doctor --json           # the complete report for scripts and agents
vibe-edit setup recommended       # dry run: shows the commands, changes nothing
vibe-edit setup recommended --confirm
vibe-edit connect detected --dry-run
vibe-edit connect detected
```

## Install safety

- **Dry run by default.** `setup <tool>` prints the exact steps. Nothing runs until you add `--confirm` (CLI), click **Run these commands** (Studio) or pass `confirm: true` (MCP).
- **No password prompts.** Installers run with no terminal and no input. A step that needs `sudo` is skipped unless `sudo -n` already works, and a step that asks for a password or input is stopped. The result comes back with `needsUser: true` and the exact command to run yourself.
- **Progress and verification.** Each step streams its output into the job log. After the last step the tool is detected again, and the result says whether it is now ready.
- **Large apps.** Blender, DaVinci Resolve and the CUDA Toolkit return the official download link and a verification step. To use a package manager instead, pass `--method package_manager` (CLI), click **Use brew** (or winget, apt, snap) in Studio, or pass `method: "package_manager"` with `confirm: true` (MCP).
- **No paid APIs and no API keys.** Every tool here is free and runs locally.

### Package managers

| Platform | System tools | Python packages | Node packages |
| --- | --- | --- | --- |
| macOS | Homebrew (`brew`, `brew install --cask`) | managed Python environment (`pip`) | `npm` into the node-tools folder |
| Windows | `winget` (with `--accept-package-agreements --accept-source-agreements`) | managed Python environment (`pip`) | `npm` into the node-tools folder |
| Linux | `apt-get` (needs sudo), `snap` for Blender | managed Python environment (`pip`) | `npm` into the node-tools folder |

When the package manager is missing, the plan says so and gives the download link.

## The stack

Run `vibe-edit doctor --json` for the live version of this table. Tool ids are the first column.

### Core

| Tool | What it unlocks | Install |
| --- | --- | --- |
| `ffmpeg` | Every cut, master, grade and export. | brew `ffmpeg`, winget `Gyan.FFmpeg`, apt `ffmpeg` |
| `ffprobe` | Durations, frame rates and streams, so cuts land on exact frames. | ships with FFmpeg |
| `python3` | Runs the engine: cutting, audio, color, inspection and QA. | brew `python@3.12`, winget `Python.Python.3.12`, apt `python3 python3-venv` |
| `node` | Studio, the CLI, the MCP server and HTML or Three.js renders. | brew `node`, winget `OpenJS.NodeJS.LTS`, apt `nodejs npm` |
| `python-env` | A private Python for the engine, so speech and vision packages install without admin rights. | `python3 -m venv` (see below) |
| `hw-encoders` | Faster H.264 and HEVC encodes. | detected, not installed |

The recommended core set is `ffmpeg`, `node` and `python-env`. `setup recommended` installs whatever of those is missing.

### Hardware encoders

The doctor lists each encoder family FFmpeg was built with and encodes one test frame to prove it works on this machine:

| Family | Encoders | Where |
| --- | --- | --- |
| VideoToolbox | `h264_videotoolbox`, `hevc_videotoolbox`, `prores_videotoolbox` | macOS |
| NVENC | `h264_nvenc`, `hevc_nvenc`, `av1_nvenc` | NVIDIA GPUs (Windows, Linux) |
| Quick Sync (QSV) | `h264_qsv`, `hevc_qsv`, `av1_qsv` | Intel GPUs (Windows, Linux) |
| AMF | `h264_amf`, `hevc_amf`, `av1_amf` | AMD GPUs (Windows, Linux) |

"Compiled" means the FFmpeg build includes it; "usable" means the test frame encoded. Exports on macOS use VideoToolbox when it is usable.

### Speech and audio

| Tool | What it unlocks | Install |
| --- | --- | --- |
| `mlx-whisper` | Fast local transcription on Apple Silicon. The cut engine tries it first. | pip `mlx-whisper` (macOS arm64 only) |
| `faster-whisper` | Local transcription on any CPU or NVIDIA GPU. | pip `faster-whisper` |
| `whisperx` | Word-level alignment for frame-tight captions and cut points. | pip `whisperx` |
| `silero-vad` | Speech detection that holds up in noisy rooms. | pip `silero-vad soundfile` |
| `deep-filter` | Neural noise removal while mastering. Without it the master uses FFmpeg's denoiser. | download from the DeepFilterNet releases page |
| `demucs` | Separates voice from music, so a song under dialogue can be removed or ducked. | pip `demucs` |
| `cuda` | GPU speed for faster-whisper, WhisperX and Demucs on NVIDIA cards. | large app: official download (Windows and Linux) |
| `earshot` | Extra sound effects. Built-in procedural effects work without it. | download |

### Motion and 3D

| Tool | What it unlocks | Install |
| --- | --- | --- |
| `hyperframes` | Deterministic HTML and GSAP videos, and the HyperFrames starter. Needs Node.js 22.19 or newer. | npm `hyperframes` |
| `remotion` | React motion graphics rendered to ProRes 4444 alpha. The Remotion starter installs its own copy. | npm `@remotion/cli` |
| `threejs` | WebGL 3D titles and objects rendered as alpha plates. | npm `three` into node-tools |
| `playwright` | Headless Chromium that renders HTML and Three.js graphics frame by frame. | npm `playwright` into node-tools, then its Chromium |
| `chromium` | A system browser for HyperFrames renders and previews. | brew cask `google-chrome`, winget `Google.Chrome`, apt `chromium` |
| `blender` | Real 3D scenes and physics rendered headless to ProRes 4444 alpha. | large app: official download |

Agent skills for these tools are listed with each row:

- HyperFrames: `npx skills add heygen-com/hyperframes`
- Remotion: `npx skills add remotion-dev/skills`

**Blender and MCP.** Vibe Edit renders Blender headless (`blender -b --python`) and needs no add-on. To let an AI drive a running Blender window as well, install a Blender MCP add-on from a source you trust and connect it in your AI client. Vibe Edit does not install or configure that add-on.

### Framing and sources

| Tool | What it unlocks | Install |
| --- | --- | --- |
| `opencv` | Face detection that keeps eyes on the third line in punch-ins and 9:16 crops. | pip `opencv-python-headless` |
| `mediapipe` | Face and pose landmarks for tracking reframes and gesture-timed graphics. | pip `mediapipe` |
| `pillow` | Stills, thumbnails and frame grabs in Python scripts. | pip `Pillow` |
| `imagemagick` | Batch image conversion, resizing and compositing. | brew `imagemagick`, winget `ImageMagick.ImageMagick`, apt `imagemagick` |
| `yt-dlp` | Downloads reference videos and subtitles you have the rights to use. | brew `yt-dlp`, winget `yt-dlp.yt-dlp`, otherwise pip `yt-dlp` |
| `resolve` | Opens Vibe Edit FCPXML, OTIO, EDL and `.cube` LUTs for finishing. | large app: official download |

**DaVinci Resolve scripting.** In Resolve, open Preferences > System > General and set **External scripting using** to **Local**. Then set these before running a script that imports `DaVinciResolveScript`:

```bash
# macOS
export RESOLVE_SCRIPT_API="/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting"
export RESOLVE_SCRIPT_LIB="/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Libraries/Fusion/fusionscript.so"
export PYTHONPATH="$PYTHONPATH:$RESOLVE_SCRIPT_API/Modules/"

# Linux
export RESOLVE_SCRIPT_API="/opt/resolve/Developer/Scripting"
export RESOLVE_SCRIPT_LIB="/opt/resolve/libs/Fusion/fusionscript.so"
export PYTHONPATH="$PYTHONPATH:$RESOLVE_SCRIPT_API/Modules/"
```

```bat
:: Windows
set RESOLVE_SCRIPT_API=%PROGRAMDATA%\Blackmagic Design\DaVinci Resolve\Support\Developer\Scripting
set RESOLVE_SCRIPT_LIB=C:\Program Files\Blackmagic Design\DaVinci Resolve\fusionscript.dll
set PYTHONPATH=%PYTHONPATH%;%RESOLVE_SCRIPT_API%\Modules\
```

## Managed Python environment

Speech and vision packages go into a private virtual environment, never into the system Python. It is the same folder the desktop app uses for its app-local `python-env`:

| Platform | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/com.vibeeditors.vibeedit/python-env` |
| Windows | `%LOCALAPPDATA%\com.vibeeditors.vibeedit\python-env` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/com.vibeeditors.vibeedit/python-env` |

- `vibe-edit setup python-env --confirm` creates it with `python3 -m venv` and upgrades pip.
- pip installs (`setup faster-whisper --confirm` and others) create it first when it is missing.
- The engine runs with the first of: `VIBE_EDIT_PYTHON`, the managed environment, `python3` on your PATH. After the environment is created, the running server switches to it.
- Overrides: `VIBE_EDIT_APP_DATA` moves the whole app data folder; `VIBE_EDIT_PYTHON_ENV` points at a different environment.
- On Debian and Ubuntu, `python3 -m venv` needs `python3-venv` (`sudo apt-get install -y python3-venv`).

## Node tools folder

Playwright and Three.js install into `<app data>/node-tools`, next to the Python environment, so renders work without a global npm install. Override it with `VIBE_EDIT_NODE_TOOLS`. HTML and Three.js renders resolve Playwright from that folder first, then from the global npm root.

If Playwright's own Chromium is missing but Chrome or Chromium is installed, renders use the installed browser and the install plan skips the Chromium download. Point at a specific browser with `VIBE_EDIT_CHROME`.

## Connect your AI

`vibe-edit connect <client>` adds a `vibe-edit` MCP server to the client's own config file in that client's documented format, then copies the bundled skills into the client's skills folder.

| Client id | Config file | Entry |
| --- | --- | --- |
| `claude` (Claude Code) | `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) | `mcpServers.vibe-edit`, `type: "stdio"` |
| `claude-desktop` | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows `%APPDATA%\Claude\claude_desktop_config.json` (or the Store app's package folder), Linux `~/.config/Claude/claude_desktop_config.json` | `mcpServers.vibe-edit` |
| `codex` | `~/.codex/config.toml` (or `$CODEX_HOME`) | `[mcp_servers.vibe-edit]` |
| `antigravity` | `~/.gemini/config/mcp_config.json` | `mcpServers.vibe-edit` |
| `gemini` (Gemini CLI) | `~/.gemini/settings.json` | `mcpServers.vibe-edit` |
| `cursor` | `~/.cursor/mcp.json` | `mcpServers.vibe-edit`, `type: "stdio"` |
| `opencode` | `~/.config/opencode/opencode.json` or `opencode.jsonc` | `mcp.vibe-edit`, `type: "local"`, `command: [...]` |
| `grok` (Grok Build) | `~/.grok/config.toml` (or `$GROK_HOME`) | `[mcp_servers.vibe-edit]`, `enabled = true` |
| `vscode` | the VS Code user folder's `mcp.json` | `servers.vibe-edit`, `type: "stdio"` |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` | `mcpServers.vibe-edit` |
| `zed` | `~/.config/zed/settings.json` (Windows `%APPDATA%\Zed\settings.json`) | `context_servers.vibe-edit` |

The server command is the Node binary running Vibe Edit plus `packages/server/dist/cli.js mcp`. `vibe-edit clients` shows every client, whether it is installed, the config path and whether `vibe-edit` is connected and current.

How writes work:

- **Idempotent.** A second run with the same entry changes nothing and makes no backup.
- **Backed up.** Before any change the old file is copied to `<file>.vibe-edit-backup-YYYYMMDD-HHMMSS`.
- **Other servers are never touched.** Only the `vibe-edit` entry is added or updated. Env vars and extra keys you added to it are kept, and `disabled` is cleared.
- **Comments survive.** JSONC files (VS Code, Zed, OpenCode) are edited in place, so comments and formatting stay. TOML tables keep their sub-tables.
- **Safe writes.** Files are written atomically, keep their permissions, and follow symlinks. New files are created readable by you only.
- **Dry run.** `--dry-run` (CLI), `dryRun: true` (MCP) or the first click in Studio shows the entry and the target file without writing.
- **Restart.** Each result says how to reload the client (for example, start a new Claude Code session and run `/mcp`).

### Skills folders

`connect` copies the bundled skills unless you pass `--no-skills`. `vibe-edit install-skills <target>` does only that step.

| Target | Folder |
| --- | --- |
| `claude` | `~/.claude/skills` |
| `agents`, `codex` | `~/.agents/skills` |
| `antigravity` | `~/.gemini/config/skills` |
| `gemini` | `~/.gemini/skills` |
| `cursor` | `~/.cursor/skills` |
| `opencode` | `~/.config/opencode/skills` |
| `grok` | `~/.grok/skills` |
| `vscode` | `~/.copilot/skills` |
| `windsurf` | `~/.codeium/windsurf/skills` |

Claude Desktop and Zed have no skills folder. Load skills there with the MCP tools `vibe_list_skills` and `vibe_get_skill`.

### Setup prompt

`vibe-edit setup-prompt` prints one prompt you can paste into any AI that has a terminal. Studio has the same prompt under **AI clients > Copy setup prompt**. It walks the AI through the doctor, a dry run, your approval, the install, connecting itself and a starter render, and it tells the AI to hand back any command that needs a password.

## Starters

Each starter is a small project that renders a 3 second test plate (ProRes 4444 with alpha) with one command.

```bash
vibe-edit scaffold html --out ./starter-html --render
vibe-edit scaffold threejs --out ./starter-3d --render
vibe-edit scaffold blender --out ./starter-blender --render
vibe-edit scaffold hyperframes --out ./starter-hf --render
vibe-edit scaffold remotion --out ./starter-remotion --render

vibe-edit render-starter ./starter-3d                   # render again after editing
vibe-edit render-starter ./starter-3d --project <id>    # render and import into a project
```

| Template | Needs | Renders with |
| --- | --- | --- |
| `html` | Playwright and a Chromium or Chrome browser | frame-by-frame capture, then FFmpeg |
| `threejs` | the same, plus Three.js (copied into the starter) | frame-by-frame capture, then FFmpeg |
| `blender` | Blender | `blender -b` with the starter's Python scene |
| `hyperframes` | Node.js 22.19+ and the HyperFrames CLI (or `npx`) | `hyperframes render` |
| `remotion` | Node.js with npm | `npm install` in the starter, then `npx remotion render` |

Every render is checked with ffprobe: it must exist, last 3 seconds (within 0.25 s) and report its size and pixel format. With `--project`, the plate is copied into the project's exports as `starter-<template>-<name>` so you can use it in the edit. Studio does the same from **Setup > Motion and 3D > Starters**.

HyperFrames renders run with `HYPERFRAMES_NO_TELEMETRY=1`, `HYPERFRAMES_NO_UPDATE_CHECK=1` and `DO_NOT_TRACK=1`. Remotion renders run with `REMOTION_DISABLE_TELEMETRY=1`.

## Studio, CLI, MCP and HTTP

| Task | CLI | MCP tool | HTTP |
| --- | --- | --- | --- |
| Check the stack | `doctor [--json] [--all]` | `vibe_setup_check` | `GET /api/setup/tools` |
| Check one tool | `doctor --json` | `vibe_setup_check { toolId }` | `GET /api/setup/tools/:toolId` |
| Install | `setup <tool\|recommended> [--confirm] [--method m]` | `vibe_setup_install` | `POST /api/setup/tools/:toolId/install` |
| Follow an install or render | job log in the CLI output | `vibe_setup_check { jobId }` | `GET /api/jobs/:jobId` |
| Scaffold a starter | `scaffold <template> [--out] [--render]` | `vibe_scaffold_starter` | `POST /api/setup/scaffold` |
| Render a starter | `render-starter <dir> [--project id]` | `vibe_render_starter` | `POST /api/setup/starters/render` |
| List AI clients | `clients` | `vibe_setup_check { detail: true }` | `GET /api/setup/clients` |
| Connect an AI client | `connect <client\|all\|detected> [--dry-run] [--no-skills]` | `vibe_connect_agent` | `POST /api/setup/clients/:clientId/connect` |
| Install skills | `install-skills <target\|all>` | `vibe_install_skills` | `POST /api/setup/skills/:target/install` |
| Setup prompt | `setup-prompt` | `vibe_setup_check { detail: true }` | `GET /api/setup/prompt` |

`doctor` exits with code 1 when a required tool is missing, so it works in scripts. `vibe-edit connect-mcp` still works and does the same as `connect`.
