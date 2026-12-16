# Vibe Edit Local HTTP, WebSocket, CLI & MCP Contract

All HTTP endpoints are served by `@vibe-edit/server` on `http://127.0.0.1:<port>` (default `4173` in prod, `4174` API in Vite dev proxy). Shared TypeScript types live in `@vibe-edit/shared` ([packages/shared/src/types.ts](../packages/shared/src/types.ts)).

Every major capability is exposed identically through:
1. **Local HTTP + WebSocket API** (`@vibe-edit/server`)
2. **66-tool MCP Server** (`vibe-edit mcp` via `@vibe-edit/mcp`)
3. **Direct CLI** (`vibe-edit <command> --json` or `vibe-edit tool <mcp_tool_name> '<json>'`)

## 1. Projects, Transcript & Media
- `GET /api/health` -> `{ ok: true, version, port, workspaceRoot }`
- `GET /api/projects` -> `{ projects: ProjectState[] }`
- `POST /api/projects` -> Multipart upload or JSON `{ name, sourceVideoPath, config }` -> `201 { project }`
- `POST /api/projects/upload` -> Binary stream upload (`application/octet-stream` + `x-vibe-upload` header) -> `201 { project }`
- `POST /api/projects/sample` -> Creates the built-in Field Notes demo project -> `201 { project }`
- `GET /api/projects/:id` -> `{ project }`
- `DELETE /api/projects/:id` -> `{ ok: true, id }`
- `PATCH /api/projects/:id/config` -> Partial `ProjectConfig` -> `{ project }`
- `PATCH /api/projects/:id/transcript` -> `{ replacements: [{ index?, find?, replace, startSec?, endSec? }] }` -> `{ project, changed }`
- `GET /api/projects/:id/media/*` -> Byte-range streaming (`206 Partial Content`) restricted to referenced project media
- `GET /api/projects/:id/waveform` -> `{ peaks, durationSec, sampleRate }`

## 2. Dialogue Cutting, Best-Take Selection & Join QA
- `POST /api/projects/:id/first-cut` -> `{ config? }` -> `202 { job }` (articulation-safe silence/breath/marker cutting, stop-consonant release protection, automatic retake & best-take scoring, half-sine join fades)
- `PATCH /api/projects/:id/cuts/:rangeId` -> `{ kept?, srcStart?, srcEnd? }` -> `{ project }`
- `POST /api/projects/:id/cuts/batch` -> `{ edits: [{ rangeId, kept?, srcStart?, srcEnd? }] }` -> `{ project, editedCount }`
- `POST /api/projects/:id/takes/:groupId/select` -> `{ takeIndex }` -> `{ project }` (non-destructive take swap)
- `POST /api/projects/:id/reset-cuts` -> Discards unrendered range/take edits -> `{ project }`
- `POST /api/projects/:id/audit-joins` -> Real source RMS audit across every cut join
- `POST /api/projects/:id/check-repeats` -> `{ minSilence?, minClip? }` -> Flags remaining duplicate phrases, long pauses, or short kept slivers
- `POST /api/projects/:id/apply-cut-feedback` -> `{ noteIds?, prompt? }` -> `202 { job }`
- `POST /api/projects/:id/lock-cut` -> `{ micProfile?, colorGrade?, colorPreset?, colorLook?, fromLog?, customLutPath?, targetLufs?, declick?, dereverb? }` -> `202 { job }`

## 3. Color Grading, Scopes & Matching
- `POST /api/projects/:id/color/analyze` -> `{ atSec?, versionId?, sourcePath?, area?, scopes?, skin? }` -> Luma quantiles, clipping %, RGB balance, skin-tone angle/coherence, Waveform, RGB Parade, Vectorscope, and Histogram
- `POST /api/projects/:id/color/match` -> `{ referencePath, atSec?, refAtSec?, versionId?, saveLut? }` -> Parametric Look match + optional `.cube` LUT
- `POST /api/projects/:id/color/create-lut` -> `{ name, preset?, look?, fromLog?, filename? }` -> `201` compiled 33x33x33 tetrahedral `.cube` LUT
- `POST /api/projects/:id/color/grade` -> `{ level, preset?, look?, lutPath?, fromLog?, versionId? }` -> `202 { job }`

