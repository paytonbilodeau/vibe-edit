# Vibe Edit Local HTTP, WebSocket, CLI & MCP Contract

All HTTP endpoints are served by `@vibe-edit/server` on `http://127.0.0.1:<port>` (optional local service on port `4173` by default). Shared TypeScript types live in `@vibe-edit/shared` ([packages/shared/src/types.ts](../packages/shared/src/types.ts)).

Use the CLI for installation, updates and scheduling receipts. Editing tools run through these interfaces.
1. **Local HTTP + WebSocket API** (`@vibe-edit/server`)
2. **136-tool MCP Server** (`vibe-edit mcp` via `@vibe-edit/mcp`)
3. **Direct CLI** (`vibe-edit <command> --json` or `vibe-edit tool <mcp_tool_name> '<json>'`)

## Local editing and optional runners

For a recut, make range or take changes in chat, call `vibe_apply_cut_feedback` with just `projectId` and inspect `result.versionId` and `outputPath`. Open notes stay on `reviewedVersionId` until verified. For a local beat plan omit `prompt`. The MCP tools never choose another AI to run feedback or planning.

For existing HTTP clients only, the `apply-cut-feedback`, `plan-beats` and `apply-motion-feedback` project endpoints can still request a separate signed-in CLI by explicitly supplying its `agent` ID on that request. This may share notes, transcript or style details with that provider. Obtain the creator's permission first. A saved project preference alone cannot start another AI.

## Packaging, references and feedback

- `POST /api/package/create` saves a brief before or after filming. `POST /api/package/list` lists briefs. `POST /api/package/get` accepts exactly one of `briefId` or `projectId`. Use `POST /api/package/update` with the current revision to change fields or bind a project. A stale revision returns 409.
- `POST /api/package/image` imports a local PNG, JPEG or WebP. `POST /api/package/compare` checks title and image combinations. `POST /api/package/annotate` and `POST /api/package/resolve` refer to a particular variant and revision. [Packaging workflow](../skills/vibe-edit-package/SKILL.md)
- `POST /api/reference/study` reads a supplied local reference, optionally between `startSec` and `endSec`. Image output requires `includeImage`. The tool samples up to 24 seconds per request. [Reference workflow](../skills/vibe-edit-reverse-style/SKILL.md)
- `PATCH /api/projects/:id/preferences/context` sets client, channel, style or format labels. `PATCH /api/projects/:id/preferences/rules/:ruleId` supports edit, deactivate and undo. `POST /api/projects/:id/preferences/approve` records explicit approval of the current version. A full MP4 export records a review without approval. Read `vibe_get_project { projectId, include: ["rules"] }` for effective rules and learning suggestions.
- `vibe_status` includes a local `weekly` receipt. `vibe-edit weekly --json` returns host instructions. A receipt alone does not establish a live schedule. [Weekly setup](WEEKLY.md)

