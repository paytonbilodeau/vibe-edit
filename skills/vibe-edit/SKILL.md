---
name: vibe-edit
description: Edit recorded videos end to end with Vibe Edit's local 3-tab pipeline (single-pass acoustic cutting, free 4-mic audio mastering, auto-Log color grading, motion graphics library, deterministic QA, and NLE export) using your existing AI subscription.
---

# Vibe Edit: Open AI Video Editing Skill

Use this skill when editing a recorded talking-head, tutorial, YouTube video, or short-form clip inside a Vibe Edit workspace via MCP (`vibe-edit`) or the local CLI (`vibe-edit`).

## Core Pipeline (3 Strict Stages)

Never jump straight to motion graphics before locking the A-cut.

### Stage 1: First cut (Tab 1)
1. Confirm the four starter settings from the user or project config:
   - **Cut Level**: `conservative` (keeps natural breathing room, cuts mistakes/dead air), `balanced` (default clean YouTube/short pacing), or `tight` (fast-paced short-form).
   - **Mic Profile**: `no_mic`, `wireless`, `dynamic`, `shotgun`, or `off`.
   - **Color Grade**: `off`, `light`, `normal`, or `heavy` (plus optional `.cube` LUT).
   - **Aspect Ratio**: `16:9`, `9:16`, or `1:1`.
2. For large videos, use a local path in place. Browser uploads use a streamed local copy. Keep sources unchanged and verify the intended workspace before editing.
3. Call `vibe_run_first_cut` (or `POST /api/projects/:id/first-cut`).
3. Verify the engine ran:
   - Room-tone-adaptive sound detection (never a fixed global dB threshold).
   - Spoken marker stripping (`"cut cut"`, `"full stop restart"`, `"command ... command"`).
   - Single-pass FFmpeg `filter_complex` concat (prevents ~20ms/cut cumulative AAC lip-sync drift).

### Stage 2: Review, Cut Lock & Mastering (Tab 2)
1. Present the first cut (`v1`) and join/breath diagnostics (`joinMetrics`) so the user can review at `1x–3x` speed.
2. Check the first and last lines against the original and listen across every suspicious join. Discard invented text only with audio evidence. Use the current version’s clock for notes. Restore the reviewed media to apply older notes.
3. Apply any queued timestamped notes or restored cut ranges via `vibe_toggle_cut_range` and `vibe_add_note` / `vibe_resolve_note`. Never silently discard spoken segments the user asked to restore.
   - When `cutsPending` is true the preview still shows the earlier render. Use **Render changes** or POST `/api/projects/:id/apply-cut-feedback` with `{"noteIds":[]}` to hear the new version before asking for approval. Reset only the pending changes with `POST /api/projects/:id/reset-cuts` when requested.
   - Check the version ID, removed duration and words on both sides of the join. Confirm intentional pauses survived. A saved note alone does not change footage.
4. Once the user locks the cut (`vibe_lock_cut_and_master`), run **one deterministic mastering pass**:
   - **Free 4-Mic Local Audio Mastering**: `-6 dB` headroom -> DeepFilterNet3 (or FFmpeg `arnndn`/`afftdn` fallback) -> mic-matched HPF, vocal body/presence EQ, de-ess, compression -> two-pass loudness measurement + fixed linear gain (`volume=<gain>dB`) + lookahead true-peak limiter (`-2.0 dBTP`) -> `-16.0 LUFS` mono `48 kHz` (`aac_at` on macOS). Never use FFmpeg `loudnorm` dynamic output mode on speech.
   - **Color Grading**: Auto-detect Log profiles (`S-Log3`, `Apple Log`, `D-Log M`, `V-Log`, `C-Log`) before applying the chosen grade tier or user `.cube` LUT.

### Stage 3: Motion Graphics, Style Locking & Final QA (Tab 3)
1. For videos longer than 2 minutes, lock visual taste on the **first 60 seconds** (`sixtySecondTest: true`) before planning or rendering the full timeline.
2. Choose beats from the live **Motion Graphics Library** (`vibe_list_motion_library`, `vibe_curate_template`) using the locked Style (`vibe_save_style_pack`), plan beats (`vibe_plan_beats`), and render (`vibe_render_motion`).
3. Obey pacing anti-slop laws:
   - Never stack more than 2–3 consecutive motion graphics without returning to clean A-roll breathing room.
   - Author motion scenes at `1080p` logical CSS/canvas coordinates and render final plates at target resolution (`1080p` or `4K`).
   - Place SFX selectively (max 1–2 cues per 30s, mixed `-14` to `-18 LU` below dialogue).
4. Check `version.qa`. Review any flash frames, blank opening or audio flags. The export check allows ±1 LU around −16 LUFS and a true peak at or below −1 dBTP. Stream timing alone cannot establish lip sync. Without a text layout, report safe zones as unchecked.
5. Use `vibe_export_deliverable` for MP4, alpha plates, FCPXML, OTIO, SRT, VTT or WAV. Confirm a playable file, caption cues or timeline frame count before handing it off. If QA flags an MP4, describe the flag. A successful export alone cannot approve the cut.

## Safety & Learning Rules
- Keep renders outside cloud-synced folders (OneDrive / iCloud Desktop) when possible to avoid file-lock stalls.
- Whenever a user promotes a feedback note via the **Bike Method** (`what failed` / `why it hurts` / `permanent rule`), persist it to `.vibe-edit/rules.md` with today's date and read `.vibe-edit/rules.md` before every new edit.
- Keep all private credentials, API keys, and local media paths strictly local. Never upload user footage externally without explicit consent.
