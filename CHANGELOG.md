# Changelog

All notable user-facing releases of Vibe Edit are documented here.

## [3.1.0] - 2026-12-16

### Check a graphic before rendering it
- **Layout preview:** `vibe_render_html_graphic` takes `previewOnly: true` to capture a few sample frames in seconds without encoding the video (`checkTimes`, by default at 15%, 50% and 85% of the graphic). It reports content that overflows the frame, elements clipped at the edge, broken images, missing fonts, empty frames, and page or console errors, and saves a contact strip.
- **On the real footage:** With `overSec`, the samples are placed over the project's video at that second, so placement can be checked against the shot before a full render. The motion and 3D skill now runs this preview first.
- **Clean failures:** A failed or cancelled HTML or Blender render removes its partial output. The browser always closes and releases its video decoders, even when a render fails.

### Transcription
- **GPU when available:** faster-whisper uses a supported NVIDIA GPU when one is present and falls back to the CPU automatically if the GPU fails to start or fails mid-run. `VIBE_WHISPER_DEVICE` (`auto`, `cuda` or `cpu`) overrides the choice.
- **whisper.cpp recovery:** Stale output is cleared before each run, and a crash is retried once on a single thread.

### Frame-accurate transitions
- Transitions, punch-ins, J and L cuts, multicam slices, edit-plan pieces and motion plates keep their frame rate and their last frame on FFmpeg 7.1. The rate is set after the last timestamp change, and scaling happens after the rate is set.

### Safety and reliability
- **Imported web files cannot run in Studio:** Imported HTML, SVG, XML and script files are served as downloads under a strict sandbox policy.
- **Stopping stops everything:** On macOS and Linux, cancelling a job stops its whole process tree (FFmpeg, Chromium, Blender), not only the engine. Stopping `vibe-edit serve` cancels its running jobs, so no render keeps running after the server exits.
- **Job history is written first:** A finished job is on disk in the job history before anything waiting on it continues.
- Concurrent waveform requests for the same project share one decode.
- The desktop app reads the server health check as JSON and waits up to 10 seconds for a cold start.

## [3.0.0] - 2026-12-16

### Cutting that keeps every word
- **Cuts follow the real sound:** Each word's end grows to its measured decay. Stop consonants keep their release even after a short closure tick, and soft onsets (`h`, `f`, `s`, `w`) are kept. Breaths are not mistaken for releases.
- **Sentence ends get room:** After a sentence ends, the cut keeps a short tail of air (0.12 s Tight, 0.18 s Balanced, 0.25 s Conservative), so joins no longer sound rushed.
- **Pauses are cut after padding:** Long pauses are measured and shortened after word padding is applied, with their own tail margin, so the Tight level trims air without clipping endings.
- **Redo removal:** When a spoken retake marker (such as "cut cut") follows a short fragment and the next sentence rewords the previous one, the whole first attempt is removed, not just the fragment.
- **Measured against 1.5.2 and 2.0.0:** On five real recordings at Tight, clipped word endings fell from 6, 9, 7, 10 and 3 (1.5.2) and 0, 1, 1, 3 and 0 (2.0.0) to at most 1 per recording, and in the final blind listening round the new cuts were preferred in all three pairs.

### Cut review, tighten, fit, hooks and sponsors
- `vibe_review_cut` checks the current cut before export: joins inside running speech, the same word on both sides of a join, a dropped final line, a mid-sentence ending, long kept pauses and tiny kept pieces, each with a source time, severity and plain message.
- `vibe_tighten_range` shortens pauses in a chosen range only. `vibe_fit_length` reaches a target length by dropping whole low-value sentences while protecting the opening and closing lines.
- `vibe_find_hooks` ranks cold-open lines from later in the video, and `vibe_find_sponsor_segments` finds sponsor reads with where to segue in and where to return.
- Studio's new **Checks** panel runs all of these and seeks to each flagged moment. New skills: `/final-review`, `/tighten-pauses`, `/sponsor-segue`.

