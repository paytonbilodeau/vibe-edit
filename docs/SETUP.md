# Setup: give your AI the full editing stack

Vibe Edit checks, installs and connects everything an AI needs to edit video on your computer. The same setup runs from Studio (**Setup** drawer), the CLI and MCP, and all three share one engine (`engine/setup_tools.py`).

## Five minutes

1. **Install.** Run the installer (or the desktop app):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.sh | sh
   ```
   The installer checks Git, Node.js 22.6 or newer, npm and Python 3.10 or newer. On Mac, setup can fetch FFmpeg and ffprobe after you approve the plan. The Linux and Windows command-line installers also check for FFmpeg and ffprobe before cloning. Python 3.10 is only needed to start; setup builds its own Python 3.12 or 3.11 environment. On Windows run this in PowerShell:
   ```powershell
   irm https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/scripts/install.ps1 | iex
   ```
2. **Set up and connect your AI.** One command does the rest:
   ```bash
   vibe-edit setup            # shows the plan and asks before it changes anything
   vibe-edit setup --confirm  # the same without the question
   ```
   It installs the free core set (an FFmpeg that can draw captions and titles, a managed Python 3.12 or 3.11, the speech model for this computer and OpenCV for face framing), connects every AI app it finds, installs the core skills, and runs a first cut on a sample project. Installs show one progress number.
3. **Dry run.** The last step of setup makes a project named **Setup check** from the bundled sample and runs a real first cut on it. It proves FFmpeg, Python and speech work together, and the project shows up in the Studio and in `vibe_list_projects`. The first cut downloads the speech model once (about 1.6 GB on Apple Silicon, about 0.5 GB elsewhere); setup shows the megabytes as they arrive, and on a slow connection this can take 10 minutes or more. Run the sample again any time with `vibe-edit sample`.
   To put off the model download, run `vibe-edit setup --skip-sample`. This installs the speech software but skips the test cut. Run `vibe-edit sample` later to download and test the same model with progress before you edit. Otherwise the first real cut needs a connection to fetch it.
4. **First real job.** Ask your AI to edit one of your recordings.

`vibe-edit setup-prompt` prints these steps as a prompt for any AI that has a terminal.

```bash
vibe-edit doctor                  # status, version and what each tool is for; names the one fix when not ready
vibe-edit doctor --json           # the complete report for scripts and agents
vibe-edit setup recommended       # dry run of the core set only
vibe-edit setup-mcp               # connect every AI app found here, and print a generic MCP entry
vibe-edit setup-mcp --repair      # fix AI app entries that stopped starting (for example after a Node update)
vibe-edit install-skills          # core skills into every AI app found here; add `all` for every skill
vibe-edit sample                  # make the Setup check project and run a real first cut on it
vibe-edit <command> --help        # the usage and every option of one command (-h works too)
```

### Running the installer again

Each revision builds in its own folder under `<install directory>/builds`. A repeat run checks the existing build and reuses it. Updates switch the launcher only after the new command reports the expected version. Earlier builds and projects stay in place.

### Node.js and npm

Install Node.js 22.6 or newer before opening the desktop app or running the installer. The LTS installer includes npm. Reopen the app or terminal after installing.

- Mac: choose the LTS macOS installer (.pkg) at [nodejs.org](https://nodejs.org/en/download). If you use Homebrew, run `brew install node`.
- Windows: run `winget install --id OpenJS.NodeJS.LTS -e` or choose the [Windows installer (.msi)](https://nodejs.org/en/download).
- Linux: with nvm, run `nvm install 22`. Otherwise follow the [Linux instructions](https://nodejs.org/en/download) for an LTS version. Some distribution packages are too old.

### Ready means ready

`doctor` says **Ready to edit** only when both of these hold:

- **A speech model is installed.** MLX Whisper on Apple Silicon Macs, faster-whisper everywhere else. Without one the cut is sound only: no words, retakes, fillers or captions. The doctor says **Sound only** and names the install command.
- **FFmpeg can draw captions and titles.** It needs the `ass`, `subtitles` and `drawtext` filters. Plain Homebrew `ffmpeg` has none of them; `ffmpeg-full` does. When a capable FFmpeg is already on the computer, setup pins that one instead of installing another.

When something is missing the doctor prints one line with the problem and one `Fix:` line with the command.

The doctor also says when **face framing is center only**. Without OpenCV, 9:16 crops and punch-ins that follow the face use a fixed center crop instead. Editing still works, so this does not block **Ready to edit**; the line names the fix (`vibe-edit setup opencv --confirm`). Setup installs OpenCV with the core set.

## Install safety

- **Dry run by default.** `setup <tool>` prints the exact steps. Nothing runs until you add `--confirm` (CLI), click **Run these commands** (Studio) or pass `confirm: true` (MCP).
- **No password prompts.** Installers run with no terminal and no input. A step that needs `sudo` is skipped unless `sudo -n` already works, and a step that asks for a password or input is stopped. The result comes back with `needsUser: true` and the exact command to run yourself.
- **Progress and verification.** Each step streams its output into the job log. After the last step the tool is detected again, and the result says whether it is now ready.
- **Large apps.** Blender, DaVinci Resolve and the CUDA Toolkit return the official download link and a verification step. To use a package manager instead, pass `--method package_manager` (CLI), click **Use brew** (or winget, apt, snap) in Studio, or pass `method: "package_manager"` with `confirm: true` (MCP).
- **No paid APIs and no API keys.** Every tool here is free and runs locally.
- **Your own Python stays untouched.** Setup never installs into an activated virtual environment. It builds its own environment (below), and says so when it sees yours. Set `VIBE_EDIT_PYTHON` only when you want the engine to use a Python you manage.
- **One at a time.** Starting an install that is already running returns the running job instead of starting a second one. Installs run in the background, so the rest of Vibe Edit stays usable.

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

| Tool | What it does | Install |
| --- | --- | --- |
| `ffmpeg` | Every cut, master, grade and export. | verified download on Mac and Windows x64, apt `ffmpeg` on Linux |
| `ffprobe` | Durations, frame rates and streams, so cuts land on exact frames. | ships with FFmpeg |
| `python3` | Runs the engine: cutting, audio, color, inspection and QA. | brew `python@3.12`, winget `Python.Python.3.12`, apt `python3 python3-venv` |
| `node` | Studio, the CLI, the MCP server and HTML or Three.js renders. | [Node.js and npm](#nodejs-and-npm) |
| `python-env` | A private Python for the engine, so speech and vision packages install without admin rights. | `python3 -m venv` (see below) |
| `hw-encoders` | Faster H.264 and HEVC encodes. | detected, not installed |

The recommended core set is `ffmpeg`, `node`, `python-env`, the speech model for this computer (`mlx-whisper` on Apple Silicon Macs, `faster-whisper` elsewhere) and `opencv` for face framing. `setup recommended` installs whatever of those is missing; `setup` does that and the rest of the five-minute path.

### One FFmpeg for everything

Setup keeps a working pair. If you need one, preview it with `vibe-edit setup ffmpeg`. Run `vibe-edit setup ffmpeg --confirm` to install. On Apple Silicon and Intel Macs and Windows x64, setup downloads FFmpeg and FFprobe 9.0.2 to `<app data>/tools`. No Homebrew or administrator access is needed for this step.

These third-party builds use the GNU GPL v3 or later. The Mac builds come from [Martin Riedl](https://ffmpeg.martin-riedl.de/). Windows uses [Gyan Essentials](https://www.gyan.dev/ffmpeg/builds/) with a [GitHub mirror](https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2). The preview shows each archive URL, byte count and SHA-256. Setup honors `HTTPS_PROXY`, retries interrupted transfers, verifies the digest before unpacking and checks both programs and all three caption filters before saving the pair.

To use Homebrew (`ffmpeg-full`) or winget instead, run `vibe-edit setup ffmpeg --method package_manager --confirm`. Linux uses the distribution package, for example `sudo apt install ffmpeg` on Debian or Ubuntu.

Whenever setup or the doctor verifies an FFmpeg that can draw captions and titles and none is saved yet, it records that binary and its ffprobe in `<app data>/toolchain.json` (the app data folder is listed under the managed Python environment below). The CLI, Studio, the MCP server and the desktop app read this file when they start, so the doctor, the app and every job use the same FFmpeg even when an app was opened from the Dock with a shorter PATH, or when the launcher puts Node's folder (which may hold a plainer FFmpeg) first on PATH. `VIBE_FFMPEG` and `VIBE_FFPROBE` still win when you set them. To pin a build yourself:

```bash
python3 -m engine.setup_tools pin-ffmpeg /path/to/ffmpeg   # refuses a build without the caption filters
```

### Hardware encoders

The doctor lists each encoder family FFmpeg was built with and encodes one test frame to prove it works on this machine:

| Family | Encoders | Where |
| --- | --- | --- |
| VideoToolbox | `h264_videotoolbox`, `hevc_videotoolbox`, `prores_videotoolbox` | macOS |
| NVENC | `h264_nvenc`, `hevc_nvenc`, `av1_nvenc` | NVIDIA GPUs (Windows, Linux) |
| Quick Sync (QSV) | `h264_qsv`, `hevc_qsv`, `av1_qsv` | Intel GPUs (Windows, Linux) |
| AMF | `h264_amf`, `hevc_amf`, `av1_amf` | AMD GPUs (Windows, Linux) |

"Compiled" means the FFmpeg build includes it; "usable" means the test frame encoded.

### Heavy jobs

Each server runs one heavy job at a time by default. Renders and speech passes wait their turn. To run more at once, set `VIBE_EDIT_MAX_HEAVY_JOBS` to a whole number from 1 to 4 before starting the server. Other values fall back to 1.

### Which encoder a render uses

On macOS Vibe Edit times a short test before it picks between the hardware encoder (VideoToolbox) and the software encoder (libx264). The faster one depends on the computer and on the picture: on a Mac with many cores the software encoder is often two times faster on a clean 4K recording, and close to level on camera footage with grain. Cuts, plan renders, grades, reframes and clip exports are tested on two seconds of the recording they read, and the answer is kept for that kind of recording for a month in `<library>/cache/encoder-choice.json`. Other renders use the answer from a generated test clip of the same size. Both encoders are set for constant quality, so a file from either one is about the same size and sharpness: clean footage stays small, and heavy grain makes a large file on both. If a hardware encoder refuses a render, the render runs again on the software encoder and that hardware encoder is left out for a day.

On Windows and Linux renders use the software encoder unless you turn hardware on. NVENC, Quick Sync and AMF settings are included but are not covered by this project's automated checks.

| Setting | Effect |
| --- | --- |
| `VIBE_ENCODER=auto` | Measure and pick. This is the default. |
| `VIBE_ENCODER=software` | Always the software encoder and software decode. |
| `VIBE_ENCODER=hardware` | Always a hardware encoder when one works. The only way to use NVENC, Quick Sync or AMF. |
| `VIBE_NO_HW=1` | The same as `VIBE_ENCODER=software`. |
| `VIBE_EDIT_SECTIONS=auto` | Reuse unchanged picture sections on cuts of 45 seconds or more with multiple kept pieces. Set `off` for a whole render or `on` to try shorter cuts too. |
| `VIBE_EDIT_SECTION_CACHE_GB` | Maximum GB of picture sections across the library. Each recording gets up to half. The default is 25% of the space available before section caching, up to 240 GB. The oldest unused sections go first. |

Section reuse needs a library, software encoding and decoding, and frame-aligned cuts on constant-rate 8-bit H.264 or HEVC footage in MP4 or MOV. Sound renders in one pass every time. If the picture timing or frame count fails verification, Vibe Edit renders the whole cut.

To see what your computer would use and the measured speeds, run this from the repo folder:

```bash
python3 -m engine.encode_choice 3840 2160 /path/to/recording.mp4
```

The reply names the file the answer was saved in (`cache`). Run from a terminal, that is a `vibe-edit` folder in the temporary folder, not the library, so the app measures again on its first render. Set `VIBE_EDIT_HOME` to your library folder first to save the answer where the app reads it.

### Speech and audio

| Tool | What it does | Install |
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

| Tool | What it does | Install |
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

| Tool | What it does | Install |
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

- `vibe-edit setup python-env --confirm` creates it with Python 3.12 or 3.11 and upgrades pip. Setup looks for those versions first (Homebrew, python.org, the `py` launcher on Windows) because speech packages often have no wheels yet for the newest Python. When only a newer Python is installed, the plan installs 3.12 first.
- `vibe-edit setup python-env --confirm --rebuild` recreates the environment from scratch. Use it when the doctor says the environment did not start, which happens when the Python it was built from was removed or upgraded.
- pip installs (`setup faster-whisper --confirm` and others) create it first when it is missing.
- The engine runs with the first of: `VIBE_EDIT_PYTHON`, the managed environment, `python3` on your PATH. After the environment is created, the running server switches to it.
- Overrides: `VIBE_EDIT_APP_DATA` moves the whole app data folder; `VIBE_EDIT_PYTHON_ENV` points at a different environment.
- On Debian and Ubuntu, `python3 -m venv` needs `python3-venv` (`sudo apt-get install -y python3-venv`).

## Node tools folder

Playwright and Three.js install into `<app data>/node-tools`, next to the Python environment, so renders work without a global npm install. Override it with `VIBE_EDIT_NODE_TOOLS`. HTML and Three.js renders resolve Playwright from that folder first, then from the global npm root.

If Playwright's own Chromium is missing but Chrome or Chromium is installed, renders use the installed browser and the install plan skips the Chromium download. Point at a specific browser with `VIBE_EDIT_CHROME`.

## Connect your AI

`vibe-edit setup-mcp` adds a `vibe-edit` MCP server to every AI app found on this computer, in the config file and format each app's documentation gives today, then installs the core skills into each app's skills folder. `--client <id>` connects one app, `--dry-run` shows the change without writing, and `--all-skills` installs every skill. `vibe-edit connect <client|all|detected>` does the same for a chosen target.

### The launcher

Every entry runs the same small launcher instead of naming a Node binary:

```json
{ "mcpServers": { "vibe-edit": { "command": "<Vibe Edit home>/bin/vibe-edit", "args": ["mcp"] } } }
```

The Vibe Edit home is `~/Library/Application Support/Vibe Edit` on macOS, `%LOCALAPPDATA%\Vibe Edit` on Windows and `~/.local/share/vibe-edit` on Linux (`VIBE_EDIT_HOME` moves it). On Windows the entry is `cmd /d /c <home>\bin\vibe-edit.cmd mcp`.

The launcher looks for Node.js 22.6 or newer each time it starts: `VIBE_EDIT_NODE` if set, then the stable Homebrew links (`/opt/homebrew/bin/node`, `/usr/local/bin/node`), then `node` on PATH, then Volta, asdf, mise, fnm and nvm, then `/usr/bin/node`. A version that is too old is skipped. An entry that named a versioned folder such as a Homebrew Cellar path broke as soon as Node was upgraded; the launcher does not. `vibe-edit launcher` writes or refreshes it, and the installer and setup do that for you.

Any MCP client that is not listed below takes the same generic entry. `setup-mcp` prints it with the real path.

**Two copies on one computer.** With the desktop app and a terminal install side by side, the launcher runs whichever copy last ran setup or repair. When it runs another working copy of the same version or newer, the doctor marks the AI apps `ok` and adds an `Info:` line that names the copy. An older copy is marked `!!`; `vibe-edit setup-mcp --repair` points the launcher at the copy you run it from. After any update, quit and reopen your AI apps so they load the new tools.

### Repair

`vibe-edit doctor` marks an AI app entry that will not start with `!!`, says why (for example, the Node binary it runs no longer exists), and prints `Repair: vibe-edit setup-mcp --repair`. Repair refreshes the launcher and rewrites every existing `vibe-edit` entry that is not current, in every app's config, including the older locations below. It backs each file up first, keeps your other servers and any keys you added to the entry, and leaves apps with no `vibe-edit` entry alone. A config file it cannot read or parse is reported and left as it was, and a Codex entry written inline or with dotted keys is reported instead of rewritten. Use `--dry-run` to see the list first, and `--client <id>` to repair one app only. MCP: `vibe_connect_agent { repair: true, target: "cursor" }`. HTTP: `POST /api/setup/clients/repair` with `{ "target": "cursor" }`.

### Where each app keeps its config

Checked against each app's documentation on December 16, 2026.

| Client id | Config file | Entry | Docs |
| --- | --- | --- | --- |
| `claude` (Claude Code) | `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) | `mcpServers.vibe-edit`, `type: "stdio"` | code.claude.com/docs/en/mcp |
| `claude-desktop` | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows `%APPDATA%\Claude\claude_desktop_config.json` (or the Store app's package folder), Linux `~/.config/Claude/claude_desktop_config.json` | `mcpServers.vibe-edit` | modelcontextprotocol.io/docs/develop/connect-local-servers |
| `codex` | `~/.codex/config.toml` (or `$CODEX_HOME`) | `[mcp_servers.vibe-edit]` | developers.openai.com/codex/mcp |
| `cursor` | `~/.cursor/mcp.json` | `mcpServers.vibe-edit`, `type: "stdio"` | cursor.com/docs/context/mcp |
| `vscode` (VS Code with Copilot) | `~/.copilot/mcp-config.json` (or `$COPILOT_HOME`) | `mcpServers.vibe-edit` | code.visualstudio.com/docs/agents/reference/mcp-configuration |
| `antigravity` | `~/.gemini/config/mcp_config.json` | `mcpServers.vibe-edit` | antigravity.google/docs/mcp |
| `grok` (Grok Build) | `~/.grok/config.toml` (or `$GROK_HOME`) | `[mcp_servers.vibe-edit]`; switch servers on and off with `/mcps` | docs.grok.com/build/features/mcp-servers |
| `windsurf` (Devin Desktop, formerly Windsurf) | `~/.config/devin/mcp_config.json` (Windows `%APPDATA%\devin\mcp_config.json`) | `mcpServers.vibe-edit` | docs.devin.ai/desktop/cascade/mcp |
| `gemini` (Gemini CLI) | `~/.gemini/settings.json` | `mcpServers.vibe-edit` | geminicli.com/docs/tools/mcp-server |
| `opencode` | `~/.config/opencode/opencode.json` or `opencode.jsonc` | `mcp.vibe-edit` (or `mcp.servers.vibe-edit`), `type: "local"`, `command: [...]` | opencode.ai/docs/mcp-servers |
| `zed` | `~/.config/zed/settings.json` (Windows `%APPDATA%\Zed\settings.json`) | `context_servers.vibe-edit` | zed.dev/docs/ai/mcp |

Older locations, updated only when they already hold a `vibe-edit` entry:

- VS Code's editor file, the user folder's `mcp.json` with `servers.vibe-edit` and `type: "stdio"`. If your VS Code still reads only that file, run **MCP: Open User Configuration** and add the entry the result prints.
- Windsurf's `~/.codeium/windsurf/mcp_config.json`. If vibe-edit does not appear in an older Windsurf build, add the same entry there.

`vibe-edit clients` shows every client, whether it is installed, the config path and whether `vibe-edit` is connected and current. Aliases: `claude-code`, `copilot`, `vs-code`, `devin`, `devin-desktop`, `grok-build`.

How writes work:

- **Idempotent.** A second run with the same entry changes nothing and makes no backup.
- **Backed up.** Before any change the old file is copied to `<file>.vibe-edit-backup-YYYYMMDD-HHMMSS`.
- **Other servers are never touched.** Only the `vibe-edit` entry is added or updated. Env vars and extra keys you added to it are kept, and `disabled` is cleared.
- **Comments survive.** JSONC files (VS Code's editor file, Zed, OpenCode) are edited in place, so comments and formatting stay. TOML tables keep their other keys and sub-tables.
- **Safe writes.** Files are written atomically, keep their permissions, and follow symlinks. New files are created readable by you only.
- **Dry run.** `--dry-run` (CLI), `dryRun: true` (MCP) or the first click in Studio shows the entry and the target file without writing.
- **Restart.** Each result says how to reload the client (for example, start a new Claude Code session and run `/mcp`).

### Skills

Setup and `setup-mcp` install the **core skills**, the six that cover one full edit:

| Skill | Covers |
| --- | --- |
| `vibe-edit` | The whole pipeline: first cut, review, master, colour, export |
| `vibe-edit-dialogue-pass` | Retakes, fillers and pacing in talking footage |
| `vibe-edit-audio-cleanup` | Noise, levels and loudness for the voice |
| `vibe-edit-captions` | Captions from the transcript, styled and burned in |
| `vibe-edit-feedback` | Turning review notes into edits |
| `vibe-edit-final-review` | The check before export |

`vibe-edit install-skills` installs the core set into every AI app found here that has a skills folder, plus `~/.agents/skills` when `~/.agents` exists (the shared folder most apps read; it is also the fallback). `vibe-edit install-skills all` installs every bundled skill. `--target <client|agents>` picks one folder and `--dry-run` shows the plan. An upgrade replaces only a copy it recognises as an earlier release, and first saves that copy in `<Vibe Edit home>/backups/skills/<time>/`. A skill you edited, or a folder with files of your own in it, is kept as it is and listed as kept. To take the new version of a skill you edited, move your copy aside and run the command again.

| Target | Folder |
| --- | --- |
| `claude` | `~/.claude/skills` |
| `agents`, `codex` | `~/.agents/skills` |
| `cursor` | `~/.cursor/skills` |
| `vscode` | `~/.copilot/skills` |
| `antigravity` | `~/.gemini/config/skills` |
| `grok` | `~/.grok/skills` |
| `windsurf` | `~/.config/devin/skills` |
| `gemini` | `~/.gemini/skills` |
| `opencode` | `~/.config/opencode/skills` |

Claude Desktop loads skills as uploads: zip a folder from `skills/` and add it in **Customize > Skills**. Zed has no skills folder. In both, the MCP tools `vibe_list_skills` and `vibe_get_skill` load any skill.

### Setup prompt

`vibe-edit setup-prompt` prints one prompt you can paste into any AI that has a terminal. Studio has the same prompt under **AI clients > Copy setup prompt**. It follows the five-minute path: install with `setup` (plan first, your approval, then `--confirm`), connect the AI, the dry run on the sample, then the first real job. It tells the AI to hand back any command that needs a password.

## Files on the Desktop, in Documents or on a drive (macOS)

macOS keeps Desktop, Documents, Downloads, iCloud Drive and external or network drives behind **Files and Folders** permission. When Vibe Edit cannot read a file there, it answers within two seconds with what happened and the fix instead of waiting on a probe:

> Open System Settings > Privacy & Security > Files and Folders, turn on Desktop Folder (or Documents Folder, Downloads Folder, Removable Volumes, Network Volumes, iCloud Drive) for the app that runs Vibe Edit (Vibe Edit, your terminal or your AI app), then try again. Or move the file to your Movies folder.

If macOS is showing a permission prompt behind other windows, the message says so: click **Allow** and try again.

## Studio

`vibe-edit serve` (or just `vibe-edit`) starts the Studio. When the port is already taken by a running Vibe Edit Studio, it prints that Studio's URL and opens it instead of failing. When another program holds the port, it names a free one to use with `--port`.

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
| Set up everything | `setup [--confirm] [--skip-sample] [--all-skills] [--rebuild]` | `vibe_setup_install { toolId: "setup" }` | `POST /api/setup/run` |
| Install one tool | `setup <tool\|recommended> [--confirm] [--rebuild] [--method m]` | `vibe_setup_install` | `POST /api/setup/tools/:toolId/install` |
| Follow an install or render | job log in the CLI output | `vibe_setup_check { jobId }` | `GET /api/jobs/:jobId` |
| Scaffold a starter | `scaffold <template> [--out] [--render]` | `vibe_scaffold_starter` | `POST /api/setup/scaffold` |
| Render a starter | `render-starter <dir> [--project id]` | `vibe_render_starter` | `POST /api/setup/starters/render` |
| List AI clients | `clients` | `vibe_setup_check { detail: true }` | `GET /api/setup/clients` |
| Connect AI clients | `setup-mcp [--client id] [--dry-run]`, `connect <client\|all\|detected>` | `vibe_connect_agent` | `POST /api/setup/clients/:clientId/connect` |
| Repair AI client entries | `setup-mcp --repair [--client <id>] [--dry-run]` | `vibe_connect_agent { repair: true, target? }` | `POST /api/setup/clients/repair` |
| Write the launcher | `launcher [--dry-run]` | | |
| Install skills | `install-skills [all] [--target t] [--dry-run]` | `vibe_install_skills` | `POST /api/setup/skills/:target/install` |
| Setup prompt | `setup-prompt` | `vibe_setup_check { detail: true }` | `GET /api/setup/prompt` |

`doctor` exits with code 1 when Vibe Edit is not ready, so it works in scripts. `vibe-edit connect-mcp` still works and does the same as `connect`; `vibe-edit repair-mcp` is the same as `setup-mcp --repair`.

### Speech recognition

Use `vibe-edit cut recording.mp4 --language es` or set the project language to a two- or three-letter code your model supports. The default is `auto`. For non-English speech, spoken markers and English filler and restart detection are off. Pauses, breaths and repeated takes still work.

Set `VIBE_EDIT_TRANSCRIBER` before starting the server or CLI. The choices are `auto` (tries `mlx-whisper`, `faster-whisper`, then `whisper-cli`), any one of those names, `none` for sound alone, or `command`. Use `VIBE_WHISPER_MODEL` for the first two or `VIBE_WHISPER_CPP_MODEL` for a local whisper-cli model file. Run `vibe-edit doctor` to see the selection.

For a trusted local recognizer, set `VIBE_EDIT_TRANSCRIBER=command` and `VIBE_EDIT_TRANSCRIBER_COMMAND='python3 /path/to/read_words.py {language} {wav}'`. Use POSIX quoting on every platform, including Windows (use forward slashes and quote paths with spaces). No shell runs. The engine replaces the placeholders after splitting the arguments and appends the WAV path if omitted. The input is mono 24 kHz PCM. The time limit is 60 seconds plus three times the clip length.

Write one UTF-8 JSON object to stdout and diagnostics to stderr. Return the actual language code and words in start order. Use seconds relative to this WAV, with 0 <= start < end <= clip length. Confidence is optional, from 0 to 1. Return an empty list for silence. This test script checks the connection with one fixed word. Replace that part with your recognizer.

```python
import json
import sys
import wave

language, path = sys.argv[1:]
with wave.open(path) as audio:
    duration = audio.getnframes() / audio.getframerate()
word = {"text": "hello", "start": 0.32, "end": 0.61, "confidence": 0.93}
words = [word] if duration >= word["end"] else []
print(json.dumps({"language": "en" if language == "auto" else language, "words": words}))
```

To check raw recognition without a cut, run `vibe-edit transcribe recording.mp4 --language es --out words.json`. It prints JSON and optionally saves it to a new file. Each entry in `words` has `word`, `start`, `end` and `confidence`. Recordings longer than 20 minutes use overlapping blocks of about five minutes. Rerun the same command to reuse finished blocks.
