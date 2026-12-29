import { JOB_HINT } from "./tools-job.js";
import type { JobStatus } from "@vibe-edit/shared";
import { z } from "zod";
import type { VibeApi } from "./client.js";
import type { ToolAnnotations, ToolDef } from "./tools.js";

const id = z.string().min(1).describe("Project id from vibe_list_projects");
const mixId = z.string().optional().describe("Mix id from vibe_mix_list. Default: main");
const enc = encodeURIComponent;

const read = (title: string): ToolAnnotations => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const write = (title: string, idempotent = false): ToolAnnotations => ({
  title, readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: false,
});
const destructive = (title: string): ToolAnnotations => ({
  title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
});


const jobReply = (r: { job: JobStatus }) => ({ job: { id: r.job.id, kind: r.job.kind, status: r.job.status }, next: JOB_HINT });

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

const KINDS = ["zoom", "overlay", "graphic", "captions", "title", "transition", "speed", "freeze", "music", "sfx", "move", "grade", "audio_fx"] as const;

const PARAMS_HELP = [
  "Params by kind.",
  "zoom: scale, or from and to, rampSec, anchor {x,y} 0-1, panTo {x,y}, face true to aim at the detected face, easing, keyframes [{at, scale, x, y, ease}] (at = seconds from the edit start).",
  "overlay (B-roll): path, mode full|pip, position corner_br|corner_bl|corner_tr|corner_tl|center|left|right|custom, x, y, scale, margin, radius, fit cover|contain, inSec, audio mute|mix|replace, gainDb, fadeSec, durationSec, speakerInset true or {position corner_br|corner_bl|corner_tr|corner_tl, scale 0.1-0.6 (default 0.3), margin, radius} to keep the whole speaker frame in a rounded corner inset over full-frame B-roll (inside the safe zone; vertical defaults to top right).",
  "overlay split: mode split_lr or split_tb, path, inSec, fit cover|contain, audio mute|mix|replace. Main picture is left or top.",
  "graphic (alpha plate): path of a plate from vibe_render_html_graphic, vibe_render_blender_scene or vibe_render_motion, or htmlPath, or text with subtext. Use mode full or pip.",
  "captions: font, size (pixels of a 1080p frame: 1080 wide for vertical, 1080 tall for landscape; scaled to the mix, so the same number looks the same on a 4K mix; default 54 vertical, about 59 landscape), weight regular|bold, color, highlightColor, outlineColor, outline and shadow (same pixels as size), blur, box, boxColor, position bottom|middle|top, maxChars, maxLines, maxWords (portrait 4), highlightWords, uppercase, offsetSec (delay highlights), snapOnsets (start words on their sound, default on), firstCueAtZero (show the first cue from frame 0), holdSec, offsetX (-0.3 to 0.3, 0 centered), offsetY (fraction of height, positive down, clamped to the safe zone, middle + 0.15 centers at 65%), sideMargin, platform all|youtube|shorts|tiktok|reels|generic (vertical default all).",
  "title: text, subtext, style lower_third|card, position left|center|right, color, accent, bg, fontSize, durationSec.",
  "transition (at a cut join near srcStart): type dissolve|dip_black|dip_white|push|slide|wipe|zoom|whip, durationSec, direction left|right|up|down.",
  "transition audio only: type j_cut (incoming sound early) or l_cut (outgoing sound late), offsetSec (default 0.5, up to 5). Needs unused original audio at a normal-speed cut before locking.",
  "speed (needs srcEnd): speed 0.1-16, audio pitch|mute, rampSec 0-60 source seconds to ease at each edge (default 0, capped at half each kept span).",
  "freeze (omit srcEnd): durationSec in output seconds, audio continue (default) or silence for the main track. Picture resumes in sync. The timeline stays the same length.",
  "music: path, luUnderVoice (22 to 24 LU below the voice for phones, quiet default 27) or gainDb (not both), fadeInSec, fadeOutSec, duck words|sidechain|none, duckDb, attackSec, releaseSec.",
  "sfx: path from vibe_list_sfx or a local file, luUnderVoice (18 to 22 for phones, quiet default 27) or gainDb (not both), durationSec.",
  "move (needs srcEnd): mode move|copy, to start|end|before, toSrc (source seconds, with to before).",
  "grade: preset, look, lutPath (.cube) or level light|normal|heavy; srcEnd limits it to a range.",
  "audio_fx (needs srcEnd): gainDb or mute, rampSec.",
].join(" ");

