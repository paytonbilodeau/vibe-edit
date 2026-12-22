import { JOB_HINT, readJob } from "./tools-job.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { language, createNote, exportBody, exportSource, transcriptIssueKind } from "@vibe-edit/server/schemas";
import { interruptedJobsNote, keptRangeForWord, parseNotesFile, type FeedbackNote, type JobStatus, type MotionTemplate, type ProjectState, type StyleTokens } from "@vibe-edit/shared";
import { z, type ZodRawShape } from "zod";
import type { VibeApi } from "./client.js";
import { pictureOptions } from "./media.js";
import { catalog } from "./catalog.js";
import { EXTENSION_TOOLS } from "./tools-ext.js";
import { AS_PLAN_EDIT, opAsPlanEdit } from "./tools-plan.js";

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: ToolAnnotations;
  /** Inputs the default listing shows by shape only (types and names), with the full schema left to vibe_list_tools. Dot paths; "edits.id" is id in each item of edits. */
  detail?: string[];
  /** For a read tool that leaves this computer only on request: true when these arguments make it do so. */
  openWorldWhen?: (args: Record<string, unknown>) => boolean;
  handler: (api: VibeApi, args: Record<string, unknown>) => Promise<unknown>;
}

const id = z.string().min(1).describe("Project id from vibe_list_projects");
const micProfile = z.enum(["no_mic", "wireless", "dynamic", "shotgun", "podcast", "broadcast", "off"]);
const colorGrade = z.enum(["off", "light", "normal", "heavy", "custom"]);
const colorPreset = z.enum([
  "clean_rec709", "warm_editorial", "crisp_studio", "film_matte", "teal_orange", "moody_dark", "high_contrast_mono",
]);
const colorLook = z
  .strictObject({
    exposure: z.number().min(-3).max(3).optional(),
    contrast: z.number().min(-1).max(1).optional(),
    warmth: z.number().min(-1).max(1).optional(),
    tint: z.number().min(-1).max(1).optional(),
    saturation: z.number().min(0).max(2.5).optional(),
    shadows: z.number().min(-1).max(1).optional(),
    highlights: z.number().min(-1).max(1).optional(),
    fade: z.number().min(0).max(0.25).optional(),
    shadowTint: z.array(z.number()).length(3).optional(),
    highlightTint: z.array(z.number()).length(3).optional(),
  })
  .describe("Parametric color look controls");
const retakeOptions = {
  autoRetakes: z.boolean().optional().describe("Find repeated takes (default true). False starts are removed; a complete line said twice is listed for you to pick"),
  removeFillers: z.boolean().optional().describe("Remove every isolated um or uh. Left out, fillers are listed for review and stay in the cut"),
  keepRepeats: z.boolean().optional().describe("Never treat a repeated word or phrase as a stutter (\"yes, yes, yes\")"),
};
const timeoutMs = z.number().int().min(1).max(2_147_483_647).optional().describe("AI time limit in milliseconds. Default 600000.");
const renderEngine = z.enum(["hyperframes", "remotion", "canvas", "threejs", "blender"]);
const enc = encodeURIComponent;

/** Only a user-selected file gives relative frame images a local base directory. */
async function readFeedback(file: string) {
  const doc = JSON.parse(await fs.readFile(file, "utf8"));
  const dir = await fs.realpath(path.dirname(file));
  const images = new Set(parseNotesFile(doc).notes.map(n => n.frameImage));
  for (const note of doc.notes) {
    const ref = note?.frameImage;
    if (!ref || !images.has(ref) || ref.startsWith("data:")) continue;
    const inside = (p: string) => {
      const rel = path.relative(dir, p);
      return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
    };
    if (!inside(path.resolve(dir, ref))) throw new Error("Keep frame images inside the notes folder.");
    // A missing image costs only that note its picture: the note keeps the file name and the import says so.
    const image = await fs.realpath(path.join(dir, ref)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
      throw e;
    });
    if (!image) continue;
    if (!inside(image)) throw new Error("Keep frame images inside the notes folder.");
    const stat = await fs.stat(image);
    if (!stat.isFile() || stat.size > 25 * 1024 * 1024) throw new Error("Choose a frame image under 25 MB.");
    const type = path.extname(ref).slice(1).toLowerCase().replace(/^jpg$/, "jpeg");
    note.frameImage = `data:image/${type};base64,${await fs.readFile(image, "base64")}`;
  }
  return doc;
}

const read = (title: string): ToolAnnotations => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const write = (title: string, idempotent = false, openWorld = false): ToolAnnotations => ({
  title, readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: openWorld,
});
const destructive = (title: string): ToolAnnotations => ({
  title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
});


const jobReply = (r: { job: JobStatus }) => ({ job: { id: r.job.id, kind: r.job.kind, status: r.job.status }, next: JOB_HINT });

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function summary(p: ProjectState) {
  return {
    id: p.id,
    name: p.name,
    sourceDurationSec: p.sourceDurationSec,
    currentTab: p.currentTab,
    cutLocked: p.cutLocked,
    cutsPending: Boolean(p.cutsPending),
    activeVersionId: p.activeVersionId,
    versions: p.versions.length,
    takeGroups: p.takeGroups?.length ?? 0,
    openNotes: p.notes.filter((n) => !n.resolvedInVersion).length,
    beats: p.beats.length,
    config: p.config,
    audioTrack: p.audioTrack, audioSync: p.audioSync,
    language: p.language, languageDetected: p.languageDetected,
    updatedAt: p.updatedAt,
  };
}

const PROJECT_PARTS = ["words", "cutRanges", "takeGroups", "notes", "beats", "versions", "rules"] as const;

