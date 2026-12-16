import { z } from "zod";
import type { ToolDef } from "./tools.js";

const id = z.string().min(1).describe("Project id from vibe_list_projects");
const enc = encodeURIComponent;
const read = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const write = (title: string) => ({ title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
const post = (projectId: unknown, route: string) => `/api/projects/${enc(String(projectId))}/${route}`;
const compact = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export const DIALOGUE_TOOLS: ToolDef[] = [
  {
    name: "vibe_review_cut",
    description:
      "Final review of the current cut (hand edits included) before export: joins that fall inside running speech, the same word on both sides of a join, a dropped final line, a mid-sentence ending, long kept pauses and tiny kept pieces. Each item has a source time, kind, severity (fix, check, info) and a plain message. Run it before vibe_lock_cut_and_master.",
    inputSchema: { projectId: id },
    annotations: read("Review cut before export"),
    handler: async (api, a) => api.request("POST", post(a.projectId, "cuts/review"), {}),
  },
  {
    name: "vibe_tighten_range",
    description:
      "Tighten pauses here: shorten every pause inside kept speech between startSec and endSec (SOURCE seconds) down to maxPauseSec (default 0.15), keeping word decays and onsets intact. Leaves the rest of the cut alone. Applies as pending cut edits (render or reset like hand edits); pass apply:false to preview only.",
    inputSchema: {
      projectId: id,
      startSec: z.number().min(0).optional().describe("Source start; default 0"),
      endSec: z.number().min(0).optional().describe("Source end; default end of file"),
      maxPauseSec: z.number().min(0.05).max(2).optional(),
      apply: z.boolean().optional(),
    },
    annotations: write("Tighten pauses in a range"),
    handler: async (api, a) =>
      api.request("POST", post(a.projectId, "cuts/tighten"), compact({ startSec: a.startSec, endSec: a.endSec, maxPauseSec: a.maxPauseSec, apply: a.apply })),
  },
  {
    name: "vibe_fit_length",
    description:
      "Fit the cut to a target length by dropping whole low-value sentences (hedges, restatements, short connectives, long low-density lines) while protecting the opening and closing lines. Returns each proposed drop with its text, value score, seconds saved and reasons. Preview by default; pass apply:true to save the drops as pending cut edits.",
    inputSchema: {
      projectId: id,
      targetSec: z.number().positive().describe("Target output length in seconds"),
      keepFirst: z.number().int().min(0).max(20).optional().describe("Opening sentences to protect (default 2)"),
      keepLast: z.number().int().min(0).max(20).optional().describe("Closing sentences to protect (default 1)"),
      apply: z.boolean().optional(),
    },
    annotations: write("Fit cut to length"),
    handler: async (api, a) =>
      api.request("POST", post(a.projectId, "story/fit"), compact({ targetSec: a.targetSec, keepFirst: a.keepFirst, keepLast: a.keepLast, apply: a.apply })),
  },
  {
    name: "vibe_find_hooks",
    description:
      "Find cold-open hook candidates in the kept dialogue: short, standalone, specific lines from later in the video (numbers, strong words, direct address), scored with reasons and source spans ready to place at the start.",
    inputSchema: { projectId: id, count: z.number().int().min(1).max(20).optional() },
    annotations: read("Find hook lines"),
    handler: async (api, a) => api.request("POST", post(a.projectId, "story/hooks"), compact({ count: a.count })),
  },
  {
    name: "vibe_find_sponsor_segments",
    description:
      "Find sponsor reads in the kept dialogue (brought to you by, promo codes, discounts, links in the description) with the brand when named, where to segue in, where to return, and the lines on either side.",
    inputSchema: { projectId: id },
    annotations: read("Find sponsor reads"),
    handler: async (api, a) => api.request("POST", post(a.projectId, "story/sponsor"), {}),
  },
];