const wordAnchorShape = z.strictObject({
  phrase: z.string().min(1).max(400).optional().describe("Spoken words from vibe_get_transcript to anchor this edit on"),
  occurrence: z.number().int().min(1).optional().describe("Which saying of phrase (1 = first) when it repeats"),
  nearSec: z.number().min(0).optional().describe("Source seconds near the intended saying when phrase repeats"),
  startWord: z.number().int().min(0).optional().describe("Word number from vibe_get_transcript"),
  endWord: z.number().int().min(0).optional().describe("Optional ending word number to also set srcEnd"),
  span: z.boolean().optional().describe("Set true to also set srcEnd to the end of the matched words"),
}).describe("Place this edit on spoken words instead of typing srcStart. Fails if those words are cut.");

const editShape = z.strictObject({
  id: z.string().regex(/^[\w-]{1,64}$/).optional().describe("Optional stable id, useful for linking in the same call"),
  kind: z.enum(KINDS),
  srcStart: z.number().min(0).optional().describe("Start in seconds (source time unless timeBase is output). Omit when using atWord."),
  srcEnd: z.number().min(0).optional().describe("End in seconds; omit for a moment (title, sfx, transition)"),
  atWord: wordAnchorShape.optional(),
  label: z.string().max(120).optional().describe("Short name shown in review"),
  reason: z.string().max(2000).optional().describe("Why this edit helps, shown to the reviewer"),
  params: z.record(z.string(), z.unknown()).default({}).describe("By kind, e.g. zoom {scale}, freeze {durationSec,audio}, captions {size,position}, overlay {path}, music {path,luUnderVoice}. See vibe_edit_update params for all options."),
  status: z.enum(["proposed", "kept"]).optional().describe("Default proposed; use kept only when the user already approved it"),
  linkedTo: z.array(z.string()).optional().describe("Edit ids reviewed together with this one"),
  needsReview: z.boolean().optional(),
});

const timeBase = z.enum(["source", "output"]).optional()
  .describe("Seconds in the source (default) or current cut.");

const planPath = (projectId: unknown, rest = "") => `/api/projects/${enc(String(projectId))}/plan${rest}`;

