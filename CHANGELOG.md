# Changelog

All notable user-facing releases of Vibe Edit are documented here.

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
