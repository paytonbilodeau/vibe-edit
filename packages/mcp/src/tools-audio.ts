import { JOB_HINT } from "./tools-job.js";
import type { ProjectState } from "@vibe-edit/shared";
import { z } from "zod";
import type { ToolDef } from "./tools.js";

const id = z.string().min(1).describe("Project id from vibe_list_projects");
const enc = encodeURIComponent;
const post = (projectId: unknown, route: string) => `/api/projects/${enc(String(projectId))}/${route}`;
const compact = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
/** Length of the cut as its ranges stand now: the cut clock of vibe_map_time. */
const keptSeconds = (p: ProjectState) => Number(p.cutRanges.reduce((s, r) => s + (r.kept ? r.duration : 0), 0).toFixed(3));

export const AUDIO_TOOLS: ToolDef[] = [
  {
    name: "vibe_hear",
    description: "Save up to 10 seconds of mono WAV around a join or span. Times are of the rendered version, or of the unrendered cut with source \"pending\".",
    inputSchema: {
      projectId: id,
      versionId: z.string().optional().describe("Defaults to the active version. Use source for the original."),
      atSec: z.number().nonnegative().optional().describe("Center of a join instead of startSec and endSec"),
      windowSec: z.number().min(0.1).max(10).optional().describe("Total seconds around atSec, default 2"),
      startSec: z.number().nonnegative().optional(),
      endSec: z.number().positive().optional(),
      includeAudio: z.boolean().default(false).describe("Attach WAV audio only for clients that support MCP audio."),
      source: z.enum(["rendered", "pending"]).optional().describe("rendered (default): the saved version. pending: the cut with its unrendered edits, read from the recording; times are cut seconds as in vibe_map_time."),
    },
    annotations: { title: "Hear a join or span", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (api, a) => {
      let startSec = a.startSec, endSec = a.endSec;
      const { project } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${enc(String(a.projectId))}`);
      if (a.source === "pending" && a.versionId !== undefined) throw new Error('Leave out versionId with source "pending": it plays the current cut.');
      // With nothing pending the rendered version is the current cut, so that is what plays.
      const unrendered = a.source === "pending" && Boolean(project.cutsPending);
      if (typeof a.atSec === "number") {
        if (startSec !== undefined || endSec !== undefined) throw new Error("Choose atSec or startSec and endSec.");
        const version = project.versions.find(v => v.id === (a.versionId ?? project.activeVersionId));
        const duration = unrendered ? keptSeconds(project) : version?.durationSec ?? project.sourceDurationSec;
        if (a.atSec > duration) throw new Error(`Join is past the end. Choose at most ${duration} seconds.`);
        const half = Number(a.windowSec ?? 2) / 2;
        startSec = Math.max(0, a.atSec - half);
        endSec = Math.min(duration, a.atSec + half);
      } else if (a.windowSec !== undefined) throw new Error("Use windowSec only with atSec.");
      if (typeof startSec !== "number" || typeof endSec !== "number" || endSec <= startSec || endSec - startSec > 10) {
        throw new Error("Choose a join with atSec or a span up to 10 seconds long with startSec and endSec.");
      }
      // Built from the recording through the cut ranges: the same clock as vibe_map_time, with no render.
      if (unrendered) return api.request("POST", post(a.projectId, "cuts/hear"), { startSec, endSec });
      const clip = await api.request<Record<string, unknown>>("POST", post(a.projectId, "audio/clip"), compact({ startSec, endSec, versionId: a.versionId }));
      if (a.source === "pending") {
        return { ...clip, clock: "rendered", warning: `No pending edits, so this plays the rendered version ${project.activeVersionId ?? "source"}.` };
      }
      // The clip is cut from a rendered file. While cuts are pending, vibe_map_time counts on another clock.
      if (!project.cutsPending || a.versionId === "source") return clip;
      return { ...clip, cutsPending: true,
        note: `Cuts are pending. This clip plays the rendered version ${a.versionId ?? project.activeVersionId ?? "source"}, from before those cuts, so a cutSec from vibe_map_time is a different moment here. Render with vibe_apply_cut_feedback, then listen again, or pass source "pending" to hear the cut before it is rendered.` };
    },
  },
  {
    name: "vibe_measure_levels",
    description:
      "Measure how even the spoken level is across the cut: phrase count, the spread between quiet and loud phrases (P10 to P90 dB and standard deviation) and the loudest and quietest phrases. Under about 2 dB sounds even; over 4 dB means asides drop out or bursts jump. Run before and after vibe_even_levels.",
    inputSchema: { projectId: id, versionId: z.string().optional() },
    annotations: { title: "Measure phrase levels", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (api, a) => api.request("POST", post(a.projectId, "audio/levels"), compact({ versionId: a.versionId })),
  },
  {
    name: "vibe_even_levels",
    description:
      "Even out the spoken level phrase by phrase, like riding a fader: quiet asides come up and loud bursts come down toward one reference, with each gain change placed in the pause between phrases so nothing pumps. Writes a new file to exports (video stream copied) and reports the spread before and after. Run it on the locked cut before mastering loudness. Wait with vibe_job.",
    inputSchema: {
      projectId: id,
      versionId: z.string().optional(),
      maxBoostDb: z.number().min(0).max(12).optional().describe("Largest lift for a quiet phrase, default 6"),
      maxCutDb: z.number().min(0).max(12).optional().describe("Largest cut for a loud phrase, default 6"),
      strength: z.number().min(0.1).max(1).optional().describe("How far each phrase moves toward the reference, default 0.8"),
    },
    annotations: { title: "Even phrase levels", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (api, a) => {
      const res = (await api.request("POST", post(a.projectId, "audio/even-levels"), compact({
        versionId: a.versionId, maxBoostDb: a.maxBoostDb, maxCutDb: a.maxCutDb, strength: a.strength,
      }))) as { job?: { id?: string } };
      return { ...res, next: JOB_HINT };
    },
  },
];