export const PLAN_TOOLS: ToolDef[] = [
  {
    name: "vibe_plan_get",
    description: "Read one mix's edit plan: every edit (zoom, B-roll, captions, music and more) with its status, plus the mix list and undo depth. Use it before adding, reviewing or rendering edits.",
    inputSchema: { projectId: id, mixId },
    annotations: read("Read the edit plan"),
    handler: async (api, a) => api.request("GET", planPath(a.projectId, a.mixId ? `?mixId=${enc(String(a.mixId))}` : "")),
  },
  {
    name: "vibe_edit_add",
    description: "Use srcStart or atWord to propose edits. Set luUnderVoice for music or sfx. Keep proposals with vibe_edit_review before rendering.",
    inputSchema: {
      projectId: id,
      mixId,
      timeBase,
      link: z.boolean().optional().describe("Link every edit in this call so keep, reject and reopen move them together"),
      edits: z.array(editShape).min(1).max(100),
    },
    annotations: write("Add plan edits"),
    detail: ["link", "edits.id", "edits.label", "edits.reason", "edits.status", "edits.linkedTo", "edits.needsReview",
      "edits.atWord.occurrence", "edits.atWord.nearSec", "edits.atWord.startWord", "edits.atWord.endWord", "edits.atWord.span"],
    handler: async (api, a) => {
      const edits = (a.edits as Record<string, unknown>[]).map((e) => ({ ...compact(e), createdBy: "agent" }));
      return api.request("POST", planPath(a.projectId, "/edits"), compact({ mixId: a.mixId, timeBase: a.timeBase, link: a.link, edits }));
    },
  },
  {
    name: "vibe_edit_update",
    description: "Change one plan edit: timing, label, reason or params (merged unless replaceParams is true). Use it to fix an edit flagged by vibe_plan_validate or a reviewer note. Changing timing or params clears its before/after clips.",
    inputSchema: {
      projectId: id,
      mixId,
      editId: z.string().min(1),
      timeBase,
      label: z.string().max(120).optional(),
      reason: z.string().max(2000).optional(),
      srcStart: z.number().min(0).optional(),
      srcEnd: z.number().min(0).nullable().optional().describe("null removes the end time"),
      params: z.record(z.string(), z.unknown()).optional().describe(PARAMS_HELP),
      replaceParams: z.boolean().optional().describe("Replace all params instead of merging"),
      linkedTo: z.array(z.string()).optional(),
      needsReview: z.boolean().optional(),
      reviewNote: z.string().max(2000).nullable().optional(),
    },
    annotations: write("Update a plan edit", true),
    handler: async (api, a) => {
      const { projectId, editId, ...rest } = a;
      return api.request("PATCH", planPath(projectId, `/edits/${enc(String(editId))}`), compact(rest));
    },
  },
  {
    name: "vibe_edit_review",
    description: "Keep, reject or reopen plan edits when the user decides. Linked edits move together.",
    inputSchema: {
      projectId: id,
      mixId,
      editIds: z.array(z.string().min(1)).min(1).max(500),
      decision: z.enum(["keep", "reject", "reopen"]),
      note: z.string().max(2000).optional().describe("Reviewer note saved on each edit"),
    },
    annotations: write("Review plan edits", true),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return api.request("POST", planPath(projectId, "/edits/review"), compact(rest));
    },
  },
  {
    name: "vibe_edits_list",
    description: "List plan edits filtered by needs_review, proposed, kept or rejected. Use it to find what still needs a decision.",
    inputSchema: {
      projectId: id,
      mixId,
      filter: z.enum(["all", "needs_review", "proposed", "kept", "rejected"]).default("all"),
    },
    annotations: read("List plan edits"),
    handler: async (api, a) => {
      const q = new URLSearchParams(compact({ mixId: a.mixId, filter: a.filter }) as Record<string, string>);
      return api.request("GET", planPath(a.projectId, `/edits?${q.toString()}`));
    },
  },
  {
    name: "vibe_render_plan",
    description: "Use preview for review and final for delivery. Renders kept edits and reports omitted proposals. A full main final over a locked cut saves a version.",
    inputSchema: {
      projectId: id,
      mixId,
      mode: z.enum(["preview", "final"]).default("preview"),
      range: z.string().regex(/^\s*\d+(\.\d+)?\s*-\s*\d+(\.\d+)?\s*$/).optional().describe("Output seconds a-b, for example 12.5-20"),
      includeProposed: z.boolean().optional().describe("Also render proposed edits (default: kept only)"),
      previewHeight: z.union([z.literal(360), z.literal(540), z.literal(720)]).optional(),
      saveVersion: z.boolean().optional().describe("Only for a full render over a locked cut"),
      channels: z.enum(["mono", "stereo"]).optional().describe("Leave out to keep the input channel layout."),
    },
    annotations: write("Render the edit plan"),
    detail: ["previewHeight", "saveVersion", "channels"],
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return jobReply(await api.request("POST", planPath(projectId, "/render"), compact(rest)));
    },
  },
  {
    name: "vibe_preview_edit",
    description: "Render short before and after clips around one plan edit so the reviewer can compare. Use it for any edit a person should see before keeping. Returns a job; the clip URLs land on the edit's preview field.",
    inputSchema: {
      projectId: id,
      mixId,
      editId: z.string().min(1),
      padSec: z.number().min(0).max(5).optional().describe("Seconds of context on each side (default 1)"),
      previewHeight: z.union([z.literal(360), z.literal(540), z.literal(720)]).optional(),
    },
    annotations: write("Preview one edit"),
    handler: async (api, a) => {
      const { projectId, editId, ...rest } = a;
      return jobReply(await api.request("POST", planPath(projectId, `/edits/${enc(String(editId))}/preview`), compact(rest)));
    },
  },
  {
    name: "vibe_mix_create",
    description: "Use a new mix for a different shape such as a 9:16 Short. It copies edits, follows the face when the aspect changes and sets caption safe zones. Pass its mixId to vibe_edit_add. For phone playback set luUnderVoice in params to 22 to 24 for music and 18 to 22 for effects. The default of 27 is quiet.",
    inputSchema: {
      projectId: id,
      name: z.string().min(1).max(80),
      aspect: z.enum(["16:9", "9:16", "1:1", "4:5", "custom"]),
      width: z.number().int().min(64).max(8192).optional(),
      height: z.number().int().min(64).max(8192).optional(),
      fromMixId: z.string().optional().describe("Mix to copy edits from. Default: main"),
      copyEdits: z.boolean().optional(),
      reframe: z.enum(["face", "center", "fit"]).optional(),
      platform: z.enum(["generic", "youtube", "all", "shorts", "tiktok", "reels"]).optional(),
    },
    annotations: write("Create a mix"),
    handler: async (api, a) => {
      const { projectId, ...rest } = a;
      return api.request("POST", `/api/projects/${enc(String(projectId))}/mixes`, compact(rest));
    },
  },
  {
    name: "vibe_mix_list",
    description: "List a project's mixes (main plus any shorts or other aspects) with edit counts and the latest render. Use it to pick a mixId.",
    inputSchema: { projectId: id },
    annotations: read("List mixes"),
    handler: async (api, a) => api.request("GET", `/api/projects/${enc(String(a.projectId))}/mixes`),
  },
  {
    name: "vibe_mix_update",
    description: "Rename a mix or change its aspect, size, reframing or caption platform. Use it when a short needs a different shape or safe zone.",
    inputSchema: {
      projectId: id,
      mixId: z.string().min(1),
      name: z.string().min(1).max(80).optional(),
      aspect: z.enum(["16:9", "9:16", "1:1", "4:5", "custom"]).optional(),
      width: z.number().int().min(64).max(8192).optional(),
      height: z.number().int().min(64).max(8192).optional(),
      reframe: z.enum(["face", "center", "fit"]).optional(),
      platform: z.enum(["generic", "youtube", "all", "shorts", "tiktok", "reels"]).optional(),
    },
    annotations: write("Update a mix", true),
    handler: async (api, a) => {
      const { projectId, mixId: m, ...rest } = a;
      return api.request("PATCH", `/api/projects/${enc(String(projectId))}/mixes/${enc(String(m))}`, compact(rest));
    },
  },
  {
    name: "vibe_mix_delete",
    description: "Delete a mix and its plan. The main mix cannot be deleted. vibe_plan_undo restores it. Use only when the user asks to drop a mix.",
    inputSchema: { projectId: id, mixId: z.string().min(1) },
    annotations: destructive("Delete a mix"),
    handler: async (api, a) => api.request("DELETE", `/api/projects/${enc(String(a.projectId))}/mixes/${enc(String(a.mixId))}`),
  },
  {
    name: "vibe_plan_validate",
    description: "Check a mix's plan: anchors removed by the cut, overlapping edits, offscreen placement, missing files and edits the renderer would skip. Flags problems as needs review. Use it after cut changes and before a final render.",
    inputSchema: { projectId: id, mixId },
    annotations: write("Validate the edit plan", true),
    handler: async (api, a) => api.request("POST", planPath(a.projectId, "/validate"), compact({ mixId: a.mixId })),
  },
  {
    name: "vibe_plan_undo",
    description: "Undo the last plan change (add, update, review, mix change). The last 50 plan states are kept. Use when the user wants the previous plan back.",
    inputSchema: { projectId: id },
    annotations: write("Undo a plan change"),
    handler: async (api, a) => api.request("POST", planPath(a.projectId, "/undo"), {}),
  },
  {
    name: "vibe_plan_redo",
    description: "Redo the plan change undone last. Use after vibe_plan_undo when the user wants it back.",
    inputSchema: { projectId: id },
    annotations: write("Redo a plan change"),
    handler: async (api, a) => api.request("POST", planPath(a.projectId, "/redo"), {}),
  },
];