## 4. Audio Pro Suite
- `POST /api/projects/:id/audio/loudness` -> `{ versionId? }` -> Integrated LUFS, true peak, LRA, SNR, loudest & quietest speech moments
- `POST /api/projects/:id/audio/sync` -> `{ secondaryPath, referencePath? }` -> Offset seconds & clock drift (ms/min)
- `POST /api/projects/:id/audio/duck` -> `{ musicPath, depthDb?, fadeDownSec?, fadeUpSec?, minGapSec?, musicGainDb?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/audio/beats` -> `{ audioPath?, minBpm?, maxBpm? }` -> BPM, beat times, downbeats, energy curve
- `POST /api/projects/:id/audio/clip` -> `{ startSec, endSec, versionId? }` -> Extracts 48 kHz mono WAV clip

## 5. Visual Inspection (AI Eyes) & QA
- `POST /api/projects/:id/inspect/sheet` -> `{ startSec?, endSec?, count?, mode?, focusSec?, columns?, versionId?, includeBase64? }`
- `POST /api/projects/:id/inspect/frame` -> `{ atSec, crop?, maxWidth?, versionId?, includeBase64? }`
- `POST /api/projects/:id/inspect/sound-picture` -> `{ atSec, windowSec?, count?, versionId? }`
- `POST /api/projects/:id/inspect/faces` -> `{ atSec?, versionId? }`
- `POST /api/projects/:id/inspect/screen-activity` -> `{ startSec?, endSec?, threshold?, versionId? }`
- `POST /api/projects/:id/inspect/lip-sync` -> `{ versionId? }`
- `POST /api/projects/:id/qa` -> `{ versionId? }` -> `{ qa: QAReport }`

## 6. Video Ops, Captions, 3D Graphics & Exports
- `POST /api/projects/:id/ops/punch-in` -> `{ aspect?, zoom?, startSec?, endSec?, anchorX?, anchorY?, autoFace?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/pip` -> `{ overlayPath, layout?, scalePct?, marginPct?, startSec?, endSec?, audio?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/transition` -> `{ secondClipPath, kind?, durationSec?, direction?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/speed-ramp` -> `{ startSec, endSec, speed?, keepAudio?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/split-edit` -> `{ secondClipPath, mode?, offsetSec?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/multicam` -> `{ cameraPaths, switchMinSec?, masterIndex?, autoSync? }` -> `202 { job }`
- `POST /api/projects/:id/ops/captions` -> `{ srtPath?, style?, safeZone?, fontSize?, primaryColor?, accentColor?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/clips` -> `{ count?, minSec?, maxSec?, aspect?, burnSubs?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/render-html` -> `{ htmlPath, width?, height?, fps?, durationSec?, alpha? }` -> `202 { job }`
- `POST /api/projects/:id/render-blender` -> `{ blendPath?, scriptPath?, startFrame?, endFrame?, fps?, alpha? }` -> `202 { job }`
- `POST /api/projects/:id/export` -> `{ format: "mp4" | "prores_alpha_plates" | "fcpxml" | "otio" | "edl" | "srt" | "vtt" | "wav_stem" }` -> `202 { job }`
- `GET /api/projects/:id/exports` and `GET /api/projects/:id/exports/*` -> Safe listing and attachment downloads

