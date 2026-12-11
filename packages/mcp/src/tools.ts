import type { FeedbackNote, JobStatus, MotionTemplate, ProjectState, StyleTokens } from "@vibe-edit/shared";
import { z, type ZodRawShape } from "zod";
import type { VibeApi } from "./client.js";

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
  handler: (api: VibeApi, args: Record<string, unknown>) => Promise<unknown>;
}

const id = z.string().min(1).describe("Project id from vibe_list_projects");
const micProfile = z.enum(["no_mic", "wireless", "dynamic", "shotgun", "off"]);
const colorGrade = z.enum(["off", "light", "normal", "heavy"]);
const category = z.enum(["cut", "audio", "color", "motion", "caption", "pacing", "style", "other"]);
const enc = encodeURIComponent;

const read = (title: string): ToolAnnotations => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const write = (title: string, idempotent = false): ToolAnnotations => ({ title, readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: false });

const JOB_HINT = "Started in the background. Check progress with vibe_get_project { projectId, jobId }; do not wait in a loop.";
const jobReply = (r: { job: JobStatus }) => ({ job: { id: r.job.id, kind: r.job.kind, status: r.job.status }, next: JOB_HINT });

function summary(p: ProjectState) {
  return {
    id: p.id,
    name: p.name,
    sourceDurationSec: p.sourceDurationSec,
    currentTab: p.currentTab,
    cutLocked: p.cutLocked,
    activeVersionId: p.activeVersionId,
    versions: p.versions.length,
    openNotes: p.notes.filter((n) => !n.resolvedInVersion).length,
    beats: p.beats.length,
    config: p.config,
    updatedAt: p.updatedAt,
  };
}

const PROJECT_PARTS = ["words", "cutRanges", "notes", "beats", "versions", "rules"] as const;

