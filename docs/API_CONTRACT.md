# Vibe Edit Local HTTP, WebSocket & MCP Contract

All endpoints are served by `@vibe-edit/server` on `http://127.0.0.1:<port>` (default `4173` in prod, `4174` API in Vite dev proxy). Types are strictly defined in `@vibe-edit/shared` (`packages/shared/src/types.ts`).

## 1. Projects & Media
- `GET /api/health` -> `{ ok: true, version: "1.0.0", port: number, workspaceRoot: string }`
- `GET /api/projects` -> `{ projects: ProjectState[] }`
- `POST /api/projects` -> Multipart file upload (`video` file + `name`, `config` JSON) OR JSON `{ name, sourceVideoPath, config }` -> `201 { project: ProjectState }`
- `POST /api/projects/sample` -> Generates a real local 9.5s sample clip with pre-seeded word timings and returns `201 { project: ProjectState }`
- `GET /api/projects/:id` -> `{ project: ProjectState }`
- `PATCH /api/projects/:id/config` -> Partial `ProjectConfig` -> `{ project: ProjectState }`
- `GET /api/projects/:id/media/*` -> Byte-range streaming (`Accept-Ranges: bytes`, `206 Partial Content`) for source video, versions, audio previews, and annotated PNGs.
- `GET /api/projects/:id/waveform` -> `{ peaks: number[], durationSec: number, sampleRate: number }` (lightweight 1000-bucket normalized peak array for interactive timeline scrubbing)

## 2. Tab 1 & Tab 2: Cutting, Review, Audio DSP & Color Mastering
- `POST /api/projects/:id/first-cut` -> `{ config?: Partial<ProjectConfig> }` -> `202 { job: JobStatus }`
  - Runs local transcription (Whisper/fallback) + `sounddet.py` room-tone adaptive cut engine + `join_tighten` + `check_breaths` + `check_boundaries` + single-pass FFmpeg assembly -> creates `v1` (`stage: "first_cut"`), populates `words`, `cutRanges`, `joinMetrics`.
- `PATCH /api/projects/:id/cuts/:rangeId` -> `{ kept?: boolean, srcStart?: number, srcEnd?: number }` -> `{ project: ProjectState }` (non-destructive handle trim or "Put it back" toggle!)
- `POST /api/projects/:id/apply-cut-feedback` -> `{ noteIds?: string[], prompt?: string }` -> `202 { job: JobStatus }` (applies queued timestamped feedback / cut overrides, renders new version `vN` via single-pass FFmpeg, resolves notes)
- `POST /api/projects/:id/lock-cut` -> `{ micProfile?: MicProfile, colorGrade?: ColorGradeLevel, customLutPath?: string }` -> `202 { job: JobStatus }`
  - Locks the approved A-cut and runs **one single pass** of free local 4-mic audio mastering (`audio_master.py` -> `-16.0 LUFS`, `-2 dBTP` pre-AAC, mono `48 kHz`) + auto-Log / HDR-to-Rec.709 3-tier color grade (`color_grade.py`; a `.cube` LUT is read only at the heavy level) -> saves `stage: "locked_master"` version!

## 3. Feedback Notes, Circle-to-Draw & Version Control (V2-Style)
- `GET /api/projects/:id/notes` -> `{ notes: FeedbackNote[] }`
- `POST /api/projects/:id/notes` -> `{ versionId, tab, timestampSec, endTimestampSec?, spokenQuote?, text, category, bikeMethod?, marks, annotatedPngDataUrl? }` -> `201 { note: FeedbackNote }`
  - Saves `annotatedPngDataUrl` to `.vibe-edit/projects/<id>/annotations/<noteId>.png` and returns `annotatedFrameUrl`.
- `PATCH /api/projects/:id/notes/:noteId` -> `{ resolvedInVersion?, promotedToRule?, text? }` -> `{ note: FeedbackNote, project: ProjectState }`
  - When `promotedToRule: true`, appends a dated rule to `project.rules` and `.vibe-edit/rules.md`.
- `DELETE /api/projects/:id/notes/:noteId` -> `{ ok: true }`
- `POST /api/projects/:id/versions/:versionId/restore` -> `{ project: ProjectState }` (non-destructive byte-exact restore creating new `vN`)

## 4. Tab 3: Motion Graphics Library, Style Lab, SFX & Exports
- `GET /api/library/templates` -> `{ templates: MotionTemplate[] }`
- `PATCH /api/library/templates/:id` -> `{ curation?: "keep" | "cut" | "unmarked", note?: string }` -> `{ template: MotionTemplate }`
- `GET /api/library/styles` -> `{ styles: StyleTokens[] }`
- `POST /api/library/styles` -> `StyleTokens` -> `201 { style: StyleTokens }` (saves locked style + generates portable `SKILL.md` + `style-tokens.json`!)
- `GET /api/library/styles/:id/export-skill` -> `{ skillMarkdown: string, tokensJson: string, folderPath: string }`
- `GET /api/library/kits/:styleId` -> `{ kit: { format: "vibe-kit", style, templateCuration, rules } }`
- `POST /api/library/kits/import` -> Imports a shareable `.vibe-kit.json` bundle (style + curated templates) -> `201 { style, folderPath, curatedCount, rulesCount }`
- `POST /api/projects/:id/plan-beats` -> `{ styleId?: string, prompt?: string, sixtySecondTest?: boolean }` -> `202 { job: JobStatus }`
- `PATCH /api/projects/:id/beats/:beatId` -> Partial `MotionBeat` -> `{ project: ProjectState }`
- `POST /api/projects/:id/render-motion` -> `{ beatIds?: string[], engine?: RenderEngine }` -> `202 { job: JobStatus }`
- `POST /api/projects/:id/apply-motion-feedback` -> `{ noteIds: string[], prompt?: string, agent?: AgentRuntimeId }` -> `202 { job: JobStatus }`
- `GET /api/library/sfx` -> `{ sounds: { id: string, name: string, category: string, durationSec: number, url: string, approved?: "yes" | "maybe" | "no" }[] }`
- `POST /api/projects/:id/export` -> `{ format: "mp4" | "prores_alpha_plates" | "fcpxml" | "otio" | "srt" | "vtt" | "wav_stem" }` -> `202 { job: JobStatus }`
- `GET /api/projects/:id/exports` -> `{ exports: { name: string, sizeBytes: number, format: string, createdAt: string, url: string, filePath: string }[] }`
- `GET /api/projects/:id/exports/*` -> Safe attachment download (`Content-Disposition: attachment`) for any exported artifact in `.vibe-edit/projects/<id>/exports/`.

## 5. Setup, Free Tools, AI Connections & Jobs
- `GET /api/setup/tools` -> `{ tools: ToolCheckResult[], computeTips: { local: string, modal: string, boat: string, vps: string } }`
- `POST /api/setup/tools/:toolId/install` -> `202 { job: JobStatus }`
- `GET /api/setup/agents` -> `{ agents: AgentConnectionStatus[] }`
- `POST /api/setup/agents/:agentId/connect-mcp` -> `{ ok: boolean, configPath?: string, backupPath?: string, message: string }`
- `GET /api/jobs/:jobId` -> `{ job: JobStatus }`
- `WS /ws` -> Emits `{ type: "job:update", job: JobStatus }` and `{ type: "project:update", project: ProjectState }`.
