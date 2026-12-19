import { z } from "zod";
import type { ToolDef } from "./tools.js";

const id = z.string().min(1).describe("Project id from vibe_list_projects");
const enc = encodeURIComponent;
const read = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const write = (title: string) => ({ title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
const post = (projectId: unknown, route: string) => `/api/projects/${enc(String(projectId))}/${route}`;
const compact = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
/** Cut edits reply with what changed; the whole project and every range stay one call away in vibe_get_project. */
const short = (res: unknown) => {
  if (!res || typeof res !== "object" || Array.isArray(res)) return res;
  const { project: _project, cutRanges: _ranges, ...rest } = res as Record<string, unknown>;
  return rest;
};

function applySummary(save: boolean, res: { applied: boolean }) {
  return { ...short(res) as Record<string, unknown>, outcome: res.applied ? "pending" : save ? "unchanged" : "preview" };
}

export const DIALOGUE_TOOLS: ToolDef[] = [
  {
    name: "vibe_cut_batch",
    description: "Preview up to 100 removals in order. Each cut takes {phrase, occurrence? or nearSec?}, {startWord, endWord?} or {srcStart, srcEnd, snap?}. Times are source seconds. Set dryRun false to save valid cuts together. Check failed indices before rendering.",
    inputSchema: {
      projectId: id,
      cuts: z.array(z.record(z.string(), z.unknown())).min(1).max(100)
        .describe("Zero-based word indices, one-based occurrence. Span snap is none (default) or words."),
      dryRun: z.boolean().default(true).describe("Preview only. False saves successful cuts as pending edits."),
    },
    annotations: write("Preview or save multiple cuts"),
    handler: (api, a) => api.request("POST", post(a.projectId, "cuts/remove"), { cuts: a.cuts, dryRun: a.dryRun }),
  },
  {
    name: "vibe_cut_words",
    description:
      "Cut (or keep) exact words, even inside one kept range: give the phrase as spoken, or startWord and endWord numbers from vibe_get_transcript (scope all). Each edge goes on the quietest frame between the words, measured in the sound, and the rest of the range keeps its state. When the labels are off and no frame between them is quiet, an edge may move up to 0.15 s outside to the quiet the sound shows (past no more than 0.1 s of sound), never past the middle of a word it must cover; when no quiet is found the edge stays between the labels and is listed as edge_in_sound. The cut always takes the middle of every word it names; a word that would still count as kept is listed as a word_still_kept fix item to play. A kept piece of 1 s or less that the cut leaves between two cuts with no voice in it is cut too when it holds no words, and listed as a silent_piece fix item when it does; longer pieces are not checked. A phrase said more than once needs occurrence (1 = first) or nearSec (SOURCE seconds). Replies with the frame-exact span, how quiet each edge is, the spans that changed, the new length, problems near the cut and the next step (vibe_get_project shows the whole project). Saved as a pending cut edit; render with vibe_apply_cut_feedback or undo with vibe_reset_cuts.",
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
      short(await api.request("POST", post(a.projectId, "cuts/words"), compact({
        phrase: a.phrase, occurrence: a.occurrence, nearSec: a.nearSec, startWord: a.startWord, endWord: a.endWord, keep: a.keep,
      }))),
  },
  {
    name: "vibe_cut_span",
    description:
      "Cut or keep any span of the SOURCE (srcStart to srcEnd seconds), even one inside a single range; ranges crossing its edges are split and the rest keeps its state. Edges land on whole frames; a span of one frame is fine, and times this tool reports can be passed back as they are. By default your times are kept (snap \"none\"), as in the Studio and CLI. snap:\"words\" puts each edge on the quietest frame between the words, measured in the sound: an edge inside a word moves to the gap beside it, an edge already in quiet stays, an edge never moves to a louder frame than your time, and a span that sits inside one gap keeps your times. Warnings are about the edges that exist after the cut joins any cut next to it and that have kept footage beside them. To cut whole words, vibe_cut_words is simpler. A kept piece of 1 s or less that a cut leaves between two cuts with no voice in it is cut too when it holds no words, and listed as a silent_piece fix item when it does; longer pieces are not checked. Replies with the spans that changed, the new length, problems near the cut and the next step. Saved as a pending cut edit.",
    inputSchema: {
      projectId: id,
      srcStart: z.number().min(0),
      srcEnd: z.number().min(0),
      kept: z.boolean().describe("false cuts the span, true puts it back"),
      snap: z.enum(["none", "words"]).optional().describe("none (default): your times, on whole frames. words: edges on the quietest frame between words"),
    },
    annotations: write("Cut or keep a span"),
    handler: async (api, a) =>
      short(await api.request("POST", post(a.projectId, "cuts/span"), compact({ srcStart: a.srcStart, srcEnd: a.srcEnd, kept: a.kept, snap: a.snap }))),
  },
  {
    name: "vibe_reject_take",
    description:
      "Say a take group is not takes of one line (for example a line said once plus a different line that sounds alike): every take stays in the cut, any take the first cut removed goes back, and the group is not proposed again. Use vibe_select_take instead to keep one take. Group ids are in vibe_get_project { include: [\"takeGroups\"] }.",
    inputSchema: { projectId: id, groupId: z.string().min(1).describe("Take group id, such as tg1") },
    annotations: write("Keep every take"),
    handler: async (api, a) => api.request("POST", post(a.projectId, `takes/${enc(String(a.groupId))}/reject`), {}),
  },
  {
    name: "vibe_review_cut",
    description:
      "Final review of the current cut (hand edits included) before export: joins that fall inside running speech, the same word on both sides of a join, a dropped final line, a mid-sentence ending, long kept pauses and tiny kept pieces. Each item has a source time (atSec), kind, severity (fix, check, info) and a plain message. Joins dismissed with vibe_dismiss_review_item are listed under dismissed with their reasons. Run it before vibe_lock_cut_and_master.",
    inputSchema: { projectId: id },
    annotations: read("Review cut before export"),
    handler: async (api, a) => api.request("POST", post(a.projectId, "cuts/review"), {}),
  },
  {
    name: "vibe_dismiss_review_item",
    description:
      "Dismiss a review item you checked by ear, with a reason. kind \"join\": a join item from vibe_review_cut (edge_in_sound, tail_contact, head_contact or connected_cut) where the source has no quiet frame to move the edge to and the join sounds right; pass the item's atSec. vibe_review_cut then lists it under dismissed, and QA and the lock no longer fail on it. A new cut at that join clears the dismissal. kind \"repeat\": a repeat from vibe_check_repeats that is meant to stay; pass its secondSrcStart as atSec. undo:true checks the item again.",
    inputSchema: {
      projectId: id,
      kind: z.enum(["join", "repeat"]),
      atSec: z.number().min(0).describe("SOURCE seconds: atSec of the join item, or secondSrcStart of the repeat"),
      reason: z.string().min(1).max(300).optional().describe("What you heard when you played it; required unless undo"),
      undo: z.boolean().optional().describe("true removes the dismissal"),
    },
    annotations: write("Dismiss a checked review item"),
    handler: async (api, a) =>
      api.request("POST", post(a.projectId, "review/dismiss"), compact({ kind: a.kind, atSec: a.atSec, reason: a.reason, undo: a.undo })),
  },
  {
    name: "vibe_tighten_range",
    description:
      "Tighten pauses here: cut every pause of 0.15 s or more inside kept speech between startSec and endSec (SOURCE seconds), leaving 10 ms after the last sound and 10 ms before the next (40 ms before a breathy onset). Pass maxPauseSec to shorten longer pauses to that length instead. Edges only move inward, sit on frame edges, and word decays and onsets stay whole: a pause whose cut edge would land in sound (the same quiet check the cut tools use) is left alone and listed in review as trim_skipped. Leaves the rest of the cut alone. Applies as pending cut edits (render or reset like hand edits); pass apply:false to preview only.",
    inputSchema: {
      projectId: id,
      startSec: z.number().min(0).optional().describe("Source start; default 0"),
      endSec: z.number().min(0).optional().describe("Source end; default end of file"),
      maxPauseSec: z.number().min(0.05).max(2).optional().describe("Shorten longer pauses to this many seconds; leave out to cut them to 10 ms margins"),
      apply: z.boolean().optional().describe("Default true saves pending trims. False previews. Check applied for actual changes."),
    },
    annotations: write("Tighten pauses in a range"),
    handler: async (api, a) =>
      applySummary(a.apply !== false, await api.request("POST", post(a.projectId, "cuts/tighten"), compact({ startSec: a.startSec, endSec: a.endSec, maxPauseSec: a.maxPauseSec, apply: a.apply }))),
  },
  {
    name: "vibe_fit_length",
    description:
      "Fit the cut to a target length by dropping whole low-value sentences (hedges, restatements, short connectives, long low-density lines) while protecting the opening lines, the closing lines and the closing call to action (every step of it, listed in protected). Returns each proposed drop with its text, value score, seconds saved and reasons. Preview by default; pass apply:true to save the drops as pending cut edits.",
    inputSchema: {
      projectId: id,
      targetSec: z.number().positive().describe("Target output length in seconds"),
      keepFirst: z.number().int().min(0).max(20).optional().describe("Opening sentences to protect (default 2)"),
      keepLast: z.number().int().min(0).max(20).optional().describe("Closing sentences to protect (default 1)"),
      apply: z.boolean().optional().describe("Default false previews drops. True saves pending edits. Check applied for actual changes."),
    },
    annotations: write("Fit cut to length"),
    handler: async (api, a) =>
      applySummary(a.apply === true, await api.request("POST", post(a.projectId, "story/fit"), compact({ targetSec: a.targetSec, keepFirst: a.keepFirst, keepLast: a.keepLast, apply: a.apply }))),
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