export const TOOLS: ToolDef[] = [
  {
    name: "vibe_list_projects",
    description: "List Vibe Edit projects with their stage, active version and open note count.",
    inputSchema: {},
    annotations: read("List projects"),
    handler: async (api) => ({ projects: (await api.request<{ projects: ProjectState[] }>("GET", "/api/projects")).projects.map(summary) }),
  },
  {
    name: "vibe_create_project",
    description: "Create a project from a video file already on this computer (absolute path). Nothing is copied or uploaded.",
    inputSchema: {
      name: z.string().min(1).max(120),
      sourceVideoPath: z.string().min(1).describe("Absolute path to the raw recording"),
      cutLevel: z.enum(["tight", "balanced", "conservative"]).optional().describe("tight for short-form, balanced for long-form"),
      micProfile: micProfile.optional(),
      aspectRatio: z.enum(["16:9", "9:16", "1:1"]).optional(),
    },
    annotations: write("Create project"),
    handler: async (api, a) => {
      const config = Object.fromEntries(Object.entries({ cutLevel: a.cutLevel, micProfile: a.micProfile, aspectRatio: a.aspectRatio }).filter(([, v]) => v !== undefined));
      const r = await api.request<{ project: ProjectState }>("POST", "/api/projects", { name: a.name, sourceVideoPath: a.sourceVideoPath, config });
      return { project: summary(r.project) };
    },
  },
  {
    name: "vibe_get_project",
    description: "Read one project. Returns a compact summary plus the parts you ask for. Pass jobId to read a background job's progress and logs.",
    inputSchema: {
      projectId: id,
      include: z.array(z.enum(PROJECT_PARTS)).optional().describe("Extra parts to return, e.g. [\"cutRanges\",\"notes\"]"),
      jobId: z.string().optional(),
    },
    annotations: read("Get project"),
    handler: async (api, a) => {
      const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
      const out: Record<string, unknown> = { project: summary(project), joinMetrics: project.joinMetrics, audioMetrics: project.audioMetrics, colorMetrics: project.colorMetrics };
      for (const part of (a.include as string[] | undefined) ?? []) out[part] = project[part as (typeof PROJECT_PARTS)[number]];
      if (a.jobId) {
        const { job } = await api.request<{ job: JobStatus }>("GET", `/api/jobs/${enc(String(a.jobId))}`);
        out.job = { ...job, logs: job.logs.slice(-20) };
      }
      return out;
    },
  },
  {
    name: "vibe_run_first_cut",
    description: "Start the first cut: transcription (or acoustic fallback), silence/breath/marker removal at the chosen level, boundary checks, single-pass render as a new version.",
    inputSchema: { projectId: id, cutLevel: z.enum(["tight", "balanced", "conservative"]).optional(), spokenMarkers: z.array(z.string()).optional() },
    annotations: write("Run first cut"),
    handler: async (api, a) => {
      const config = Object.fromEntries(Object.entries({ cutLevel: a.cutLevel, spokenMarkers: a.spokenMarkers }).filter(([, v]) => v !== undefined));
      return jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/first-cut`, { config }));
    },
  },
  {
    name: "vibe_toggle_cut_range",
    description: "Put a removed range back (kept=true), remove a kept range (kept=false), or trim its handles (srcStart/srcEnd in source seconds). Re-render with vibe_run_first_cut is not needed: the next lock or feedback pass renders it.",
    inputSchema: { projectId: id, rangeId: z.string(), kept: z.boolean().optional(), srcStart: z.number().min(0).optional(), srcEnd: z.number().min(0).optional() },
    annotations: write("Toggle cut range", true),
    handler: async (api, a) => {
      const body = Object.fromEntries(Object.entries({ kept: a.kept, srcStart: a.srcStart, srcEnd: a.srcEnd }).filter(([, v]) => v !== undefined));
      const { project } = await api.request<{ project: ProjectState }>("PATCH", `/api/projects/${enc(String(a.projectId))}/cuts/${enc(String(a.rangeId))}`, body);
      return { range: project.cutRanges.find((r) => r.id === a.rangeId) ?? null, keptDurationSec: project.cutRanges.filter((r) => r.kept).reduce((s, r) => s + r.duration, 0) };
    },
  },
  {
    name: "vibe_lock_cut_and_master",
    description: "Lock the approved cut and run one mastering pass: mic-profile audio to -16 LUFS (limiter at -2 dBFS, mono 48 kHz), auto-Log colour grade, delivery QA.",
    inputSchema: { projectId: id, micProfile: micProfile.optional(), colorGrade: colorGrade.optional(), customLutPath: z.string().optional() },
    annotations: write("Lock cut and master"),
    handler: async (api, a) =>
      jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/lock-cut`, { micProfile: a.micProfile, colorGrade: a.colorGrade, customLutPath: a.customLutPath })),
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
    name: "vibe_add_note",
    description: "Add a timestamped feedback note on a version (output time in seconds). Optional what-failed / why / rule breakdown.",
    inputSchema: {
      projectId: id,
      versionId: z.string().optional().describe("Defaults to the active version"),
      tab: z.enum(["review", "motion"]).default("review"),
      timestampSec: z.number().min(0),
      endTimestampSec: z.number().min(0).optional(),
      text: z.string().min(1),
      category,
      spokenQuote: z.string().optional(),
      whatFailed: z.string().optional(),
      whyItHurts: z.string().optional(),
      invariantRule: z.string().optional(),
    },
    annotations: write("Add note"),
    handler: async (api, a) => {
      let versionId = a.versionId as string | undefined;
      if (!versionId) {
        const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
        versionId = project.activeVersionId ?? "source";
      }
      const bikeMethod = a.whatFailed || a.whyItHurts || a.invariantRule
        ? { whatFailed: String(a.whatFailed ?? ""), whyItHurts: String(a.whyItHurts ?? ""), invariantRule: String(a.invariantRule ?? "") }
        : undefined;
      return api.request("POST", `/api/projects/${enc(String(a.projectId))}/notes`, {
        versionId, tab: a.tab ?? "review", timestampSec: a.timestampSec, endTimestampSec: a.endTimestampSec, text: a.text,
        category: a.category, spokenQuote: a.spokenQuote, bikeMethod, marks: [],
      });
    },
  },
  {
    name: "vibe_resolve_note",
    description: "Mark a note resolved in a version (defaults to the active version).",
    inputSchema: { projectId: id, noteId: z.string(), versionId: z.string().optional() },
    annotations: write("Resolve note", true),
    handler: async (api, a) => {
      let versionId = a.versionId as string | undefined;
      if (!versionId) {
        const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
        versionId = project.activeVersionId ?? undefined;
      }
      const r = await api.request<{ note: FeedbackNote }>("PATCH", `/api/projects/${enc(String(a.projectId))}/notes/${enc(String(a.noteId))}`, { resolvedInVersion: versionId });
      return { note: r.note };
    },
  },
  {
    name: "vibe_promote_rule",
    description: "Promote a note to a durable dated rule (saved to the project and .vibe-edit/rules.md) so future edits follow it. Optional rule text replaces the note text.",
    inputSchema: { projectId: id, noteId: z.string(), rule: z.string().optional() },
    annotations: write("Promote rule", true),
    handler: async (api, a) => {
      const r = await api.request<{ project: ProjectState }>("PATCH", `/api/projects/${enc(String(a.projectId))}/notes/${enc(String(a.noteId))}`, {
        promotedToRule: true, ...(a.rule ? { text: a.rule } : {}),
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
      style: z.object({
        id: z.string().regex(/^[\w-]+$/),
        name: z.string(),
        mode: z.enum(["dark", "light"]),
        palette: z.object({ bg: z.string(), surface: z.string(), ink: z.string(), muted: z.string(), accent: z.string(), accentDeep: z.string() }),
        fonts: z.object({ display: z.string(), body: z.string(), mono: z.string() }),
        cardStyle: z.enum(["none", "flat", "lifted", "accent-line", "lit-edge"]),
        backgroundTexture: z.enum(["flat", "centre-glow", "floor-wash", "grain"]),
        faceCamSlot: z.boolean(),
        neverList: z.array(z.string()),
        pacingRules: z.object({
          maxConsecutiveAnimations: z.number().int().min(1),
          minHoldSec: z.number().min(0),
          maxSfxPer30s: z.number().min(0),
          sfxLevelLuUnderVoice: z.tuple([z.number(), z.number()]),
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
    description: "Plan motion-graphic beats on the locked cut from the transcript, template library and style pacing rules. Optional prompt refines the plan with your agent.",
    inputSchema: { projectId: id, styleId: z.string().optional(), prompt: z.string().optional(), sixtySecondTest: z.boolean().optional() },
    annotations: write("Plan beats"),
    handler: async (api, a) =>
      jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/plan-beats`, { styleId: a.styleId, prompt: a.prompt, sixtySecondTest: a.sixtySecondTest })),
  },
  {
    name: "vibe_render_motion",
    description: "Render planned beats with the hybrid slice renderer (talking-head slices + graphic slices over one audio stem) as a new motion_draft version.",
    inputSchema: { projectId: id, beatIds: z.array(z.string()).optional(), engine: z.enum(["hyperframes", "remotion", "canvas"]).optional() },
    annotations: write("Render motion"),
    handler: async (api, a) => jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/render-motion`, { beatIds: a.beatIds, engine: a.engine })),
  },
  {
    name: "vibe_export_deliverable",
    description: "Export the active version as MP4 (with QA), or hand off to an NLE: FCPXML, OTIO, SRT/WebVTT captions, mastered 48kHz WAV stem, or ProRes 4444 alpha plates.",
    inputSchema: { projectId: id, format: z.enum(["mp4", "prores_alpha_plates", "fcpxml", "otio", "srt", "vtt", "wav_stem"]) },
    annotations: write("Export deliverable"),
    handler: async (api, a) => jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/export`, { format: a.format })),
  },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);
