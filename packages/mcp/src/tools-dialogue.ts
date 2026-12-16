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
    name: "vibe_cut_words",
    description:
      "Cut (or keep) exact words, even inside one kept range: give the phrase as spoken, or startWord and endWord numbers from vibe_get_transcript (scope all). The cut falls in the quiet between words, so nothing around it is clipped, and the rest of the range keeps its state. A phrase said more than once needs occurrence (1 = first) or nearSec (SOURCE seconds). Saved as a pending cut edit; render with vibe_apply_cut_feedback or undo with vibe_reset_cuts.",
    inputSchema: {
      projectId: id,
      phrase: z.string().min(1).max(400).optional().describe("The words to cut, as spoken"),
      occurrence: z.number().int().min(1).optional(),
      nearSec: z.number().min(0).optional(),
      startWord: z.number().int().min(0).optional().describe("First word number (source transcript)"),
      endWord: z.number().int().min(0).optional().describe("Last word number; defaults to startWord"),
      keep: z.boolean().optional().describe("true puts the words back instead of cutting them"),
    },
    annotations: write("Cut words"),
    handler: async (api, a) =>
      api.request("POST", post(a.projectId, "cuts/words"), compact({
        phrase: a.phrase, occurrence: a.occurrence, nearSec: a.nearSec, startWord: a.startWord, endWord: a.endWord, keep: a.keep,
      })),
  },
  {
    name: "vibe_cut_span",
    description:
      "Cut or keep any span of the SOURCE (srcStart to srcEnd seconds), even one inside a single range; ranges crossing its edges are split and the rest keeps its state. The same action as marking a span in the Studio. snap:\"words\" moves an edge that lands inside a word to the quiet beside it. Saved as a pending cut edit.",
    inputSchema: {
      projectId: id,
      srcStart: z.number().min(0),
      srcEnd: z.number().min(0),
      kept: z.boolean().describe("false cuts the span, true puts it back"),
      snap: z.enum(["none", "words"]).optional(),
    },
    annotations: write("Cut or keep a span"),
    handler: async (api, a) =>
      api.request("POST", post(a.projectId, "cuts/span"), compact({ srcStart: a.srcStart, srcEnd: a.srcEnd, kept: a.kept, snap: a.snap })),
  },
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
      "Tighten pauses here: cut every pause of 0.15 s or more inside kept speech between startSec and endSec (SOURCE seconds), leaving 10 ms after the last sound and 10 ms before the next (40 ms before a breathy onset). Pass maxPauseSec to shorten longer pauses to that length instead. Edges only move inward and word decays and onsets stay whole. Leaves the rest of the cut alone. Applies as pending cut edits (render or reset like hand edits); pass apply:false to preview only.",
    inputSchema: {
      projectId: id,
      startSec: z.number().min(0).optional().describe("Source start; default 0"),
      endSec: z.number().min(0).optional().describe("Source end; default end of file"),
      maxPauseSec: z.number().min(0.05).max(2).optional().describe("Shorten longer pauses to this many seconds; leave out to cut them to 10 ms margins"),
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