### Audio
- **Even levels:** Each spoken phrase rides toward one level (median-referenced, limited to plus or minus 6 dB, with a dead band) with gain moves placed in the pauses and a limiter on the output. Video is copied untouched. `vibe_measure_levels` reports the spread first. Available in Studio Checks, MCP, CLI (`levels`, `even-levels`) and the new `/even-levels` skill.
- **Mono stays mono:** Transitions, J and L cuts, and picture in picture keep a mono dialogue track mono.

### One library, live in Studio
- Studio, the desktop app, the CLI and every MCP client share one library folder. A running server announces itself in `server.json`, and edits made by any AI appear in the open Studio within a second or two.
- `vibe-edit migrate` brings projects from older per-folder libraries. `vibe-edit diagnose` writes a problem report with no media or transcripts.
- Each bundled skill is also an MCP prompt.

### Sources, imports and deliverables
- Project assets (copy, link or reference), link import, watch folders, caption import (SRT and VTT), web page capture (headless Chrome when Playwright is not installed), openly licensed image search with attribution, local narration voices, and clip fetches from public video pages, all marked for review where the license needs a look.
- New exports: Premiere XML, chapters with a description block, size estimates and `.3dl` LUTs.

### Edit plan and mixes
- One reviewable timeline of edits per mix: zooms, B-roll, graphics, captions, titles, transitions, speed, music and sound effects, pinned to source words so they survive cut changes.
- Keep, reject or reopen each edit, preview before and after, undo and redo up to 50 steps, validate, and render the whole plan in one pass. Separate mixes for 16:9, 9:16 and other formats.
- Studio's **Edits** view in Finish reviews the plan.

### Setup
- Per-platform detection grouped by Core, Speech and audio, Motion and 3D, Framing and sources, and AI clients, with versions and what each tool unlocks.
- Installs are dry runs until confirmed. Steps that need a password hand back the exact command. Large apps link to their official downloads.
- One-command starters for HTML, Three.js, Blender, HyperFrames and Remotion each render a 3 second test plate. `connect` adds the MCP server to Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Grok, VS Code, Windsurf and Zed, with a backup of any changed config.

### Tools and tests
- 106 MCP tools (from 66) with read-only, destructive and open-world annotations on every tool, and 32 skills.
- `scripts/smoke_all_tools.mjs` calls every MCP tool against a real project (99 pass, the rest need optional tools or `--network`).

## [2.0.0] - 2026-12-15

### Articulation-Safe Cutting & Automatic Best-Take Picker
- **Fixed tight cut clipping:** Upgraded the `tight` cut profile to protect trailing word endings, fricatives (`/s/`, `/f/`, `/sh/`, `/th/`), soft onsets (`/h/`, `/f/`, `/s/`, `/w/`), and stop-consonant release bursts (`/t/`, `/k/`, `/p/`, `/d/`, `/b/`, `/g/`) by scanning past 40-75 ms stop closures against room-tone-adaptive thresholds.
- **Automatic multi-take detection & best-take scoring:** Groups consecutive retakes and false starts, picks the cleanest complete take using completeness, pacing, energy stability, and filler penalties (while preserving intentional rhetorical repetition), and lets you swap takes in 1 click inside Studio Review, MCP (`vibe_select_take`), or CLI.
- **Join audit & repeat checker:** Added `audit_joins` (real source RMS strips per cut join) and `check_repeats` (remaining duplicate phrases, long pauses, or short kept slivers), plus configurable half-sine join crossfades (`--fade-ms`).

### Color Grading, Camera Log Math & Digital Scopes
- **15 mathematical camera Log curves & gamut matrices:** Supports Sony S-Log / S-Log2 / S-Log3, Apple Log, Panasonic V-Log, Canon C-Log / C-Log2 / C-Log3, Nikon N-Log, Fujifilm F-Log / F-Log2, ARRI LogC3 / LogC4, and DJI D-Log / D-Log M compiled into tetrahedral 33x33x33 `.cube` LUTs.
- **Parametric Look engine & 7 curated presets:** `clean_rec709`, `warm_editorial`, `crisp_studio`, `film_matte`, `teal_orange`, `moody_dark`, and `high_contrast_mono`, plus custom `.cube` LUT compilation (`create-lut`) and shot-to-shot reference color matching (`color-match`).
- **Digital color scopes:** Measures luma quantiles, black/white clipping percentages, RGB tone casts, skin-tone vector angle and coherence, plus Waveform, RGB Parade, Vectorscope, and Histogram scopes in Studio, MCP, and CLI.