// ---------------------------------------------------------------------------- existing operations as plan edits

export const AS_PLAN_EDIT = "Add this as a proposed edit in the main mix's plan (times in the current cut) instead of rendering a separate file now";

export type PlanOp = "punch_in" | "pip" | "speed_ramp" | "captions" | "duck";

function opEdit(op: PlanOp, a: Record<string, unknown>): Record<string, unknown> {
  switch (op) {
    case "punch_in": {
      if (a.aspect) throw new Error("A new aspect is a mix: use vibe_mix_create instead of asPlanEdit.");
      if (a.startSec === undefined || a.endSec === undefined) throw new Error("asPlanEdit needs startSec and endSec.");
      const anchored = a.anchorX !== undefined || a.anchorY !== undefined;
      return {
        kind: "zoom", srcStart: a.startSec, srcEnd: a.endSec,
        params: compact({
          scale: a.zoom ?? 1.12,
          anchor: anchored ? { x: a.anchorX ?? 0.5, y: a.anchorY ?? 0.42 } : undefined,
          face: !anchored && a.autoFace !== false ? true : undefined,
        }),
      };
    }
    case "pip": {
      const layout = String(a.layout ?? "corner_br");
      const audio = { main: "mute", overlay: "replace", both: "mix" }[String(a.audio ?? "main")] ?? "mute";
      return {
        kind: "overlay", srcStart: a.startSec ?? 0, srcEnd: a.endSec,
        params: layout.startsWith("split_") ? { path: a.overlayPath, mode: layout, audio }
          : compact({ path: a.overlayPath, mode: "pip", position: layout, scale: a.scalePct, margin: a.marginPct, audio }),
      };
    }
    case "speed_ramp":
      return { kind: "speed", srcStart: a.startSec, srcEnd: a.endSec, params: { speed: a.speed ?? 4, audio: a.keepAudio ? "pitch" : "mute" } };
    case "captions": {
      if (a.srtPath) throw new Error("Plan captions follow the transcript; leave out srtPath or asPlanEdit.");
      const looks: Record<string, Record<string, unknown>> = {
        clean: {}, bold_pop: { weight: "bold", uppercase: true, highlightWords: true }, minimal: { outline: 1, shadow: 0 }, highlight: { highlightWords: true },
      };
      return {
        kind: "captions", srcStart: 0,
        params: compact({ ...looks[String(a.style ?? "clean")], size: a.fontSize, color: a.primaryColor, highlightColor: a.accentColor }),
      };
    }
    case "duck":
      return {
        kind: "music", srcStart: 0,
        params: compact({
          path: a.musicPath, gainDb: a.musicGainDb, duck: "words", duckDb: a.depthDb, attackSec: a.fadeDownSec,
          releaseSec: a.fadeUpSec, minGapSec: a.minGapSec,
        }),
      };
  }
}

/** Shared by the per-operation tools: add the operation to the plan instead of rendering it. */
export async function opAsPlanEdit(api: VibeApi, op: PlanOp, a: Record<string, unknown>): Promise<unknown> {
  const edit = { ...opEdit(op, a), createdBy: "agent" };
  const res = await api.request<Record<string, unknown>>("POST", planPath(a.projectId, "/edits"), { timeBase: "output", edits: [edit] });
  return { ...res, next: "Added to the edit plan as a proposed edit; nothing rendered yet. Review it with vibe_edit_review and render with vibe_render_plan." };
}