## 7. Notes, Versions, Motion Library & Style Kits
- `GET / POST / PATCH / DELETE /api/projects/:id/notes`
- `POST /api/projects/:id/versions/:versionId/restore`
- `GET / PATCH /api/library/templates`
- `GET / POST /api/library/styles` & `GET /api/library/styles/:id/export-skill`
- `GET /api/library/kits/:styleId` & `POST /api/library/kits/import`
- `GET / PATCH /api/library/sfx`
- `POST /api/projects/:id/plan-beats`, `PATCH /api/projects/:id/beats/:beatId`, `POST /api/projects/:id/render-motion`, `POST /api/projects/:id/apply-motion-feedback`

## 8. Creative Stack Setup, Skills, Agents & Jobs
Full guide: [SETUP.md](SETUP.md). Installs are dry runs unless the body has `confirm: true`.
- `GET /api/setup/tools` -> `{ platform, tools, groups, categories, encoders, folders, recommended, summary, clients, setupPrompt, python, computeTips }`. Each tool row has `id`, `name`, `group`, `status` (`ok`, `missing`, `outdated`, `broken`, `inactive`, `not_applicable`), `version`, `path`, `unlocks`, `detail`, `docsUrl`, `install` (the dry-run plan) and `extras` (agent skills, Blender MCP and Resolve scripting notes).
- `GET /api/setup/tools/:toolId` -> `{ tool }` (`404` for an unknown id)
- `POST /api/setup/tools/:toolId/install` `{ confirm?, method? }` -> `200` dry-run plan (`dryRun`, `steps`, `commandLines`, `manual`, `downloadUrl`, `needsSudo`, `notes`, `verify`) without confirm, `202 { job }` with confirm (`400` for a malformed id). `toolId` may be `recommended`. `method` is `auto`, `package_manager`, `pip`, `npm`, `node_tools` or `download`. A finished job's `result` has `ok`, `needsUser`, `userCommand`, `steps` and the re-checked `tool`.
- `POST /api/setup/scaffold` `{ template: "html" | "threejs" | "blender" | "hyperframes" | "remotion", outDir?, render?, projectId? }` -> `201 { ok, template, outDir, entry, files, plate, requires, nextCommand, warnings }`, or the same plus `job` with `202` when `render` is true
- `POST /api/setup/starters/render` `{ dir, projectId? }` -> `202 { job }` (`400` when `dir` has no `vibe-starter.json`). The job renders the 3 second test plate, checks it with ffprobe and, with `projectId`, copies it into the project's exports (`result.importedPath`).
- `GET /api/setup/clients` -> `{ clients }`, each with `detected`, `configPath`, `format`, `configured`, `current`, `skillsDir`, `skillsInstalled`, `restart`
- `POST /api/setup/clients/:clientId/connect` `{ dryRun?, skills? }` -> adds or updates the `vibe-edit` MCP entry (`clientId`: `claude`, `claude-desktop`, `codex`, `antigravity`, `gemini`, `cursor`, `opencode`, `grok`, `vscode`, `windsurf`, `zed`, `all`, `detected`). Returns `action` (`create`, `update`, `unchanged`), `backupPath` when a file changed, and `skills`.
- `GET /api/setup/prompt` -> `{ prompt }`, a setup prompt any AI with a terminal can follow
- `GET /api/skills` & `GET /api/skills/:name` -> Lists and reads all 28 bundled portable skills
- `POST /api/setup/skills/:target/install` -> Installs skills into `claude`, `agents`, `codex`, `antigravity`, `gemini`, `cursor`, `opencode`, `grok`, `vscode`, `windsurf`, or `all`
- `GET /api/setup/agents` & `POST /api/setup/agents/:agentId/connect-mcp` -> older names for the client list and connect routes
- `GET /api/jobs/:jobId` & `POST /api/jobs/:jobId/cancel`
- `WS /ws` -> Broadcasts `{ type: "job:update", job }` and `{ type: "project:update", project }`.

## 9. MCP Tool Index (66 Tools)
Run `vibe-edit tools` (or `vibe-edit tools --json`) to inspect all 66 MCP tools, or execute any tool directly from the terminal with `vibe-edit tool <tool_name> '<json>'`.