### Audio Pro Suite
- **6 microphone profiles + hum notch:** Added `podcast` and `broadcast` mastering profiles alongside `no_mic`, `wireless`, `dynamic`, and `shotgun`, automatic 50/60 Hz mains hum Goertzel detection + surgical notch filtering, optional `--declick` and `--dereverb`, and configurable target LUFS.
- **Sync, ducking, beats & loudness audit:** Added 50 Hz cross-correlation audio sync with clock-drift measurement, speech-driven music ducking (`duck`), tempo/beat/downbeat detection (`beats`), and loudest/quietest speech moment loudness auditing (`loudness`).

### AI Visual Inspection, Video Ops & 3D Graphics
- **AI visual inspection tools:** Contact sheets (`uniform`, `scene`, `activity` with automatic Log/HDR preview), single frame/crop extraction, paired sound + picture strips, eye-line face detection, screen-activity wait detection, and lip-sync drift checks.
- **Video operations & repurposing:** Eye-line-anchored punch-in and aspect reframing (`16:9`, `9:16`, `1:1`, `4:5`, `WxH`), PiP and split-screen compositing, 8 transition styles, speed ramps, J-cut / L-cut split edits, audio-synced active-speaker multicam switching, safe-zone burned captions, standalone Shorts clip extraction, and CMX 3600 EDL export.
- **HTML / Three.js & Blender 3D renderers:** Deterministic frame-by-frame Playwright/Chromium renderer (`window.vibeSeek(sec)`) for HTML/Canvas/Three.js ProRes 4444 alpha plates, plus headless Blender CLI rendering for `.blend` files and Python `bpy` scripts.

### 65 MCP Tools, Complete CLI, Creative Stack Setup & 28 Portable Skills
- **65 MCP tools & full CLI:** Expanded `@vibe-edit/mcp` from 18 to 65 annotated tools, and upgraded `vibe-edit` CLI with direct commands (`cut`, `audit`, `master`, `grade`, `color-analyze`, `color-match`, `create-lut`, `sync`, `duck`, `beats`, `loudness`, `contact-sheet`, `frame`, `punch-in`, `pip`, `transition`, `speed-ramp`, `split-edit`, `multicam`, `captions`, `clips`, `render-html`, `render-blender`, `qa`, `doctor`, `setup`, `scaffold`, `skills`, `install-skills`, `connect-mcp`) plus `vibe-edit tool <name> '<json>'` to call any MCP tool from the terminal.
- **Creative Stack setup drawer & scaffolders:** Detect, install safely without sudo, and scaffold starters for FFmpeg, Python 3, Node.js, Whisper, Silero VAD, DeepFilterNet3, Earshot, HyperFrames, Remotion, Three.js, Blender, Playwright, Chromium, OpenCV, Pillow, yt-dlp, and DaVinci Resolve.
- **28 portable workflow skills:** Shipped 28 skills in `skills/` with one-click installation to Claude, Codex, Antigravity, Cursor, OpenCode, `~/.agents`, or all clients, plus Grok CLI MCP configuration.

## [1.5.2] - 2026-12-14

- Save an unchanged master without repeating picture and sound checks. Exports verify the staged file against the version checksum, retain warnings and run fresh checks if the audio profile changes.
- Speed up SRT and VTT exports on long timelines while preserving word order and overlapping cuts.

## [1.5.1] - 2026-12-12

- Use the same frame rate from planning through export when proxy timestamps vary slightly. Avoid adding a frame at every cut when opening earlier projects.

## [1.5.0] - 2026-12-12