## 1. Projects, Transcript & Media
- `GET /api/health` -> `{ ok: true, version, port, workspaceRoot, weekly }`
- `GET /api/projects` -> `{ projects: ProjectState[] }`
- `POST /api/projects` -> Multipart upload or JSON `{ name, sourceVideoPath, config?, audioTrack?, audioPath? }` -> `201 { project }`. Set `config.language` to `auto` or a language code. For JSON requests, `audioTrack` selects an audio stream starting at zero. With `audioPath`, that track is the sync reference. The project uses a local working copy and returns `audioSync` with `offsetSec` (negative trims the microphone start), `confidence`, `driftMs` and `cameraPath`.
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
- `POST /api/projects/:id/takes/:groupId/reject` -> `{}` -> `{ groupId, rejected, restored, message, changed, durationSec, nextStep }` (not takes of one line: every take stays in the cut and the group is not proposed again)
- `POST /api/projects/:id/reset-cuts` -> Discards unrendered range/take edits -> `{ project }`
- `POST /api/projects/:id/audit-joins` -> Real source RMS audit across every cut join
- `POST /api/projects/:id/check-repeats` -> `{ minSilence?, minClip? }` -> Flags remaining duplicate phrases, long pauses, or short kept slivers
- `POST /api/projects/:id/cuts/review` -> `{}` -> `{ items: [{ atSec, kind, severity, message }], counts, joins, dismissed }` (pre-export review of the current cut, hand edits included: joins inside speech, repeats across joins, dropped final line, mid-sentence ending, long kept pauses, tiny pieces)
- `POST /api/projects/:id/review/dismiss` -> `{ kind: "join" | "repeat", atSec, reason?, undo? }` -> `{ message, reviewDismissals }` (dismiss a join item from the review, by its source time, or a repeat, by its secondSrcStart, after checking it by ear; a reason is required unless undo. A join dismissal applies only while that join is in the cut, and QA and the lock honor it)
- `POST /api/projects/:id/cuts/tighten` -> `{ startSec?, endSec?, maxPauseSec?, apply? }` -> `{ pausesShortened, removedSec, applied, project? }` (shortens pauses in one source range; saved as pending cut edits unless `apply: false`)
- `POST /api/projects/:id/story/fit` -> `{ targetSec, keepFirst?, keepLast?, apply? }` -> `{ currentSec, predictedSec, drops, applied, project? }` (drops whole low-value sentences; preview unless `apply: true`; dropped ranges carry reason `trim`)
- `POST /api/projects/:id/story/hooks` -> `{ count? }` -> `{ hooks: [{ start, end, text, score, why, positionPct }] }`
- `POST /api/projects/:id/story/sponsor` -> `{}` -> `{ segments: [{ start, end, brand, cues, segueInAt, returnAt, lineBefore, lineAfter }] }`
- `POST /api/projects/:id/apply-cut-feedback` -> `{ noteIds?, prompt? }` -> `202 { job }`
- `POST /api/projects/:id/lock-cut` -> `{ micProfile?, colorGrade?, colorPreset?, colorLook?, fromLog?, customLutPath?, targetLufs?, declick?, dereverb? }` -> `202 { job }`
- `POST /api/make` -> `{ sourceVideoPath, level?, micProfile?, master?, out?, name?, through? }` -> `202 { job, projectId, reused }`. One job (`kind: "make"`) from a recording to a finished MP4: project, first cut, lock and master, export. `micProfile` is a profile or `auto` (the lock step's default; no measurement identifies a microphone). `master: false` exports the cut. `through: "cut"` stops after the first cut. `out` also copies the MP4 to an absolute `.mp4` path. A project that already has this exact recording, the same cut level and no later edits is reused, and stages it already has are skipped. While it runs `job.result` is `{ projectId, reused, stages }` (each stage: `id`, `label`, `index`, `count`, `status`, `sec`), plus `failedStage` after a failure. A finished job adds `{ version, outputPath, durationSec, removedSec, proposals, reviewNotes, qa: { checked, passed, failed }, speech, learningReview?, micProfile, micReason }`. Each review note has `atSec`, `endSec` and `note`. Times refer to the original recording, including the remainder of a pause split by breaths. A picture check is a prompt to inspect that source interval, not a claim of motion detection. A failed QA check still succeeds with the file written and `qa.passed: false`. CLI: `vibe-edit make <recording> [--out file.mp4] [--level ...] [--mic ...] [--no-master] [--json]` (exit 0 done, 2 QA failed with the file written, 1 error, 130 stopped with Ctrl+C).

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
- `POST /api/projects/:id/cuts/join-strip` -> `{ count?, order?, source? }` -> `{ outputPath, clock, joinsTotal, shown, rows }`. No joins returns an empty list and a null path.
- `POST /api/projects/:id/cuts/hear` -> `{ startSec, endSec }` in seconds of the current cut, rendered or not -> `{ outputPath, clock: "pending", startSec, endSec, durationSec, cutDurationSec, joins: [{ offsetSec, cutSec, srcOutSec, srcInSec, removedSec }], spans: [{ offsetSec, srcStart, srcEnd }], cutsPending }`. A 48 kHz mono WAV of up to ten seconds, read from the recording through the cut ranges with the join fades a render applies. No render is made.
- `POST /api/projects/:id/audio/levels` -> `{ versionId? }` -> `{ phrases, stdevDb, rangeP10P90Db, quietest, loudest }` (phrase-level spread; times are in the measured file's timeline)
- `POST /api/projects/:id/audio/even-levels` -> `{ versionId?, maxBoostDb?, maxCutDb?, strength? }` -> `202 { job }`; result `{ outputPath, phrases, phrasesChanged, referenceDb, before, after, largestMoves, integratedLufs, truePeakDbtp }` (each phrase ridden toward the typical level, gain moves placed in pauses, video stream copied)

## 5. Visual Inspection (AI Eyes) & QA
- `POST /api/projects/:id/inspect/sheet` -> `{ startSec?, endSec?, count?, mode?, focusSec?, columns?, versionId?, includeBase64? }`
- `POST /api/projects/:id/inspect/frame` -> `{ atSec, crop?, maxWidth?, versionId?, includeBase64? }`
- `POST /api/projects/:id/inspect/sound-picture` -> `{ atSec, windowSec?, count?, versionId? }`
- `POST /api/projects/:id/inspect/faces` -> `{ atSec?, versionId? }`
- `POST /api/projects/:id/inspect/screen-activity` -> `{ startSec?, endSec?, threshold?, versionId? }`
- `POST /api/projects/:id/inspect/lip-sync` -> `{ versionId? }`
- `POST /api/projects/:id/qa` -> `{ versionId? }` -> `{ qa: QAReport & { checked, skipped } }` (the lock's checks, plus safe zones when the render left a layout record; `skipped` names each check it could not run and why)

## 6. Video Ops, Captions, 3D Graphics & Exports
- `POST /api/projects/:id/ops/punch-in` -> `{ aspect?, zoom?, startSec?, endSec?, anchorX?, anchorY?, autoFace?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/pip` -> `{ overlayPath, layout?, scalePct?, marginPct?, startSec?, endSec?, audio?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/transition` -> `{ secondClipPath, kind?, durationSec?, direction?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/speed-ramp` -> `{ startSec, endSec, speed?, keepAudio?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/split-edit` -> `{ secondClipPath, mode?, offsetSec?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/multicam` -> `{ cameraPaths, switchMinSec?, masterIndex?, autoSync? }` -> `202 { job }`
- `POST /api/projects/:id/ops/captions` -> `{ srtPath?, style?, safeZone?, fontSize?, primaryColor?, accentColor?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/ops/clips` -> `{ count?, minSec?, maxSec?, aspect?, burnSubs?, versionId? }` -> `202 { job }`
- `POST /api/projects/:id/render-html` -> `{ htmlPath, label?, width?, height?, fps?, durationSec?, alpha? }` -> `202 { job }`
- `POST /api/projects/:id/render-blender` -> `{ blendPath?, scriptPath?, startFrame?, endFrame?, fps?, alpha? }` -> `202 { job }`
- `POST /api/projects/:id/export` -> `{ format: "mp4" | "prores_alpha_plates" | "fcpxml" | "otio" | "edl" | "srt" | "vtt" | "wav_stem", mixId?, mixIds?, source?, preset?, channels? }` -> `202 { job }`. For MP4, pass `mixId` to copy the latest full final of that mix. Omit `source` when selecting a mix. Both `review` and `phone` presets use the selected file. Alternatively pass a nonempty list of distinct `mixIds` without `source` or `mixId`. One job checks and exports them in order. Its result lists `files: [{ mixId, outputPath, qaLine }]` and `errors: [{ mixId, error }]`. The job fails if all mixes fail.
- `GET /api/projects/:id/exports` and `GET /api/projects/:id/exports/*` -> Safe listing and attachment downloads
- `POST /api/projects/:id/exports/reveal` `{ name }` -> Shows an exported file in the computer's file manager (`name` as listed by `exports`). `403` for anything outside the exports folder, `501` when no file manager can be opened

## 7. Notes, Versions, Motion Library & Style Kits
- `GET / POST / PATCH / DELETE /api/projects/:id/notes`
- `POST /api/projects/:id/versions/diff` -> `{ from?, to? }` -> `{ from, to, removedSec, restoredSec, removed, restored, takes, summary }`
- `POST /api/projects/:id/versions/:versionId/restore`
- `GET / PATCH /api/library/templates`
- `GET / POST /api/library/styles` & `GET /api/library/styles/:id/export-skill`
- `GET /api/library/kits/:styleId` & `POST /api/library/kits/import`
- `GET /api/library/sfx` or `vibe_list_sfx` creates missing built-in WAVs and returns `sounds` with names, local paths and `durationSec`. Use `PATCH /api/library/sfx/:id` to set approval.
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
- `GET /api/skills` & `GET /api/skills/:name` -> Lists and reads all bundled skills
- `POST /api/setup/skills/:target/install` -> Installs skills into `claude`, `agents`, `codex`, `antigravity`, `gemini`, `cursor`, `opencode`, `grok`, `vscode`, `windsurf`, or `all`
- `GET /api/setup/agents` & `POST /api/setup/agents/:agentId/connect-mcp` -> older names for the client list and connect routes
- `GET /api/jobs` (`?projectId=`, `?active=1` for queued and running only) -> `{ jobs }`, `GET /api/jobs/:jobId` -> `{ job }` (`404` "job not found" for an id that was never recorded) & `POST /api/jobs/:jobId/cancel` -> `{ job }`. See [8b. Jobs](#8b-jobs-record-restart-and-queue).
- `POST /api/diagnostics` -> `{ outPath? }` (absolute `.zip` path) -> `201 { path, bytes, files, summary }`. Writes a problem report (version, OS, tool versions, setup check, recent job logs and errors) under `<home>/diagnostics/`. No media, transcripts or project names; project ids become `project-1`, `project-2`; the user's home folder is written as `~`, a library outside it as `<library>` and the temp folder as `<tmp>`; settings whose names contain KEY, TOKEN, SECRET or PASSWORD show only `<set>`. Finished jobs are also appended to `<home>/logs/jobs.jsonl` so reports survive a restart.
- `WS /ws` -> Broadcasts `{ type: "job:update", job }`, `{ type: "project:update", project }` and `{ type: "project:delete", id }`. Project events include changes made by other processes that share the library (the CLI, a second server), picked up within about 1.5 s.

## 8a. Library & Live Attach
- **Library (`<home>`):** `VIBE_EDIT_HOME`, otherwise macOS `~/Library/Application Support/Vibe Edit`, Windows `%LOCALAPPDATA%\Vibe Edit`, Linux `${XDG_DATA_HOME:-~/.local/share}/vibe-edit`. The working folder never changes it.
- **`<home>/server.json`:** `{ port, pid, version, startedAt }`, written by a running server and removed on clean exit. A server re-claims it within 5 s when the announced process is gone.
- **Attach order (CLI and MCP client):** `VIBE_EDIT_URL`, then `server.json` (live pid and `/api/health` reporting the same `workspaceRoot`), then `127.0.0.1:4173` (or `VIBE_EDIT_PORT`) when it serves the same library. The MCP client auto-starts `vibe-edit serve --no-open` for `<home>` only when nothing healthy answers (`VIBE_EDIT_NO_AUTOSTART=1` turns this off); the CLI runs the API in its own process instead and waits for any job it starts.
- **CLI:** `vibe-edit migrate --from <dir> [--copy] [--dry-run] [--if-empty] [--json]` moves (or copies) projects from an older library, rewrites stored paths, brings referenced uploads, style packs and rules, and skips ids that already exist. `vibe-edit diagnose [--out file.zip] [--json]` writes the problem report.
- **MCP prompts:** every bundled skill in `skills/` is listed by `prompts/list` and returned by `prompts/get` (optional `projectId` and `request` arguments).

## 8b. Jobs: record, restart and queue
- **Job fields:** `id`, `projectId`, `kind`, `status` (`queued`, `running`, `succeeded`, `failed`, `cancelled`), `progressPct`, `stageLabel`, `logs`, `result`, `exportWarning`, `error`, `startedAt`, `finishedAt`, plus the optional `interrupted`, `queuePosition`, `outputMissing` and `resultTrimmed` described below.
- **Job record (`<home>/jobs.json`):** every job is recorded in the library with its state, stage, percent, times, error, result and last six log lines. The file is written through a temp file and a rename on each state change and at most once a second for stage changes. It keeps up to 200 jobs, drops the oldest finished ones first and forgets finished jobs after 14 days. A file that cannot be read is replaced on the next write. `<home>/logs/jobs.jsonl` stays the log for problem reports.
- **After a restart:** `GET /api/jobs/:jobId`, `GET /api/jobs` and `vibe_job` answer from the record exactly as for a live job. A finished job keeps its state and `result`. A job that was queued or running when its process went away is `failed` with `interrupted: true` and the error "Vibe Edit restarted while this was running. Nothing was saved from it. Start it again." Waiting on it returns at once. Nothing restarts by itself.
- **Missing output:** when a job read from the record names a file in `result` (a top-level field ending in `Path`) that is no longer on disk, that field is left out and `outputMissing` says which file is gone. `resultTrimmed: true` marks a result that was too large to record whole; only its short fields were kept.
- **Clean shutdown:** closing the server cancels its jobs and records them as `cancelled`, not interrupted.
- **Several processes, one library:** each process records the jobs it runs with its process id and a start token. A job is treated as interrupted only when that process is gone. A job that another live process runs is answered by id; it is not in this server's job list and is stopped from the app or command that started it.
- **Queue for heavy jobs:** jobs that encode video or run the speech model take turns, first come first served: `first_cut`, `apply_cut_feedback`, `master_audio_color`, `render_motion`, `render_plan` (previews and finals), `export_nle`, `video_op`, `color_op`, `audio_op`, `agent_run` and `make`. Light jobs (`plan_beats`, `import_media`, `generate_media`, `setup_tool`, `inspect`, `analysis`) start at once. A waiting job stays `queued` with `stageLabel` "Waiting for 1 job to finish" and `queuePosition` (1 is next), both updated as the queue moves. It can be cancelled while it waits and then never runs. A queued job still counts as running for the "already running" check (`409`) and for edits that wait for jobs. A job gives up its turn while it waits for an AI app to answer and takes the next free turn when the answer arrives. Different mix previews are accepted together and render in turn.
- **`VIBE_EDIT_MAX_HEAVY_JOBS`:** how many heavy jobs run at once, a whole number from 1 to 4. Default 1. Any other value means 1 and one warning in the server log.
- **Status reports:** `vibe-edit doctor` prints one line when a restart interrupted jobs in the last 24 hours ("2 jobs were interrupted by a restart: first cut on demo, render on talk. Start them again."), `doctor --json` adds `interruptedJobs { note, jobs }`, and `vibe_status` adds the same line as `interruptedJobs`.

## 9. MCP Tool Index (136 Tools)
Run `vibe-edit tools` (or `vibe-edit tools --json`) to inspect all 136 MCP tools, or execute any tool directly from the terminal with `vibe-edit tool <tool_name> '<json>'`.

### Agent calls

- Use `vibe_list_tools` with `brief: true` for one line per tool, `name` for one schema or `names` for up to 20 schemas. Use `vibe_read` for local read-only calls. Use `vibe_call` for writes and external tools. `vibe_narration_voices` lists local voices through `vibe_read`; with `includeCloud: true` it asks a cloud voice service and needs `vibe_call`. Both take `name` and `arguments`.
- The default list of 24 tools stays under 18 KB. Each entry names every input and gives the type, choices and help for the common ones. An input shown as `{}` is rarely needed: `vibe_list_tools` with `name` returns its type and help. Length limits, patterns, the closed-object marker and hints equal to the protocol default are left out of the default list; `vibe_list_tools` returns the full schema, and every call is checked against it. `VIBE_EDIT_MCP=full` lists every tool with its full schema.
- `vibe_job` accepts `wait`, `status` or `cancel` with a `jobId`. Wait returns after 50 seconds by default. Set `timeoutSec` up to 240 seconds and repeat while running. Use `list` with optional `projectId` and `active` to find jobs. The job summary includes the last three log lines, `startedAt`, `finishedAt` once the job has ended, `queuePosition` while the job waits for its turn, and `interrupted: true` when a restart cut it short. Jobs from before a restart are still answered.
- `vibe_get_transcript` returns up to 60 timed phrases by default. Brackets show source word indices. A leading `|` marks a join in the kept cut. Pass `nextOffset` as `offset` until null. Use `format: "words"` for individual timings: the reply is `{ offset, nextOffset, wordCount, text, words }`, where each word carries its `sourceIndex` (the index `vibe_fix_transcript` takes) and `text` is the words of that page. Set `limit` to page word objects too.
- `vibe_map_time` takes either `sourceSec` or `cutSec` on the dialogue cut, including pending changes. A removed source time has `cutSec: null` and a nearby `boundaryCutSec`. The reply carries `cutsPending`; when it is true the cut time belongs to the unrendered cut and a `note` says to use it with `vibe_hear` and `source: "pending"`, or to render before using it with a frame tool. Plan changes such as speed ramps have a separate clock.
- `vibe_contact_sheet`, `vibe_extract_frame` and `vibe_sound_picture` attach a JPEG of up to 1024 pixels on its long side. Use `fullSize: true` for the saved image when it is 4 MB or less (a larger file attaches the preview and a `note` says so) or `includeImage: false` for text only. The path and dimensions describe the saved file. Image downloads and completed `vibe_job` wait or status calls also support these options for JPEG, PNG and WebP previews.
- `vibe_export_deliverable` accepts `mixIds` for several MP4 finals in one job. Check both files and errors even when the job succeeds.
- `vibe_version_diff` compares the active cut with pending edits, otherwise its parent with the active cut. Pass `from` and `to` version IDs to compare saved cuts. Each changed span has source start and end seconds and the words that entered or left the cut under the transcript overlap rule. Empty text means no words changed.
- `vibe_join_strip` shows 1 to 12 joins (default 8), worst first or in time order. It reads the recording through the saved cut or, with `source: "pending"`, the current edits. Each row shows half a second on either side, a blue waveform, a gold RMS line (0 to -72 dBFS), words, verdict and cut time. Text includes 5 ms levels even without image support.
- `vibe_hear` saves a WAV of up to ten seconds. Give `atSec` and optional `windowSec` around a join or a range with `startSec` and `endSec`. The clock belongs to the selected rendered version. While cuts are pending the reply adds `cutsPending: true` and a `note`, because a `cutSec` from `vibe_map_time` is then a different moment. Set `includeAudio: true` only for clients that accept audio blocks. With `source: "pending"` the clip is the cut with its unrendered edits, read from the recording: times are cut seconds as `vibe_map_time` gives them, the reply has `clock: "pending"` and lists each join in the clip with its `offsetSec` and the source times on both sides. With nothing pending it plays the rendered version and a `warning` says so.
- `vibe_delete_project` previews deletion. Only `confirm: true` deletes the project directory. The direct HTTP DELETE route is unchanged.
- `vibe_render_plan` jobs report `omittedProposed`. Keep the edits or set `includeProposed: true` to render proposals.
- `vibe_make { sourceVideoPath, level?, micProfile?, out? }` makes a checked MP4 draft as one job (`POST /api/make`) and returns `{ job: { id }, projectId, reused }`. Call it through `vibe_call`, wait with `vibe_job`, then read `result.outputPath`, `result.qa` and what is left to check (`proposals`, `reviewNotes`).

### Word cuts
`vibe_cut_words` calls `POST /api/projects/:id/cuts/words` with `{ phrase, occurrence?, nearSec?, occurrenceIn?, keep? }` or `{ startWord, endWord?, keep? }`. `occurrence` and `occurrenceIn` count as in the batch below. The reply's `span` gives `startWord`, `endWord`, `text`, `srcStart`, `srcEnd` and `cutSec` for the copy that was cut or put back.

### Batch dialogue preview
`vibe_cut_batch` calls `POST /api/projects/:id/cuts/remove` with 1 to 100 cuts and optional `dryRun` (default true). Give a phrase, source word indices or increasing source seconds (`srcStart`, `srcEnd`). `occurrence` counts copies of a phrase in the recording, including copies an earlier cut removed, so the second copy still in the cut may be `occurrence: 3`. Add `occurrenceIn: "kept"` to count only the copies still in the cut before the call. Every result, in a dry run and when saved, carries `srcStart` and `srcEnd` (the frame edges of the removal), `startWord` and `endWord` when words are involved, and `cutSec`: where the removal begins in the cut before the call, or null when none of it was in that cut. A failure after the lookup carries the same fields for the copy it looked at. Results also describe each successive join and newly removed words. With `dryRun: false` valid cuts become one pending update. Check failed indices before retrying. A failure at a place in the recording carries `suggestedEdgeSec`, the nearest gap between words, to listen at; a phrase or word number that was not found carries none.

## 10. Sources and Deliverables
Assets, link import, watch folders, web capture, free images, clips, narration, caption import, Premiere XML, chapters, size estimates and `.3dl` LUTs: see [SOURCES.md](SOURCES.md).

## 11. Edit Plan and Mixes
Plan, edits, review, undo and redo, before and after previews, one-pass renders and mixes: see [EDIT-PLAN.md](EDIT-PLAN.md).
