# Set up Vibe Edit

Most people only need [one sentence](../README.md#start-here). The instructions here are for the local AI running that request. Use a fresh temporary directory for downloads. Every command in this guide runs as the current user.

## Install the stable release

1. Identify the host and platform from the active session. Supported configuration targets are `codex`, `claude`, `claude-desktop`, `cursor`, `vscode`, `gemini`, `antigravity`, `grok`, `opencode`, `windsurf` and `zed`. Use `cli` for any host that is not on that list, such as T3 Code or the ChatGPT desktop app, and for locked configuration or terminal-only access. Editing works the same way in that chat. These are file adapters. Verify live tool access separately.
2. Fetch [latest stable release metadata](https://api.github.com/repos/paytonbilodeau/vibe-edit/releases/latest) over HTTPS. Require a published, non-prerelease `vMAJOR.MINOR.PATCH` tag and the `vibe-edit-runtime.tar.gz` asset. Use the matching `install.sh` or `install.ps1` from that release. Check the downloaded script's SHA-256 against its `digest` in the metadata. Compare it to the same file at `https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/TAG/scripts/FILENAME` with the actual tag and filename substituted. Confirm its version and runtime hash match the release. Do these checks yourself and read the file before running it. Do not hand the script to the creator to approve. If any check fails, keep the current installation untouched. Never pipe downloaded text straight to a shell.
3. In the temporary directory run **one** of the commands below. Replace `codex` with the selected ID. Do not pass `--basic` or `-Basic` unless the request calls for a lightweight setup. Avoid extra options, setup wizards and unrelated tools.

**macOS and Linux**

```sh
sh ./install.sh --client codex
```

**Windows PowerShell**

```powershell
& .\install.ps1 -Client codex
```

The installer verifies the pinned runtime before extracting it. A suitable Node.js and Python installation can be reused. Otherwise it downloads private copies for supported macOS, Linux and Windows systems. Basic setup checks FFmpeg and FFprobe, makes a real cut and returns a stable launcher. Full setup adds a managed speech environment, downloads model weights on first use and verifies spoken words on a second clip. Allow enough time and disk space for the model, about 1.6 GB on Apple silicon and about 0.5 GB elsewhere for the speech weights alone. Tell the creator once that this download is running, then continue. A quiet progress line is normal, not a hang. A slow connection can take longer.

The engine lives in `~/.local/share/vibe-edit-agent` on macOS and Linux or `%LOCALAPPDATA%\Vibe Edit Agent` on Windows. Use `VIBE_EDIT_DIR` only for a dedicated installation folder. No Git clone, npm install, shell profile edit or separate editor is required. The host can use the returned `launcher` immediately.

## Confirm readiness

Use the **absolute launcher path** from the JSON in place of `vibe-edit`, including in later sessions. If you need to find it again, look for `bin/vibe-edit` (Windows `bin\vibe-edit.cmd`) under the [local library](UPDATES.md#your-library). Use argument arrays and literal paths.

```sh
vibe-edit --version
vibe-edit doctor --basic --json
vibe-edit tool vibe_status '{}' --json
```

- Verify the same release version, library, a successful basic report and a readable, nonempty `basic.sample.outputPath`. A basic setup can make local cuts without word timing. Do not claim transcription on the strength of an acoustic cut.
- For full setup require `speech.speechVerified` and `speech.sample.words` above zero. For interrupted speech setup, use `vibe-edit setup --confirm --json` to retry. For a setup report made directly by the CLI the fields are `speechVerified` and `sample.words`. Keep working with the available tools. Read the reported fix before doing anything else.
- A saved connection may need a fresh agent session. Check `vibe_status` in the host when available. Until then, use `vibe-edit tool NAME JSON --json`. Read a recipe from `skillsPath` or use `vibe_get_skill`. Do not delay the first edit for a restart.
- Finish the [Sunday update step](WEEKLY.md) now using the same host, model and effort. Check for an existing task first. A returned plan alone means **pending**. Verify the scheduler's own record or clearly report next-use checks.
- Tell the creator what passed in plain language and give them one line to send next, as in step 6 of [AGENTS.md](../AGENTS.md). Proceed at once with footage they already supplied.

## Permissions

Use the permissions already granted. A local agent needs to run the installer and editing commands, download dependencies, write its library and read the chosen files. An AI can ask for a specific blocked permission, then resume. When it cannot modify its configuration, use the CLI. No extra access is needed to continue that route.

For fewer interruptions, consider auto-approval for this trusted workspace. In a dedicated sandbox with no private files, you can choose a bypass or full-access mode for hands-off editing. It can also authorize unrelated changes. On an everyday computer, prefer access to the project folder. Browser and computer control are optional for workflows that actually use them. Standard editing needs no Full Disk Access. Keep the creator's settings as they are and skip this advice during routine setup.

## Repair one connection

Preview `vibe-edit setup-mcp --client codex --all-skills --dry-run --json` for the chosen client. Use the same command without `--dry-run` only for the authorized connection. Preserve an existing user choice to disable an integration. If a config cannot be edited safely, leave it alone and continue with the launcher. Reinstalling the official release preserves earlier versions, custom skills and the project library.

## Optional tools

Use the [toolbox guide](TOOLBOX.md) to check public stars, review risks and get one clear yes for the named extras before installation.

Read [the setup skill](../skills/vibe-edit-creative-stack/SKILL.md) for install plans. Start with `vibe-edit doctor --all --json`. Preview `vibe-edit setup TOOL` and apply a free, necessary and authorized tool with `--confirm`. Verify with a small local task before using it on the project. After the core setup passes, suggest the few that fit this creator with the [toolbox](../skills/vibe-edit-toolbox/SKILL.md). A missing optional tool is never a setup failure.

| Need | Start with | Optional route |
| --- | --- | --- |
| Graphics | Built-in titles, overlays, transform and transition tools | HyperFrames, Remotion under its license, Three.js or Blender |
| Reference analysis | A supplied local file, the reference study and timed frames | A connected REA Video workflow, or yt-dlp for permitted public excerpts |
| Source research | Creator-supplied evidence and [source checks](SOURCES.md) | Agent Reach on a permitted public source. REA can help inspect the creator's own software when relevant. |
| Cover art | A strong extracted frame or the host's included image tool | An approved source provided by the creator |
| Finishing | Local CPU or available hardware encoding | [Editor handoff and remote compute](COMPUTE-OFFLOAD.md) when the creator asks |

Only optional headless graphics renderers may need a browser engine. Do not start a browser UI, sign in, upload footage or purchase compute. Hardware and account features vary. The standard path uses no additional paid API.

### Additional research and reference tools

A URL to another project is a starting point for inspection. Use an existing authorized tool first. If the creator requests an extra, check the current upstream instructions, license and dependencies. Install a reviewed version in a separate environment. Keep it outside the release and its Python environment. Never make it a prerequisite for a cut.

- **REA Video.** Start with the built-in reference study. For deeper shot analysis, review the [CLI and workflow](https://github.com/JuneYaooo/rea-video). Install its Python project at a verified revision in an isolated environment. Its general installer can link skills into multiple AI clients, so skip that step. Check `rea-video --help`, use an approved local sample and compare the first and last reported shots to the original. Skip generation, API calls and uploads. If the creator asks about [REA](https://github.com/morluto/rea), that separate project is for software analysis. It is unnecessary for video references.
- **Agent Reach.** Use the [official local installation guide](https://github.com/Panniantong/Agent-Reach/blob/main/docs/install.md). The package with the same name on PyPI is unrelated. Verify the official release, run its own setup in isolation and enable only the requested public channel. Keep account cookies, login, paid channels and unrelated skill directories out of scope. Test one public source and compare its title and date with the original. If unavailable, continue with the creator's file or an approved transcript.
- **Native image generation.** Check the current host's image tool and usage limits before generating a requested cover. Work from the brief and only share authorized inputs. Save a separate version, check the small preview and compare it to a real frame with the same title. If the tool is missing, keep the frame and a precise shot list.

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

Contributors with a source checkout can see what a computer would use and the measured speeds by running this from the repository folder:

```bash
python3 -m engine.encode_choice 3840 2160 /path/to/recording.mp4
```

The reply names the file the answer was saved in (`cache`). Run from a terminal, that is a `vibe-edit` folder in the temporary folder, not the library, so the app measures again on its first render. Set `VIBE_EDIT_HOME` to your library folder first to save the answer where the app reads it.

## Managed Python environment

Speech and vision packages go into a private virtual environment, never into the system Python. The managed environment lives here.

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
- On Debian and Ubuntu, `python3 -m venv` needs the `python3-venv` package, which only an administrator can install. Without it, finish basic setup, tell the creator that package name and carry on with everything that does not need speech.

## Node tools folder

Playwright and Three.js install into `<app data>/node-tools`, next to the Python environment, so renders work without a global npm install. Override it with `VIBE_EDIT_NODE_TOOLS`. HTML and Three.js renders resolve Playwright from that folder first, then from the global npm root.

If Playwright's own Chromium is missing but Chrome or Chromium is installed, renders use the installed browser and the install plan skips the Chromium download. Point at a specific browser with `VIBE_EDIT_CHROME`.

## Client files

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

### Skills

The release installer requests the full skill set for the selected client. For a preview of a targeted refresh use `vibe-edit install-skills all --target codex --dry-run`. Customized files remain in place.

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

Use the MCP prompts, `vibe_list_skills` and `vibe_get_skill` when a host has no skills folder.