- Choose one video to start. Stream large local imports with progress and cancellation, or open an existing path in place.
- Find the next transcript match with Enter. Reduce invented closing lines in MLX Whisper and keep uncertain speech when the audio supports it.
- Scope notes to matching media and restore the correct master, graphics and metrics from history.
- See exports beside the player. Save checked files atomically, reject empty captions and distinguish unavailable safe-zone checks.
- Preserve frame counts across rounding, mastering and timeline exports. Protect outer trim edges.
- Restrict the preview route to project media and give desktop launches their own server.

## [1.4.1] - 2026-12-12

- Seal the full macOS application bundle with an ad hoc signature, including the local Studio runtime.
- Verify the signature and bundled server on both Mac architectures during release.

## [1.4.0] - 2026-12-12

- Open Field Notes to try two real edits with original music and timed titles.
- Find a phrase in context. Audition the original audio, jump to the edit and see exactly which gaps came out.
- Render or reset pending trims. Mastering includes range changes and new versions restore the matching cut list.
- Desktop installers now include the Studio server, Python engine, sample and runtime packages. Node.js 20+, Python 3, FFmpeg and ffprobe are required.
- Block cross-site API reads, isolate uploaded files and pin CI actions.

## [1.3.1] - 2026-12-12

### Desktop Packaging Fix
- **Tauri build command isolation:** Fixed `beforeBuildCommand` and `beforeDevCommand` in `apps/desktop/src-tauri/tauri.conf.json` to invoke dedicated `build:frontend` and `dev:frontend` scripts targeting the workspace root, eliminating recursive `tauri build` invocations during desktop bundling across macOS, Windows, and Linux.
- **Linux AppImage runner safety:** Set `APPIMAGE_EXTRACT_AND_RUN=1` in the desktop release workflow for reliable headless Linux bundling.

## [1.3.0] - 2026-12-12

First tagged desktop and Studio release of Vibe Edit.

### Audio & Color Engine
- **Measured pre-leveling audio mastering:** Measures full-band room tone and `>4 kHz` hiss before loudness leveling, projects post-gain noise floors, automatically bypasses clean studio mics, caps noise reduction below speech, and verifies finished mix LUFS, noise floor, hiss floor, and SNR.
- **HDR-to-Rec.709 tonemapping:** Automatically tonemaps PQ (`smpte2084`) and HLG (`arib-std-b67`) footage to Rec.709 before applying the look, with a source badge (`PQ to Rec.709` or `HLG to Rec.709`) in Studio when active.
- **Strict `.cube` LUT validation:** Refuses `--lut` unless `--level heavy`, validates suffix, size cap, and LUT headers, and stages LUT bytes cleanly outside caller paths.
- **Reliable re-render & encoding:** Drops sub-frame kept slivers before single-pass concat so tiny spans cannot fail exports, adds subprocess timeouts, and automatically falls back from hardware encoding to CPU `libx264` on encode failure.

### Studio & Tauri 2 Desktop App
- **Zoomable Review waveform:** Added `1x / 2x / 4x / 8x` zoom controls and `Cmd/Ctrl + wheel` playhead-centered zoom, and fixed canvas/observer re-creation during playback.
- **Inline revision strip:** Added compact Tab 2 version switching (`v1..vN`) with `-% trimmed` deltas, one-click restore, and locked-master LUFS/SNR readout.
- **App-wide interface zoom:** Added persistent `85%-125%` UI zoom (`Cmd/Ctrl + = / - / 0`), documented in the `?` shortcuts modal and wired to the native macOS `View` menu (`Zoom In`, `Zoom Out`, `Actual Size`).
- **Live job cancellation:** Added `POST /api/jobs/:jobId/cancel` and a Studio `Cancel` control with clean subprocess teardown.
- **Desktop server verification:** Tauri desktop shell now verifies `GET /api/health` returns Vibe Edit JSON before attaching to an existing local port.

### Security & Stability
- **Path & origin hardening:** Enforced canonical `realpath` symlink-escape checks and malformed-URI rejection across media, export, static, and SFX routes; added loopback `Origin` CSRF checks on state-changing `/api/*` endpoints and WebSocket `/ws` upgrades; blocked prototype-pollution keys on SFX lookups.
- **Resource guards:** Added a `250 MB` free disk-space pre-flight check before heavy renders and capped completed-job history retention.