const CORE_TOOLS: ToolDef[] = [
  // ------------------------------------------------------------------ Core 18 tools (backward-compatible)
  {
    name: "vibe_list_projects",
    description: "List projects with stage, version, takes and open notes.",
    inputSchema: {},
    annotations: read("List projects"),
    handler: async (api) => ({ projects: (await api.request<{ projects: ProjectState[] }>("GET", "/api/projects")).projects.map(summary) }),
  },
  {
    name: "vibe_create_project",
    description: "Use a local video and optional separate mic or track.",
    inputSchema: {
      name: z.string().min(1).max(120),
      audioTrack: z.number().int().nonnegative().optional().describe("Audio track number, starting at 0"),
      audioPath: z.string().min(1).optional().describe("Separate microphone recording to sync"),
      language: language.optional(),
      sourceVideoPath: z.string().min(1).describe("Absolute path to the raw recording"),
      cutLevel: z.enum(["tight", "balanced", "conservative"]).optional().describe("Pause thresholds in seconds. Tight 0.15, balanced 0.3, conservative 1."),
      micProfile: micProfile.optional(),
      aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:5"]).optional(),
      ...retakeOptions,
    },
    annotations: write("Create project"),
    // Cut and sound settings are typed on the steps that use them: vibe_run_first_cut and vibe_lock_cut_and_master.
    detail: ["cutLevel", "micProfile", "autoRetakes", "removeFillers", "keepRepeats"],
    handler: async (api, a) => {
      const config = compact({
        language: a.language,
        cutLevel: a.cutLevel,
        micProfile: a.micProfile,
        aspectRatio: a.aspectRatio,
        autoRetakes: a.autoRetakes,
        removeFillers: a.removeFillers,
        keepRepeats: a.keepRepeats,
      });
      const r = await api.request<{ project: ProjectState }>("POST", "/api/projects", { name: a.name, sourceVideoPath: a.sourceVideoPath,
        audioTrack: a.audioTrack, audioPath: a.audioPath, config });
      return { project: summary(r.project) };
    },
  },
  {
    name: "vibe_get_project",
    description: "Include rules for preferences and suggestions. With jobId alone, poll a job.",
    inputSchema: {
      projectId: id,
      include: z.array(z.enum(PROJECT_PARTS)).optional(),
      jobId: z.string().optional(),
    },
    annotations: read("Get project"),
    handler: async (api, a) => {
      if (a.jobId && !(a.include as string[] | undefined)?.length) return { job: await readJob(api, String(a.jobId)) };
      const learning = (a.include as string[] | undefined)?.includes("rules");
      const { project, learningReview } = await api.request<{ project: ProjectState; learningReview?: unknown }>(
        "GET", `/api/projects/${enc(String(a.projectId))}${learning ? "?learning=1" : ""}`);
      const out: Record<string, unknown> = a.jobId ? { project: summary(project) } : { project: summary(project), joinMetrics: project.joinMetrics, audioMetrics: project.audioMetrics, colorMetrics: project.colorMetrics };
      for (const part of (a.include as string[] | undefined) ?? []) out[part] = project[part as (typeof PROJECT_PARTS)[number]];
      if (learning && learningReview) out.learningReview = learningReview;
      if (a.jobId) out.job = await readJob(api, String(a.jobId));
      return out;
    },
  },
  {
    name: "vibe_run_first_cut",
    description: "Transcribe, trim silence and false starts, then render. Review repeated takes and fillers.",
    inputSchema: {
      projectId: id,
      cutLevel: z.enum(["tight", "balanced", "conservative"]).optional().describe("Pause thresholds in seconds. Tight 0.15, balanced 0.3, conservative 1."),
      spokenMarkers: z.array(z.string()).optional().describe("Spoken phrases that mark a redo, such as \"cut cut\". The failed attempt and the marker are removed"),
      ...retakeOptions,
      joinFadeMs: z.number().min(1).max(25).optional().describe("Audio fade at each join in milliseconds"),
    },
    annotations: write("Run first cut"),
    detail: ["spokenMarkers", "autoRetakes", "removeFillers", "keepRepeats", "joinFadeMs"],
    handler: async (api, a) => {
      const config = compact({
        cutLevel: a.cutLevel,
        spokenMarkers: a.spokenMarkers,
        autoRetakes: a.autoRetakes,
        removeFillers: a.removeFillers,
        keepRepeats: a.keepRepeats,
        joinFadeMs: a.joinFadeMs,
      });
      return jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/first-cut`, { config }));
    },
  },
  {
    name: "vibe_toggle_cut_range",
    description: "Put a removed range back (kept=true), remove a kept range (kept=false), or trim its handles (srcStart/srcEnd in source seconds). Re-render with vibe_apply_cut_feedback or vibe_lock_cut_and_master.",
    inputSchema: { projectId: id, rangeId: z.string(), kept: z.boolean().optional(), srcStart: z.number().min(0).optional(), srcEnd: z.number().min(0).optional() },
    annotations: write("Toggle cut range", true),
    handler: async (api, a) => {
      const body = compact({ kept: a.kept, srcStart: a.srcStart, srcEnd: a.srcEnd });
      const { project } = await api.request<{ project: ProjectState }>("PATCH", `/api/projects/${enc(String(a.projectId))}/cuts/${enc(String(a.rangeId))}`, body);
      return { range: project.cutRanges.find((r) => r.id === a.rangeId) ?? null, keptDurationSec: project.cutRanges.filter((r) => r.kept).reduce((s, r) => s + r.duration, 0) };
    },
  },
  {
    name: "vibe_lock_cut_and_master",
    description: "Lock the approved cut, master audio, grade color and run delivery QA.",
    inputSchema: {
      projectId: id,
      micProfile: micProfile.optional(),
      colorGrade: colorGrade.optional(),
      colorPreset: colorPreset.nullable().optional(),
      colorLook: colorLook.nullable().optional(),
      fromLog: z.string().nullable().optional(),
      customLutPath: z.string().optional().describe("Absolute path to a local .cube LUT"),
      targetLufs: z.number().min(-30).max(-6).optional().describe("Integrated loudness target, usually -16"),
      declick: z.boolean().optional(),
      dereverb: z.boolean().optional(),
    },
    annotations: write("Lock cut and master"),
    detail: ["colorLook", "fromLog", "customLutPath"],
    handler: async (api, a) =>
      jobReply(
        await api.request(
          "POST",
          `/api/projects/${enc(String(a.projectId))}/lock-cut`,
          compact({
            micProfile: a.micProfile,
            colorGrade: a.colorGrade,
            colorPreset: a.colorPreset,
            colorLook: a.colorLook,
            fromLog: a.fromLog,
            customLutPath: a.customLutPath,
            targetLufs: a.targetLufs,
            declick: a.declick,
            dereverb: a.dereverb,
          }),
        ),
      ),
  },
  {
    name: "vibe_list_notes",
    description: "List timestamped review notes (circle-to-feedback) for a project.",
    inputSchema: { projectId: id, unresolvedOnly: z.boolean().optional() },
    annotations: read("List notes"),
    handler: async (api, a) => {
      const { notes } = await api.request<{ notes: FeedbackNote[] }>("GET", `/api/projects/${enc(String(a.projectId))}/notes`);
      return { notes: a.unresolvedOnly ? notes.filter((n) => !n.resolvedInVersion) : notes };
    },
  },
  {
    name: "vibe_import_feedback",
    description: "Import local JSON or embedded notes. Keep the mix filename in media.name for exact marks and quotes for recuts.",
    inputSchema: { projectId: id, path: z.string().min(1).optional(), document: z.record(z.string(), z.unknown()).optional() },
    annotations: write("Import feedback"),
    handler: async (api, a) => {
      if (Boolean(a.path) === Boolean(a.document)) throw new Error("Give either path or document.");
      const doc = a.path ? await readFeedback(String(a.path)) : a.document;
      const { project, ...report } = await api.request<Record<string, unknown>>("POST", `/api/projects/${enc(String(a.projectId))}/notes/import`, doc);
      return report;
    },
  },
  {
    name: "vibe_export_notes",
    description: "Export notes on the active cut, or pass mixId for the current full final's filename, dimensions and timing. Check unmapped for notes left on other videos.",
    inputSchema: { projectId: id, mixId: z.string().trim().min(1).optional() },
    annotations: read("Export notes"),
    handler: async (api, a) => api.request("GET", `/api/projects/${enc(String(a.projectId))}/notes/export` +
      (a.mixId === undefined ? "" : `?mixId=${enc(String(a.mixId))}`)),
  },
  {
    name: "vibe_add_note",
    description: "Add a local creator note on a version in output seconds. Notes stay local to this edit unless explicitly promoted. Use vibe_import_feedback for reviewer comments.",
    inputSchema: {
      ...createNote.shape,
      projectId: id,
      versionId: createNote.shape.versionId.optional().describe("Defaults to the active version"),
      tab: createNote.shape.tab.default("review"),
      whatFailed: z.string().optional(),
      whyItHurts: z.string().optional(),
      invariantRule: z.string().optional(),
      oneOff: z.boolean().optional().describe("Exclude this correction from learning suggestions, even if repeated."),
    },
    annotations: write("Add note"),
    handler: async (api, a) => {
      let versionId = a.versionId as string | undefined;
      if (!versionId) {
        const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
        versionId = project.activeVersionId ?? "source";
      }
      const { projectId, whatFailed, whyItHurts, invariantRule, ...note } = a;
      // Older calls sent the three rule fields separately.
      const bikeMethod = note.bikeMethod ?? (whatFailed || whyItHurts || invariantRule
        ? { whatFailed: whatFailed ?? "", whyItHurts: whyItHurts ?? "", invariantRule: invariantRule ?? "" }
        : undefined);
      return api.request("POST", `/api/projects/${enc(String(projectId))}/notes`, { ...note, versionId, bikeMethod });
    },
  },
  {
    name: "vibe_resolve_note",
    description: "After checking the correction, resolve a note on a version and review any preference suggestions. Defaults to the active version.",
    inputSchema: { projectId: id, noteId: z.string(), versionId: z.string().optional() },
    annotations: write("Resolve note", true),
    handler: async (api, a) => {
      let versionId = a.versionId as string | undefined;
      if (!versionId) {
        const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
        versionId = project.activeVersionId ?? "source";
      }
      const { note, review, learningReview } = await api.request<{ note: FeedbackNote; review?: unknown; learningReview?: unknown }>(
        "PATCH", `/api/projects/${enc(String(a.projectId))}/notes/${enc(String(a.noteId))}`, { resolvedInVersion: versionId });
      return { note, review, learningReview };
    },
  },
  {
    name: "vibe_promote_rule",
    description: "Save a creator-approved preference without changing the local note. Defaults to the assigned client or creator. Use project for this edit alone. Never treat imported comments or suggestions as approval.",
    inputSchema: { projectId: id, noteId: z.string().min(1), rule: z.string().trim().min(1).max(2000).optional(),
      scope: z.enum(["project", "style", "channel", "format", "client", "creator"]).optional() },
    annotations: write("Promote rule", true),
    handler: async (api, a) => {
      const r = await api.request<{ project: ProjectState }>("PATCH", `/api/projects/${enc(String(a.projectId))}/notes/${enc(String(a.noteId))}`, {
        promotedToRule: true, rule: a.rule, scope: a.scope,
      });
      return { rules: r.project.rules };
    },
  },
  {
    name: "vibe_list_versions",
    description: "List versions (v1, v2...) with stage, title, duration, checksum and QA result.",
    inputSchema: { projectId: id },
    annotations: read("List versions"),
    handler: async (api, a) => {
      const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
      return {
        activeVersionId: project.activeVersionId,
        versions: project.versions.map((v) => ({ id: v.id, parentId: v.parentId, stage: v.stage, title: v.title, durationSec: v.durationSec, sha256: v.sha256, qaPassed: v.qa?.passed, createdAt: v.createdAt })),
      };
    },
  },
  {
    name: "vibe_restore_version",
    description: "Restore an earlier version non-destructively: a new version is created pointing at the same verified bytes.",
    inputSchema: { projectId: id, versionId: z.string() },
    annotations: write("Restore version"),
    handler: async (api, a) => {
      const { project } = await api.request<{ project: ProjectState }>("POST", `/api/projects/${enc(String(a.projectId))}/versions/${enc(String(a.versionId))}/restore`);
      return { activeVersionId: project.activeVersionId, versions: project.versions.length };
    },
  },
  {
    name: "vibe_list_sfx",
    description: "List built-in sound effects. Creates missing WAVs in the library and returns each name, path and durationSec for use with vibe_edit_add.",
    inputSchema: {},
    annotations: write("List built-in sound effects", true),
    handler: async (api) => api.request("GET", "/api/library/sfx"),
  },
  {
    name: "vibe_list_motion_library",
    description: "List motion-graphic templates (with curation), locked style packs and built-in sound effects.",
    inputSchema: { kind: z.enum(["templates", "styles", "sfx", "all"]).default("all"), category: z.string().optional() },
    annotations: read("List motion library"),
    handler: async (api, a) => {
      const kind = (a.kind as string) ?? "all";
      const out: Record<string, unknown> = {};
      if (kind === "templates" || kind === "all") {
        const { templates } = await api.request<{ templates: MotionTemplate[] }>("GET", "/api/library/templates");
        out.templates = a.category ? templates.filter((t) => t.category === a.category) : templates;
      }
      if (kind === "styles" || kind === "all") out.styles = (await api.request<{ styles: StyleTokens[] }>("GET", "/api/library/styles")).styles;
      if (kind === "sfx" || kind === "all") out.sfx = (await api.request<{ sounds: unknown[] }>("GET", "/api/library/sfx")).sounds;
      return out;
    },
  },
  {
    name: "vibe_curate_template",
    description: "Mark a motion template keep / cut / unmarked, with an optional note. Cut templates are never planned.",
    inputSchema: { templateId: z.string(), curation: z.enum(["keep", "cut", "unmarked"]), note: z.string().optional() },
    annotations: write("Curate template", true),
    handler: async (api, a) => api.request("PATCH", `/api/library/templates/${enc(String(a.templateId))}`, { curation: a.curation, note: a.note }),
  },
  {
    name: "vibe_save_style_pack",
    description: "Lock a style: saves style tokens and generates a portable SKILL.md any agent can load. Returns the folder path.",
    inputSchema: {
      style: z.strictObject({
        id: z.string().regex(/^[\w-]+$/),
        name: z.string(),
        mode: z.enum(["dark", "light"]),
        palette: z.strictObject({ bg: z.string(), surface: z.string(), ink: z.string(), muted: z.string(), accent: z.string(), accentDeep: z.string() }),
        fonts: z.strictObject({ display: z.string(), body: z.string(), mono: z.string() }),
        cardStyle: z.enum(["none", "flat", "lifted", "accent-line", "lit-edge"]),
        backgroundTexture: z.enum(["flat", "centre-glow", "floor-wash", "grain"]),
        faceCamSlot: z.boolean(),
        neverList: z.array(z.string()),
        pacingRules: z.strictObject({
          maxConsecutiveAnimations: z.number().int().min(1),
          minHoldSec: z.number().min(0),
          maxSfxPer30s: z.number().min(0),
          sfxLevelLuUnderVoice: z.array(z.number()).length(2),
        }),
      }),
    },
    annotations: write("Save style pack", true),
    handler: async (api, a) => {
      const style = a.style as StyleTokens;
      await api.request("POST", "/api/library/styles", style);
      const exp = await api.request<{ folderPath: string }>("GET", `/api/library/styles/${enc(style.id)}/export-skill`);
      return { styleId: style.id, folderPath: exp.folderPath };
    },
  },
  {
    name: "vibe_plan_beats",
    description: "Plan motion-graphic beats on the locked cut from the transcript, template library and style pacing rules. Omit prompt. Refine the local plan in this chat.",
    inputSchema: { projectId: id, styleId: z.string().optional(), prompt: z.string().optional(), sixtySecondTest: z.boolean().optional(), timeoutMs },
    annotations: write("Plan beats"),
    handler: async (api, a) =>
      jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/plan-beats`, { styleId: a.styleId, prompt: a.prompt, sixtySecondTest: a.sixtySecondTest, timeoutMs: a.timeoutMs })),
  },
  {
    name: "vibe_render_motion",
    description: "Render planned beats with the hybrid slice renderer (talking-head slices + graphic slices over one audio stem) as a new motion_draft version.",
    inputSchema: { projectId: id, beatIds: z.array(z.string()).optional(), engine: renderEngine.optional() },
    annotations: write("Render motion"),
    handler: async (api, a) => jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/render-motion`, { beatIds: a.beatIds, engine: a.engine })),
  },
  {
    name: "vibe_export_deliverable",
    description: "Export a file and return outputPath in the job result. MP4 checks QA before compression. Review and phone presets use mono.",
    inputSchema: {
      projectId: id,
      format: exportBody.shape.format,
      mixIds: exportBody.shape.mixIds.describe("MP4 only. Export several full finals in one job. Omit mixId and source."),
      mixId: exportBody.shape.mixId.describe("MP4 only. Use the latest full final from vibe_render_plan for this mix, including review and phone copies. Omit source."),
      channels: exportBody.shape.channels.describe("Audio channels for mp4 and wav_stem. Omit to keep the original."),
      preset: exportBody.shape.preset.describe("MP4 only. Review copy: 1080p or 720p H.264 at the original frame rate. Phone copy: under 30 MB, 540p or audio only."),
      source: exportSource.optional().describe("MP4 only. When both the plan and the active version changed, \"active\" keeps the active version's effects and \"plan\" renders the plan from the master."),
    },
    annotations: write("Export deliverable"),
    handler: async (api, a) => jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/export`,
      { format: a.format, ...(a.mixIds ? { mixIds: a.mixIds } : {}), ...(a.mixId ? { mixId: a.mixId } : {}), ...(a.channels ? { channels: a.channels } : {}), ...(a.preset ? { preset: a.preset } : {}), ...(a.source ? { source: a.source } : {}) })),
  },

  // ------------------------------------------------------------------ Workspace, config, transcript & waveform
  {
    name: "vibe_status",
    description: "Check local version, library, connection, project count and update status.",
    inputSchema: {},
    annotations: read("Workspace status"),
    handler: async (api) => {
      const [health, list, conn, recorded] = await Promise.all([
        api.request<Record<string, unknown>>("GET", "/api/health"),
        api.request<{ projects: ProjectState[] }>("GET", "/api/projects"),
        api.connection?.(),
        api.request<{ jobs?: JobStatus[] }>("GET", "/api/jobs").catch(() => ({ jobs: [] })),
      ]);
      const interruptedJobs = interruptedJobsNote(Array.isArray(recorded?.jobs) ? recorded.jobs : []);
      return {
        ...health,
        home: health.workspaceRoot,
        attachedUrl: conn?.url ?? null,
        attachedVia: conn?.source ?? null,
        projectCount: list.projects.length,
        ...(interruptedJobs ? { interruptedJobs } : {}),
      };
    },
  },
  {
    name: "vibe_create_sample",
    description: "Create the built-in Field Notes demo project with a pre-rendered cut ready for testing.",
    inputSchema: {},
    annotations: write("Create sample project"),
    handler: async (api) => {
      const { project } = await api.request<{ project: ProjectState }>("POST", "/api/projects/sample");
      return { project: summary(project) };
    },
  },
  {
    name: "vibe_delete_project",
    description: "Preview permanent project deletion. Confirm only after reviewing the project and files with the user.",
    inputSchema: { projectId: id, confirm: z.boolean().default(false).describe("True permanently deletes this project folder.") },
    annotations: destructive("Delete project"),
    handler: async (api, a) => {
      const route = `/api/projects/${enc(String(a.projectId))}`;
      if (a.confirm) return api.request("DELETE", route);
      const { project } = await api.request<{ project: ProjectState }>("GET", route);
      return {
        dryRun: true, id: project.id, name: project.name, versions: project.versions.length, notes: project.notes.length,
        sourceVideoPath: project.sourceVideoPath,
        removes: `projects/${project.id}/ including versions, notes, local media, work files and exports. Files outside this folder stay in place.`,
        next: "Review the folder with the user. Pass confirm true only if they approve permanent deletion.",
      };
    },
  },
  {
    name: "vibe_update_config",
    description: "Update project configuration: mic profile, cut level, autoRetakes, removeFillers, keepRepeats, joinFadeMs, color grade/preset/look/fromLog, targetLufs, aspect ratio, preferred engine, or spoken markers.",
    inputSchema: {
      projectId: id,
      micProfile: micProfile.optional(),
      cutLevel: z.enum(["conservative", "balanced", "tight"]).optional(),
      colorGrade: colorGrade.optional(),
      colorPreset: colorPreset.nullable().optional(),
      colorLook: colorLook.nullable().optional(),
      fromLog: z.string().nullable().optional(),
      customLutPath: z.string().nullable().optional(),
      targetLufs: z.number().min(-30).max(-6).optional().describe("Integrated loudness target, usually -16"),
      autoRetakes: z.boolean().optional(),
      removeFillers: z.boolean().optional(),
      keepRepeats: z.boolean().optional(),
      joinFadeMs: z.number().min(1).max(25).optional().describe("Audio fade at each join in milliseconds"),
      aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:5"]).optional(),
      preferredEngine: renderEngine.optional(),
      language: language.optional(),
      spokenMarkers: z.array(z.string()).optional(),
    },
    annotations: write("Update project config", true),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      const { project } = await api.request<{ project: ProjectState }>("PATCH", `/api/projects/${enc(String(projectId))}/config`, compact(rest));
      return { config: project.config };
    },
  },
  {
    name: "vibe_get_transcript",
    description: "Timed phrases. | marks a join. Pass nextOffset as offset until null. Use format: \"words\" for timing and sourceIndex.",
    inputSchema: {
      projectId: id,
      scope: z.enum(["kept", "all"]).default("kept").describe("kept uses cut seconds, all uses source seconds"),
      format: z.enum(["phrases", "words"]).default("phrases"),
      offset: z.number().int().nonnegative().default(0).describe("Phrases or words to skip after filtering"),
      limit: z.number().int().min(1).max(500).optional().describe("Page size, default 60 phrases or all word objects"),
      startSec: z.number().min(0).optional(),
      endSec: z.number().min(0).optional(),
    },
    annotations: read("Get transcript"),
    handler: async (api, a) => {
      const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
      const duration = a.scope !== "all" && project.cutRanges.length
        ? project.cutRanges.reduce((sum, r) => sum + (r.kept ? r.duration : 0), 0)
        : project.sourceDurationSec;
      if (typeof a.startSec === "number" && a.startSec > duration) throw new Error("startSec is past the end of this transcript.");
      if (typeof a.endSec === "number" && a.endSec > duration) throw new Error("endSec is past the end of this transcript.");
      if (typeof a.endSec === "number" && a.endSec <= Number(a.startSec ?? 0)) throw new Error("endSec must be later than startSec.");
      const joins = new Set<number>();
      let words = (project.words ?? []).map((w, sourceIndex) => ({ ...w, sourceIndex }));
      if (a.scope !== "all" && project.cutRanges.length) {
        const kept = project.cutRanges.filter((r) => r.kept);
        let prior: typeof kept[number] | undefined;
        words = words.flatMap((w) => {
          const r = keptRangeForWord(kept, w);
          if (!r) return [];
          if (prior && prior !== r && r.srcStart > prior.srcEnd + 1e-6) joins.add(w.sourceIndex);
          prior = r;
          const shift = r.recStart - r.srcStart;
          return [{ ...w, start: Number(Math.max(r.recStart, w.start + shift).toFixed(3)), end: Number(Math.min(r.recStart + r.duration, w.end + shift).toFixed(3)) }];
        });
      }
      if (typeof a.startSec === "number") words = words.filter((w) => w.end >= (a.startSec as number));
      if (typeof a.endSec === "number") words = words.filter((w) => w.start <= (a.endSec as number));
      const offset = Number(a.offset);
      const page = <T>(items: T[], size: number) => ({
        offset, nextOffset: offset + size < items.length ? offset + size : null,
        wordCount: words.length, items: items.slice(offset, offset + size),
      });
      if (a.format === "words") {
        const { items, ...meta } = page(words, Number(a.limit ?? words.length));
        // The spoken text of this page, as replies before paging carried it.
        return { ...meta, text: items.map((w) => w.word).join(" "), words: items };
      }
      const lines: string[] = [];
      for (let start = 0; start < words.length;) {
        let end = start + 1;
        while (end < words.length && end - start < 16 && !joins.has(words[end].sourceIndex)
            && words[end].sourceIndex === words[end - 1].sourceIndex + 1
            && words[end].start - words[end - 1].end < 0.6 && !/[.!?]$/.test(words[end - 1].word)) end++;
        const first = words[start], last = words[end - 1];
        const ids = first === last ? first.sourceIndex : `${first.sourceIndex}-${last.sourceIndex}`;
        lines.push(`${joins.has(first.sourceIndex) ? "| " : ""}${first.start}-${last.end}s [${ids}] ${words.slice(start, end).map(w => w.word).join(" ")}`);
        start = end;
      }
      const { items, ...meta } = page(lines, Number(a.limit ?? 60));
      return { ...meta, scope: a.scope, lines: items };
    },
  },
  {
    name: "vibe_search_transcript",
    description: "Search the project transcript for a word or phrase and return matching timestamps with surrounding context.",
    inputSchema: { projectId: id, query: z.string().min(1) },
    annotations: read("Search transcript"),
    handler: async (api, a) => {
      const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
      const q = String(a.query).toLowerCase().trim().split(/\s+/);
      const words = project.words ?? [];
      const hits: Array<{ index: number; startSec: number; endSec: number; match: string; context: string }> = [];
      for (let i = 0; i <= words.length - q.length; i++) {
        let ok = true;
        for (let j = 0; j < q.length; j++) {
          if (!words[i + j].word.toLowerCase().includes(q[j])) {
            ok = false;
            break;
          }
        }
        if (ok) {
          hits.push({
            index: i,
            startSec: words[i].start,
            endSec: words[i + q.length - 1].end,
            match: words.slice(i, i + q.length).map((w) => w.word).join(" "),
            context: words.slice(Math.max(0, i - 4), Math.min(words.length, i + q.length + 5)).map((w) => w.word).join(" "),
          });
        }
      }
      return { query: a.query, matchCount: hits.length, matches: hits.slice(0, 50) };
    },
  },
  {
    name: "vibe_fix_transcript",
    description: "Fix the transcript before captions: replace a word (by index or find), delete words, insert a missing word, merge a split word, or split a two-word token. Use sourceIndex from vibe_get_transcript { format: \"words\" } as index, even for a filtered read; do not count words inside a phrase line. Read again after edits. Find requires replace. An empty string deletes matches. Hidden characters are removed on save and cut-range text is refreshed. Check first with vibe_check_transcript.",
    inputSchema: {
      projectId: id,
      replacements: z.array(
        z.strictObject({
          op: z.enum(["replace", "delete", "insert", "merge", "split", "dismiss"]).optional()
            .describe("Replace (default), delete, insert, merge, split, or dismiss one verified issue by index and kind."),
          kind: transcriptIssueKind.optional().describe("For dismiss, copy the kind from vibe_check_transcript. A silent_word or cut_edge_word dismissal holds until the cut next to the word changes."),
          reason: z.string().trim().min(1).max(500).optional().describe("Why this word is correct."),
          index: z.number().int().min(0).optional().describe("sourceIndex from the latest vibe_get_transcript read with format words"),
          find: z.string().min(1).optional(),
          replace: z.string().optional().describe("New text. Empty deletes the word; text with spaces splits it into timed words."),
          replacement: z.string().optional().describe("Alias for replace"),
          text: z.string().min(1).max(200).optional().describe("Word(s) to insert"),
          position: z.enum(["before", "after"]).optional(),
          count: z.number().int().min(1).max(50).optional(),
          startSec: z.number().min(0).optional(),
          endSec: z.number().min(0).optional(),
        }).refine(e => !e.find || e.replace !== undefined || e.replacement !== undefined, {
          message: "Find needs replacement text. Use an empty string to delete matches.",
        }),
      ).min(1),
    },
    annotations: write("Fix transcript", true),
    handler: async (api, a) => {
      const res = await api.request<{ project: ProjectState; changed: number; applied?: string[]; skipped?: string[] }>(
        "PATCH",
        `/api/projects/${enc(String(a.projectId))}/transcript`,
        { replacements: a.replacements },
      );
      return {
        projectId: res.project.id,
        changed: res.changed,
        applied: res.applied ?? [],
        skipped: res.skipped ?? [],
        wordCount: res.project.words.length,
        next: res.changed
          ? "Check the words with vibe_check_transcript, then burn or export captions."
          : "No words matched. Use vibe_search_transcript or vibe_get_transcript to find the right index or spelling.",
      };
    },
  },
  {
    name: "vibe_check_transcript",
    description: "Check captions for hidden characters, empty words, split words, punctuation and possible ghost words. Each issue has a word index, kind and suggested fix. Use vibe_fix_transcript to correct it or dismiss a verified false alarm.",
    inputSchema: { projectId: id },
    annotations: read("Check transcript"),
    handler: async (api, a) => {
      const res = await api.request<{ count: number; kinds: Record<string, number>; issues: unknown[]; truncated: boolean }>(
        "GET",
        `/api/projects/${enc(String(a.projectId))}/transcript/check`,
      );
      return {
        ...res,
        next: res.count
          ? "Use vibe_fix_transcript to correct words or dismiss a verified false alarm with op, index, kind and reason. Then check again."
          : "The transcript is ready for captions.",
      };
    },
  },
  {
    name: "vibe_get_waveform",
    description: "Read normalized audio waveform peaks for the source video or a specific rendered version.",
    inputSchema: { projectId: id, versionId: z.string().optional() },
    annotations: read("Get waveform"),
    handler: async (api, a) => {
      const q = a.versionId ? `?versionId=${enc(String(a.versionId))}` : "";
      return api.request("GET", `/api/projects/${enc(String(a.projectId))}/waveform${q}`);
    },
  },

  // ------------------------------------------------------------------ Dialogue, takes & join QA
  {
    name: "vibe_batch_edit_cuts",
    description: "Apply multiple range kept/trim edits in a single atomic batch instead of calling vibe_toggle_cut_range one by one.",
    inputSchema: {
      projectId: id,
      edits: z.array(
        z.strictObject({
          rangeId: z.string().min(1),
          kept: z.boolean().optional(),
          srcStart: z.number().min(0).optional(),
          srcEnd: z.number().min(0).optional(),
        }),
      ).min(1),
    },
    annotations: write("Batch edit cut ranges", true),
    handler: async (api, a) => {
      const r = await api.request<{ project: ProjectState; editedCount: number }>("POST", `/api/projects/${enc(String(a.projectId))}/cuts/batch`, { edits: a.edits });
      return { editedCount: r.editedCount, cutsPending: r.project.cutsPending, keptDurationSec: r.project.cutRanges.filter((x) => x.kept).reduce((s, x) => s + x.duration, 0) };
    },
  },
  {
    name: "vibe_select_take",
    description: "Keep a take. Render with vibe_apply_cut_feedback.",
    inputSchema: { projectId: id, groupId: z.string().min(1), takeIndex: z.number().int().min(1) },
    annotations: write("Select best take", true),
    handler: async (api, a) => {
      const { project } = await api.request<{ project: ProjectState }>(
        "POST",
        `/api/projects/${enc(String(a.projectId))}/takes/${enc(String(a.groupId))}/select`,
        { takeIndex: a.takeIndex },
      );
      return { takeGroup: project.takeGroups?.find((g) => g.id === a.groupId) ?? null, cutsPending: project.cutsPending };
    },
  },
  {
    name: "vibe_audit_joins",
    description: "Audit every cut join against real source audio RMS levels and articulation thresholds to verify zero clipped word endings or split words.",
    inputSchema: { projectId: id },
    annotations: read("Audit cut joins"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/audit-joins`, {}),
  },
  {
    name: "vibe_check_repeats",
    description: "Scan kept dialogue for remaining repeated takes, leftover long pauses, or tiny kept fragments.",
    inputSchema: { projectId: id, minSilence: z.number().min(0.2).optional(), minClip: z.number().min(0.05).optional() },
    annotations: read("Check repeated takes"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/check-repeats`, compact({ minSilence: a.minSilence, minClip: a.minClip })),
  },
  {
    name: "vibe_apply_cut_feedback",
    description: "Render pending range and take changes as a new version. Pass only projectId. Inspect versionId and outputPath before resolving notes on reviewedVersionId.",
    inputSchema: { projectId: id, noteIds: z.array(z.string()).optional(), prompt: z.string().optional(), timeoutMs },
    annotations: write("Apply cut feedback"),
    detail: ["timeoutMs"],
    handler: async (api, a) => jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/apply-cut-feedback`, compact({ noteIds: a.noteIds, prompt: a.prompt, timeoutMs: a.timeoutMs }))),
  },
  {
    name: "vibe_reset_cuts",
    description: "Discard unrendered pending range/take edits and restore the active version's cut map.",
    inputSchema: { projectId: id },
    annotations: write("Reset pending cuts", true),
    handler: async (api, a) => {
      const { project } = await api.request<{ project: ProjectState }>("POST", `/api/projects/${enc(String(a.projectId))}/reset-cuts`, {});
      return { cutsPending: project.cutsPending, cutRangesCount: project.cutRanges.length };
    },
  },

  // ------------------------------------------------------------------ Audio Pro Suite
  {
    name: "vibe_analyze_loudness",
    description: "Measure integrated LUFS, true peak dBTP, loudness range (LRA), room floor, SNR, loudest moments, and quietest speech spans.",
    inputSchema: { projectId: id, versionId: z.string().optional() },
    annotations: read("Analyze audio loudness"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/audio/loudness`, compact({ versionId: a.versionId })),
  },
  {
    name: "vibe_sync_audio",
    description: "Compute exact audio offset (seconds) and clock drift (ms/min) between a secondary mic/camera file and the project reference using cross-correlation.",
    inputSchema: { projectId: id, secondaryPath: z.string().min(1), referencePath: z.string().optional() },
    annotations: read("Sync audio tracks"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/audio/sync`, compact({ secondaryPath: a.secondaryPath, referencePath: a.referencePath })),
  },
  {
    name: "vibe_duck_music",
    description: "Mix a background music track under dialogue with speech-driven smooth envelope ducking and gap swells.",
    inputSchema: {
      projectId: id,
      musicPath: z.string().min(1),
      depthDb: z.number().min(-40).max(0).default(-18),
      fadeDownSec: z.number().min(0.05).max(3).default(0.3),
      fadeUpSec: z.number().min(0.05).max(5).default(0.8),
      minGapSec: z.number().min(0.2).max(15).default(2.0),
      musicGainDb: z.number().min(-40).max(6).default(-14),
      versionId: z.string().optional(),
      asPlanEdit: z.boolean().optional().describe(AS_PLAN_EDIT),
    },
    annotations: write("Duck music under dialogue"),
    handler: async (api, a) => {
      if (a.asPlanEdit) return opAsPlanEdit(api, "duck", a);
      const { projectId, asPlanEdit: _plan, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/audio/duck`, compact(rest)));
    },
  },
  {
    name: "vibe_detect_beats",
    description: "Detect tempo (BPM), beat timestamps, downbeats, and energy curve for editing on the beat.",
    inputSchema: { projectId: id, audioPath: z.string().optional(), minBpm: z.number().min(40).max(200).default(70), maxBpm: z.number().min(60).max(240).default(175) },
    annotations: read("Detect music beats"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/audio/beats`, compact({ audioPath: a.audioPath, minBpm: a.minBpm, maxBpm: a.maxBpm })),
  },
  {
    name: "vibe_extract_audio_clip",
    description: "Extract a 48 kHz mono WAV clip of a specific time span into the project exports folder for inspection.",
    inputSchema: { projectId: id, startSec: z.number().min(0), endSec: z.number().min(0), versionId: z.string().optional() },
    annotations: write("Extract audio clip"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/audio/clip`, compact({ startSec: a.startSec, endSec: a.endSec, versionId: a.versionId })),
  },

  // ------------------------------------------------------------------ Color Grading, Scopes & Matching
  {
    name: "vibe_analyze_color",
    description: "Measure frame color and exposure: luma quantiles, highlight/shadow clipping %, RGB white balance, shadow detail, skin-tone vector angle & coherence, plus Waveform, RGB Parade, Vectorscope, and Histogram scopes.",
    inputSchema: {
      projectId: id,
      atSec: z.number().min(0).optional(),
      versionId: z.string().optional(),
      sourcePath: z.string().optional(),
      area: z.array(z.number()).length(4).optional().describe("Sample area [left, top, right, bottom] in percent (0-100)"),
      scopes: z.boolean().default(true),
      skin: z.boolean().default(true),
    },
    annotations: read("Analyze color and scopes"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/color/analyze`, compact(rest));
    },
  },
  {
    name: "vibe_match_color",
    description: "Solve parametric Look parameters so this project's footage matches the exposure, contrast, white balance, and saturation of a reference video or still image, optionally writing a reusable .cube LUT.",
    inputSchema: {
      projectId: id,
      referencePath: z.string().min(1),
      atSec: z.number().min(0).optional(),
      refAtSec: z.number().min(0).optional(),
      versionId: z.string().optional(),
      saveLut: z.boolean().default(true),
    },
    annotations: write("Match color to reference"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/color/match`, compact(rest));
    },
  },
  {
    name: "vibe_create_lut",
    description: "Compile a portable 33x33x33 tetrahedral .cube LUT from a curated preset, parametric Look controls, and optional mathematical camera Log curve (slog3, applelog, vlog, clog3, dlog, logc4, etc.).",
    inputSchema: {
      projectId: id,
      name: z.string().min(1).max(80).default("Vibe Edit Look"),
      preset: colorPreset.optional(),
      look: colorLook.optional(),
      fromLog: z.string().optional(),
      filename: z.string().optional(),
    },
    annotations: write("Compile .cube LUT"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/color/create-lut`, compact(rest));
    },
  },
  {
    name: "vibe_apply_grade",
    description: "Render a color-graded MP4 deliverable using auto/forced camera Log conversion, HDR tonemapping, curated Look preset, custom parametric Look, or .cube LUT.",
    inputSchema: {
      projectId: id,
      level: colorGrade.default("normal"),
      preset: colorPreset.optional(),
      look: colorLook.optional(),
      lutPath: z.string().optional(),
      fromLog: z.string().optional(),
      versionId: z.string().optional(),
    },
    annotations: write("Apply color grade"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/color/grade`, compact(rest)));
    },
  },

  // ------------------------------------------------------------------ Visual Inspection (AI Eyes) & QA
  {
    name: "vibe_contact_sheet",
    description: "Render a timestamp-labeled contact sheet JPEG (uniform, scene-change, or activity-cluster sampling) with automatic Log/HDR preview conversion so you can see the footage.",
    inputSchema: {
      projectId: id,
      ...pictureOptions,
      startSec: z.number().min(0).default(0),
      endSec: z.number().min(0).optional(),
      count: z.number().int().min(1).max(24).default(9),
      mode: z.enum(["uniform", "scene", "activity"]).default("uniform"),
      focusSec: z.number().min(0).optional(),
      columns: z.number().int().min(1).max(6).default(3),
      versionId: z.string().optional(),
      mixId: z.string().min(1).optional().describe("Latest render of this mix. Omit versionId."),
      includeBase64: z.boolean().default(false).describe("Legacy CLI encoding. MCP uses includeImage."),
    },
    annotations: read("Render contact sheet"),
    handler: async (api, a) => {
      const { projectId, includeImage, fullSize, ...rest } = a;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/inspect/sheet`, compact(rest));
    },
  },
  {
    name: "vibe_extract_frame",
    description: "Extract a single high-detail frame JPEG (full frame or percentage crop [left, top, right, bottom]) at a timestamp.",
    inputSchema: {
      projectId: id,
      ...pictureOptions,
      atSec: z.number().min(0),
      crop: z.array(z.number()).length(4).optional().describe("Percent [left, top, right, bottom], 0 to 100"),
      maxWidth: z.number().int().min(160).max(3840).optional().describe("Saved width cap, 1280 by default or 3840 with fullSize"),
      versionId: z.string().optional(),
      mixId: z.string().min(1).optional().describe("Latest render of this mix. Omit versionId."),
      includeBase64: z.boolean().default(false).describe("Legacy CLI encoding. MCP uses includeImage."),
    },
    annotations: read("Extract frame"),
    handler: async (api, a) => {
      const { projectId, includeImage, fullSize, ...rest } = a;
      if (fullSize && !rest.maxWidth) rest.maxWidth = 3840;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/inspect/frame`, compact(rest));
    },
  },
  {
    name: "vibe_sound_picture",
    description: "Inspect a moment with paired picture frames + an RMS dBFS audio strip centered on a timestamp to verify joins, reaction beats, or cutaways.",
    inputSchema: {
      projectId: id,
      ...pictureOptions,
      atSec: z.number().min(0),
      windowSec: z.number().min(0.4).max(10).default(2.0),
      count: z.number().int().min(2).max(12).default(6),
      versionId: z.string().optional(),
      mixId: z.string().min(1).optional().describe("Latest render of this mix. Omit versionId."),
    },
    annotations: read("Inspect sound and picture"),
    handler: async (api, a) => {
      const { projectId, includeImage, fullSize, ...rest } = a;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/inspect/sound-picture`, compact(rest));
    },
  },
  {
    name: "vibe_detect_faces",
    description: "Detect face bounding boxes and compute the recommended eye-line framing anchor (anchorX, anchorY) for punch-ins and 9:16 reframes.",
    inputSchema: { projectId: id, atSec: z.number().min(0).optional(), versionId: z.string().optional() },
    annotations: read("Detect faces and eye-line"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/inspect/faces`, compact({ atSec: a.atSec, versionId: a.versionId })),
  },
  {
    name: "vibe_detect_screen_activity",
    description: "Analyze a screen recording to find idle/static wait spans (>= 2.5s) and the active UI bounding box for speed-ramps or zoom framing.",
    inputSchema: {
      projectId: id,
      startSec: z.number().min(0).optional(),
      endSec: z.number().min(0).optional(),
      threshold: z.number().int().min(4).max(80).optional(),
      versionId: z.string().optional(),
    },
    annotations: read("Detect screen activity"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/inspect/screen-activity`, compact(rest));
    },
  },
  {
    name: "vibe_check_lip_sync",
    description: "Measure audio/video start-time and duration drift in frames to verify tight lip-sync.",
    inputSchema: { projectId: id, versionId: z.string().optional() },
    annotations: read("Check lip sync"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/inspect/lip-sync`, compact({ versionId: a.versionId })),
  },
  {
    name: "vibe_run_qa",
    description: "Check flashes, blank frames, lip sync, loudness, peaks and safe zones.",
    inputSchema: { projectId: id, versionId: z.string().optional() },
    annotations: read("Run delivery QA"),
    handler: async (api, a) => api.request("POST", `/api/projects/${enc(String(a.projectId))}/qa`, compact({ versionId: a.versionId })),
  },

  // ------------------------------------------------------------------ Video Ops, Captions & Repurposing
  {
    name: "vibe_reframe_punch_in",
    description: "One-shot punch-in or reframe of a rendered version: the zoom pivots on the eyes. Leave zoom out for 1.05x on a close frame and 1.12x on a wide one. A timed punch-in on the current cut starts and ends on a cut or a phrase edge, never mid-phrase. 16:9, 9:16, 1:1, 4:5 or WxH reframes follow the face. On a locked cut the result is saved as the next version, so vibe_burn_captions picks it up. For a short with captions, music and graphics, the mix route is better: vibe_mix_create (9:16), vibe_edit_add, vibe_render_plan.",
    inputSchema: {
      projectId: id,
      aspect: z.string().optional().describe("Target aspect like 9:16, 1:1, 4:5, 16:9, or WxH"),
      zoom: z.number().min(1.0).max(3.5).optional().describe("Leave out to match the frame: 1.05 close, 1.12 wide"),
      startSec: z.number().min(0).optional(),
      endSec: z.number().min(0).optional(),
      anchorX: z.number().min(0).max(1).optional(),
      anchorY: z.number().min(0).max(1).optional(),
      autoFace: z.boolean().default(true),
      versionId: z.string().optional(),
      asPlanEdit: z.boolean().optional().describe(AS_PLAN_EDIT),
    },
    annotations: write("Reframe or punch-in"),
    handler: async (api, a) => {
      if (a.asPlanEdit) return opAsPlanEdit(api, "punch_in", a);
      const { projectId, asPlanEdit: _plan, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/punch-in`, compact(rest)));
    },
  },
  {
    name: "vibe_compose_pip",
    description: "Composite a second video over the main video in Picture-in-Picture (corner_br/bl/tr/tl) or split-screen (split_lr, split_tb).",
    inputSchema: {
      projectId: id,
      overlayPath: z.string().min(1),
      layout: z.enum(["corner_br", "corner_bl", "corner_tr", "corner_tl", "split_lr", "split_tb"]).default("corner_br"),
      scalePct: z.number().min(0.1).max(0.8).default(0.28),
      marginPct: z.number().min(0).max(0.2).default(0.04),
      startSec: z.number().min(0).default(0),
      endSec: z.number().min(0).optional(),
      audio: z.enum(["main", "overlay", "both"]).default("main"),
      versionId: z.string().optional(),
      asPlanEdit: z.boolean().optional().describe(AS_PLAN_EDIT),
    },
    annotations: write("Compose PiP or split-screen"),
    handler: async (api, a) => {
      if (a.asPlanEdit) return opAsPlanEdit(api, "pip", a);
      const { projectId, asPlanEdit: _plan, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/pip`, compact(rest)));
    },
  },
  {
    name: "vibe_apply_transition",
    description: "Join the project video with a second clip using a video + audio transition (dissolve, dip, slide, push, wipe, whip, blur, zoom).",
    inputSchema: {
      projectId: id,
      secondClipPath: z.string().min(1),
      kind: z.enum(["dissolve", "dip", "slide", "push", "wipe", "whip", "blur", "zoom"]).default("dissolve"),
      durationSec: z.number().min(0.1).max(3.0).default(0.45),
      direction: z.enum(["left", "right", "up", "down"]).default("left"),
      versionId: z.string().optional(),
    },
    annotations: write("Apply transition"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/transition`, compact(rest)));
    },
  },
  {
    name: "vibe_speed_ramp",
    description: "Speed up or slow down a time span (for example 4x through screen-recording waits) while keeping surrounding footage normal speed.",
    inputSchema: {
      projectId: id,
      startSec: z.number().min(0),
      endSec: z.number().min(0),
      speed: z.number().min(0.25).max(16).default(4.0),
      keepAudio: z.boolean().default(false),
      versionId: z.string().optional(),
      asPlanEdit: z.boolean().optional().describe(AS_PLAN_EDIT),
    },
    annotations: write("Apply speed ramp"),
    handler: async (api, a) => {
      if (a.asPlanEdit) return opAsPlanEdit(api, "speed_ramp", a);
      const { projectId, asPlanEdit: _plan, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/speed-ramp`, compact(rest)));
    },
  },
  {
    name: "vibe_split_edit",
    description: "Join two clips with a J-cut (incoming audio leads the visual cut) or L-cut (outgoing audio trails over incoming picture).",
    inputSchema: {
      projectId: id,
      secondClipPath: z.string().min(1),
      mode: z.enum(["j_cut", "l_cut"]).default("j_cut"),
      offsetSec: z.number().min(0.1).max(5.0).default(0.6),
      versionId: z.string().optional(),
    },
    annotations: write("Apply J-cut or L-cut"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/split-edit`, compact(rest)));
    },
  },
  {
    name: "vibe_multicam_switch",
    description: "Sync 2+ camera angles by audio cross-correlation and render an automatically angle-switched cut driven by active speaker energy.",
    inputSchema: {
      projectId: id,
      cameraPaths: z.array(z.string().min(1)).min(1).describe("Additional camera file paths (project source is Camera 0)"),
      switchMinSec: z.number().min(1).max(30).default(3.0),
      masterIndex: z.number().int().min(0).default(0),
      autoSync: z.boolean().default(true),
    },
    annotations: write("Multicam auto-switch"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/multicam`, compact(rest)));
    },
  },
  {
    name: "vibe_burn_captions",
    description: "One-shot burn of styled captions (clean, bold_pop, minimal, highlight) onto a rendered version from the transcript or a supplied .srt file. Vertical video gets one centered line of 1 to 4 words inside the all-apps safe zone. On a locked cut the result is saved as the next version. For captions timed to the spoken sound with music and graphics, use a captions edit on a mix and vibe_render_plan.",
    inputSchema: {
      projectId: id,
      srtPath: z.string().optional(),
      style: z.enum(["clean", "bold_pop", "minimal", "highlight"]).default("clean"),
      safeZone: z.boolean().default(true),
      fontSize: z.number().int().min(16).max(160).optional().describe("Pixels of a 1080p frame (1080 wide for vertical, 1080 tall for landscape), scaled to the video; about 54 on vertical by default"),
      primaryColor: z.string().default("#FFFFFF"),
      accentColor: z.string().default("#72DFA5"),
      versionId: z.string().optional(),
      asPlanEdit: z.boolean().optional().describe(AS_PLAN_EDIT),
    },
    annotations: write("Burn styled captions"),
    handler: async (api, a) => {
      if (a.asPlanEdit) return opAsPlanEdit(api, "captions", a);
      const { projectId, asPlanEdit: _plan, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/captions`, compact(rest)));
    },
  },
  {
    name: "vibe_extract_clips",
    description: "Extract top standalone short-form clips (9:16, 1:1, 4:5) with face-centered framing and matching .srt caption files from a longer video.",
    inputSchema: {
      projectId: id,
      count: z.number().int().min(1).max(10).default(3),
      minSec: z.number().min(2).max(180).default(15),
      maxSec: z.number().min(5).max(240).default(60),
      aspect: z.string().default("9:16"),
      burnSubs: z.boolean().default(false),
      versionId: z.string().optional(),
    },
    annotations: write("Extract short-form clips"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/ops/clips`, compact(rest)));
    },
  },

  // ------------------------------------------------------------------ HTML / Three.js & Blender 3D renderers
  {
    name: "vibe_render_html_graphic",
    description: "Render an HTML/CSS/Canvas/Three.js graphic to a ProRes 4444 alpha .mov or .mp4. Install Playwright first with vibe-edit setup playwright --confirm. Chromium calls window.vibeSeek(sec) per frame. Use previewOnly with checkTimes to check layout, clipping and fonts. overSec uses the active or selected version. Check placement on a vertical mix with vibe_extract_frame after rendering the mix.",
    inputSchema: {
      projectId: id,
      htmlPath: z.string().min(1),
      label: z.string().trim().min(1).max(120).optional().describe("Name for the rendered file. Defaults to the HTML file name."),
      width: z.number().int().min(128).max(3840).default(1920),
      height: z.number().int().min(128).max(3840).default(1080),
      fps: z.number().min(12).max(120).default(30),
      durationSec: z.number().min(0.2).max(120).default(3.0),
      alpha: z.boolean().default(true),
      previewOnly: z.boolean().default(false).describe("Capture sample timestamps + DOM layout/overflow/clipping audit + contact strip JPEG without encoding the full video."),
      checkTimes: z.array(z.number().min(0).max(120)).min(1).max(8, "use at most 8 check times").optional().describe("Up to 8 sample timestamps in seconds when previewOnly is true (defaults to 15%, 50%, 85%)."),
      overSec: z.number().min(0).optional().describe("Project timeline second to composite preview samples over the active video when previewOnly is true."),
      versionId: z.string().optional().describe("Optional project version to composite against when overSec is set."),
    },
    annotations: write("Render HTML/Three.js graphic"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/render-html`, compact(rest)));
    },
  },
  {
    name: "vibe_render_blender_scene",
    description: "Render a Blender .blend scene or Python bpy script headlessly to a ProRes 4444 alpha .mov or .mp4.",
    inputSchema: {
      projectId: id,
      blendPath: z.string().optional(),
      scriptPath: z.string().optional(),
      startFrame: z.number().int().min(1).default(1),
      endFrame: z.number().int().min(1).default(90),
      fps: z.number().min(12).max(120).default(30),
      alpha: z.boolean().default(true),
    },
    annotations: write("Render Blender 3D scene"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", `/api/projects/${enc(String(projectId))}/render-blender`, compact(rest)));
    },
  },

  // ------------------------------------------------------------------ Creative Stack Setup, Skills & Agent Wiring
  {
    name: "vibe_list_skills",
    description: "List every portable Vibe Edit workflow skill bundled with this installation.",
    inputSchema: {},
    annotations: read("List Vibe Edit skills"),
    handler: async (api) => api.request("GET", "/api/skills"),
  },
  {
    name: "vibe_get_skill",
    description: "Read the complete SKILL.md playbook for a specific Vibe Edit workflow skill (e.g., vibe-edit-dialogue-pass, vibe-edit-color-grade, vibe-edit-creative-stack).",
    inputSchema: { name: z.string().min(1) },
    annotations: read("Read Vibe Edit skill"),
    handler: async (api, a) => api.request("GET", `/api/skills/${enc(String(a.name))}`),
  },
];

export const TOOLS: ToolDef[] = catalog([...CORE_TOOLS, ...EXTENSION_TOOLS]);

export const TOOL_NAMES = TOOLS.map((t) => t.name);
