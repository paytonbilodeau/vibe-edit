import { checkTimes } from "./time-input.js";
import { requestObject } from "./schemas.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { keptRangeForWord, type CutRange, type ProjectState } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import type { RouteDeps } from "./extensions.js";
import { checkRepeats, mustGet, workDir } from "./workflows.js";
import { applyJoinDismissals, updateDismissals, type ReviewItem } from "./review-dismiss.js";
import {
  applySpanWithBounds, cutChange, cutTimeOf, keptSeconds, rejectTakeInState, sameCut, spanEdgeWindow,
  wordEdgesMiss, wordEdgeWindows, wordSpanFor, type EdgeWindow,
} from "./cut-span.js";
import {
  changeReview, cutBounds, edgesAfterMerge, placeEdgesPastMiddles, placeQuietEdges, silentPiecesFor, cutSilentPieces, wordsLeftByCut,
} from "./cut-edges.js";

/**
 * Dialogue and story tools on the current cut: pre-export review, tighten pauses in a range,
 * fit to a target length, cold-open hook candidates and sponsor reads.
 */

const reviewBody = requestObject({});
const tightenBody = requestObject({
  startSec: z.number().min(0).optional(),
  endSec: z.number().min(0).optional(),
  maxPauseSec: z.number().min(0.05).max(2).optional(),
  apply: z.boolean().optional(),
});
const fitBody = requestObject({
  targetSec: z.number().positive(),
  keepFirst: z.number().int().min(0).max(20).optional(),
  keepLast: z.number().int().min(0).max(20).optional(),
  apply: z.boolean().optional(),
});
const hooksBody = requestObject({ count: z.number().int().min(1).max(20).optional() });
const dismissBody = requestObject({
  kind: z.enum(["join", "repeat"]),
  atSec: z.number().min(0),
  reason: z.string().max(300).optional(),
  undo: z.boolean().optional(),
});

async function rangesFile(deps: RouteDeps, p: ProjectState, label: string): Promise<string> {
  if (!p.cutRanges.length) throw new HTTPException(400, { message: "Run the first cut first." });
  const dir = await workDir(deps.wf, p.id, label);
  const file = path.join(dir, "ranges.json");
  await fs.writeFile(file, JSON.stringify({ cutRanges: p.cutRanges, words: p.words }));
  return file;
}

/** Save proposed ranges as pending cut edits, exactly like a batch of hand edits. */
async function savePending(deps: RouteDeps, id: string, ranges: CutRange[], note: string, expected?: ProjectState): Promise<ProjectState> {
  const { store, jobs } = deps.ctx;
  const updated = await store.update(id, async (proj) => {
    if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
      throw new HTTPException(409, { message: "Wait for the current job before editing cuts." });
    }
    if (expected && (expected.activeVersionId !== proj.activeVersionId || !isDeepStrictEqual(expected.cutRanges, proj.cutRanges)
        || !isDeepStrictEqual(expected.words, proj.words))) {
      throw new HTTPException(409, { message: "The cut or transcript changed. Preview the batch again." });
    }
    if (!ranges.some((r) => r.kept)) throw new HTTPException(400, { message: "Keep at least one range." });
    if (!proj.cutsPending) {
      await store.writeSide(id, "pending-base.json", { version: proj.activeVersionId, ranges: proj.cutRanges, locked: proj.cutLocked, joinMetrics: proj.joinMetrics });
    }
    proj.cutRanges = ranges;
    delete proj.joinMetrics;
    proj.cutsPending = true;
    proj.cutLocked = false;
  });
  await store.logDecision(id, note);
  return updated;
}

export function registerDialogueRoutes(app: Hono, deps: RouteDeps): void {
  const { ctx, body } = deps;

  app.post("/api/projects/:id/cuts/remove", async (c) => {
    const { cuts, dryRun } = removeBody.parse(await body(c));
    const p = await mustGet(deps.wf, c.req.param("id"));
    if (!p.cutRanges.length) throw new HTTPException(400, { message: "Run the first cut first." });
    const { ranges, results, passed, note } = await planRemovals(deps, p, cuts);
    const applied = !dryRun && passed > 0;
    if (applied) await savePending(deps, p.id, ranges, `Removed ${passed} spans in one batch`, p);
    return c.json({ dryRun, applied, passed, failed: cuts.length - passed, durationSec: keptSeconds(ranges), results, note });
  });

  app.post("/api/projects/:id/cuts/review", async (c) => {
    reviewBody.parse(await body(c));
    const p = await mustGet(deps.wf, c.req.param("id"));
    const rf = await rangesFile(deps, p, "review");
    const review = await runEngine<{ items?: ReviewItem[] }>(ctx.paths, "cut_engine", ["review", p.sourceVideoPath, "--ranges", rf]);
    // Joins a person checked by ear and dismissed are listed apart, with their reasons.
    return c.json(applyJoinDismissals(review, p, p.cutRanges));
  });

  app.post("/api/projects/:id/review/dismiss", async (c) => {
    const b = dismissBody.parse(await body(c));
    const id = c.req.param("id");
    const p = await mustGet(deps.wf, id);
    if (!p.cutRanges.length) throw new HTTPException(400, { message: "Run the first cut first." });
    const check = b.kind === "repeat" && !b.undo ? await checkRepeats(deps.wf, id) : null;
    const known = check ? [...check.repeats, ...check.dismissed] : [];
    let message = "";
    const project = await ctx.store.update(id, async (proj) => {
      // While edits are pending, a dismissal of a join in the rendered cut still applies to it.
      const base = proj.cutsPending ? (await ctx.store.readSide<{ ranges?: CutRange[] }>(id, "pending-base.json", {})).ranges : undefined;
      try {
        const next = updateDismissals(proj, b, new Date().toISOString(), known, base);
        proj.reviewDismissals = next.dismissals;
        message = next.message;
      } catch (e) {
        throw new HTTPException(400, { message: e instanceof Error ? e.message : String(e) });
      }
    });
    await ctx.store.logDecision(id, message);
    return c.json({ message, reviewDismissals: project.reviewDismissals ?? [] });
  });

  app.post("/api/projects/:id/cuts/tighten", async (c) => {
    const b = tightenBody.parse(await body(c));
    const id = c.req.param("id");
    const p = await mustGet(deps.wf, id);
    checkTimes(b, p.sourceDurationSec);
    const rf = await rangesFile(deps, p, "tighten");
    const args = ["tighten", p.sourceVideoPath, "--ranges", rf];
    if (b.startSec !== undefined) args.push("--start", String(b.startSec));
    args.push("--end", String(b.endSec ?? p.sourceDurationSec));
    if (b.maxPauseSec !== undefined) args.push("--max-pause", String(b.maxPauseSec));
    const res = await runEngine<{ cutRanges: CutRange[]; pausesShortened: number; removedSec: number; skippedTrims?: number; review?: unknown[] }>(
      ctx.paths, "cut_engine", args);
    const apply = b.apply ?? true;
    // The preview keeps the proposed ranges for the Studio and adds the same short diff an applied edit has.
    if (!apply || !res.pausesShortened) return c.json({ ...res, applied: false, ...cutChange(p.cutRanges, res.cutRanges, p.sourceFps) });
    const project = await savePending(deps, id, res.cutRanges,
      `Tightened ${res.pausesShortened} pause(s) between ${b.startSec ?? 0}s and ${b.endSec ?? "end"}s (-${res.removedSec}s)`);
    const change = cutChange(p.cutRanges, project.cutRanges, project.sourceFps);
    const reviewed = changeReview(project, change.changed);
    // Pauses left because a cut edge there would land in sound come first: a person should listen.
    return c.json({ pausesShortened: res.pausesShortened, removedSec: res.removedSec, skippedTrims: res.skippedTrims ?? 0, applied: true,
      ...change, ...reviewed, review: [...(res.review ?? []), ...reviewed.review], project });
  });

  app.post("/api/projects/:id/story/fit", async (c) => {
    const b = fitBody.parse(await body(c));
    const id = c.req.param("id");
    const p = await mustGet(deps.wf, id);
    const rf = await rangesFile(deps, p, "fit");
    const args = ["fit", "--ranges", rf, "--target", String(b.targetSec)];
    if (b.keepFirst !== undefined) args.push("--keep-first", String(b.keepFirst));
    if (b.keepLast !== undefined) args.push("--keep-last", String(b.keepLast));
    const res = await runEngine<{ cutRanges: CutRange[]; drops: unknown[]; predictedSec: number; currentSec: number }>(ctx.paths, "story", args);
    if (!b.apply || !res.drops.length) {
      const { cutRanges: _proposed, ...rest } = res;
      return c.json({ ...rest, applied: false });
    }
    const project = await savePending(deps, id, res.cutRanges,
      `Fit to ${b.targetSec}s: dropped ${res.drops.length} sentence(s), ${res.currentSec}s -> ${res.predictedSec}s`);
    const { cutRanges: _saved, ...rest } = res;
    const change = cutChange(p.cutRanges, project.cutRanges, project.sourceFps);
    return c.json({ ...rest, applied: true, ...change, ...changeReview(project, change.changed), project });
  });

  app.post("/api/projects/:id/story/hooks", async (c) => {
    const b = hooksBody.parse(await body(c));
    const p = await mustGet(deps.wf, c.req.param("id"));
    const rf = await rangesFile(deps, p, "hooks");
    return c.json(await runEngine(ctx.paths, "story", ["hooks", "--ranges", rf, "--count", String(b.count ?? 5)]));
  });

  // These are not takes of one line: every take stays in the cut and the group is not proposed again.
  app.post("/api/projects/:id/takes/:groupId/reject", async (c) => {
    requestObject({}).parse(await body(c));
    const id = c.req.param("id");
    const groupId = c.req.param("groupId");
    const { store, jobs } = ctx;
    const before = await mustGet(deps.wf, id);
    let restored = 0;
    let changed = false;
    const updated = await store.update(id, async (proj) => {
      if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
        throw new HTTPException(409, { message: "Wait for the current job before changing takes." });
      }
      const next = rejectTakeInState(proj, groupId);
      restored = next.restored;
      changed = !sameCut(next.cutRanges, proj.cutRanges);
      if (changed && !proj.cutsPending) {
        await store.writeSide(id, "pending-base.json", { version: proj.activeVersionId, ranges: proj.cutRanges, locked: proj.cutLocked, joinMetrics: proj.joinMetrics });
      }
      proj.cutRanges = next.cutRanges;
      proj.takeGroups = next.takeGroups;
      if (changed) {
        delete proj.joinMetrics;
        proj.cutsPending = true;
        proj.cutLocked = false;
      }
    });
    await store.logDecision(id, `Take group ${groupId}: not takes of one line, every take kept`);
    return c.json({
      groupId,
      rejected: true,
      restored,
      message: restored
        ? `Put ${restored} removed take(s) back: every take in ${groupId} is in the cut now.`
        : `Every take in ${groupId} stays in the cut and the group is no longer proposed.`,
      ...cutChange(before.cutRanges, updated.cutRanges, updated.sourceFps),
      nextStep: changed ? "Render with vibe_apply_cut_feedback when the edits are done." : "Nothing to render: the cut is the same.",
    });
  });

  app.post("/api/projects/:id/story/sponsor", async (c) => {
    const p = await mustGet(deps.wf, c.req.param("id"));
    requestObject({}).parse(await body(c));
    const rf = await rangesFile(deps, p, "sponsor");
    return c.json(await runEngine(ctx.paths, "story", ["sponsor", "--ranges", rf]));
  });
}

const removeBody = requestObject({ cuts: z.array(z.unknown()).min(1).max(100), dryRun: z.boolean().default(true) });
const index = z.number().int().nonnegative();
const seconds = z.number().nonnegative();
const span = z.strictObject({ srcStart: seconds, srcEnd: seconds, snap: z.enum(["none", "words"]).optional() });
const phrase = z.strictObject({
  phrase: z.string().min(1).max(400), occurrence: index.min(1).optional(), nearSec: seconds.optional(),
  occurrenceIn: z.enum(["recording", "kept"]).optional(),
});
const indices = z.strictObject({ startWord: index, endWord: index.optional() });

/** Measure requested edges in one pass. Simulate each edit on the preceding successes before saving once. */
async function planRemovals(deps: RouteDeps, p: ProjectState, cuts: unknown[]) {
  const bounds = cutBounds(p.cutRanges);
  const words = p.words ?? [];
  const reversed = [...words].reverse();
  const windows: EdgeWindow[] = [];
  const results: unknown[] = [];
  // Suggestions are transcript gaps, not a promise that an unmeasured frame is silent.
  const gaps = [bounds.lo, bounds.hi];
  for (let k = 1; k < words.length; k++) {
    const left = words[k - 1].end, right = words[k].start;
    if (left <= right && left >= bounds.lo && right <= bounds.hi) gaps.push((left + right) / 2);
  }
  /** What a result says about the copy it looked at, on the source clock and on the cut the caller read. */
  const where = (q: { startWord?: number; endWord?: number; srcStart: number; srcEnd: number }) => ({
    ...(q.startWord === undefined ? {} : { startWord: q.startWord, endWord: q.endWord }),
    srcStart: Number(q.srcStart.toFixed(6)), srcEnd: Number(q.srcEnd.toFixed(6)),
    cutSec: cutTimeOf(p.cutRanges, q),
  });
  /** `near` is the source time the item named. A lookup that found nothing names no place, so it suggests no edge. */
  const fail = (i: number, error: unknown, near?: number, looked?: Parameters<typeof where>[0]) => {
    const reason = error instanceof Error ? error.message : String(error);
    if (near === undefined) {
      results[i] = { index: i, ok: false, reason, advice: "Check the words and their numbers with vibe_get_transcript before retrying." };
      return;
    }
    const edge = gaps.reduce((best, t) => Math.abs(t - near) < Math.abs(best - near) ? t : best);
    results[i] = { index: i, ok: false, reason, ...(looked ? where(looked) : {}),
      suggestedEdgeSec: Number(edge.toFixed(6)), advice: "Check this source boundary by ear before retrying." };
  };
  const planned = cuts.map((raw, i) => {
    const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    // Only a span names a place before the lookup: its own times.
    let hint = item.srcStart;
    if (typeof item.srcEnd === "number" && item.srcEnd > bounds.hi) hint = bounds.hi;
    try {
      const schema = "srcStart" in item || "srcEnd" in item ? span : "phrase" in item ? phrase : indices;
      const parsed = schema.safeParse(item);
      if (!parsed.success) throw new Error(parsed.error.issues.map(e => [...e.path, e.message].join(" ")).join(". "));
      const q = parsed.data;
      const offset = windows.length;
      if ("srcStart" in q) {
        if (q.srcStart >= q.srcEnd || q.srcStart < bounds.lo || q.srcEnd > bounds.hi + 0.000001) {
          throw new Error(`Give increasing source times between ${bounds.lo} and ${bounds.hi} seconds.`);
        }
        const snap = q.snap === "words" && words.length > 0;
        if (snap) windows.push(spanEdgeWindow(words, q.srcStart, "start", false, bounds), spanEdgeWindow(words, q.srcEnd, "end", false, bounds));
        return { ...q, offset: snap ? offset : undefined };
      }
      if ("occurrence" in q && q.nearSec !== undefined) throw new Error("Use occurrence or nearSec, not both.");
      // Copies are counted in the cut as it was before this call, the one the caller read.
      const picked = wordSpanFor(words, q, p.cutRanges);
      windows.push(...wordEdgeWindows(words, picked.startWord, picked.endWord, false, bounds));
      return { ...picked, offset };
    } catch (error) {
      fail(i, error, typeof hint === "number" ? hint : undefined);
    }
  });
  const first = await placeQuietEdges(deps.wf, p, windows);
  const edges = first.edges;
  // The second measurement a single word cut gets, shared by every word item in one pass.
  const wordCuts = planned.flatMap((q) => q && "startWord" in q
    ? [{ startWord: q.startWord, endWord: q.endWord, offset: q.offset, edges: [edges[q.offset], edges[q.offset + 1]] as [typeof edges[number], typeof edges[number]] }] : []);
  const again = await placeEdgesPastMiddles(deps.wf, p, bounds, wordCuts);
  wordCuts.forEach((w, k) => { [edges[w.offset], edges[w.offset + 1]] = again.edges[k]; });
  const note = first.note ?? again.note;
  let ranges = p.cutRanges;
  let passed = 0;
  for (const [i, q] of planned.entries()) {
    if (!q) continue;
    try {
      let { srcStart, srcEnd } = q;
      if (q.offset !== undefined) {
        const a = edges[q.offset].t, b = edges[q.offset + 1].t;
        if ("startWord" in q || b - a >= 1 / (p.sourceFps || 1000) - 1e-6) [srcStart, srcEnd] = [a, b];
      }
      if ("startWord" in q) {
        const miss = wordEdgesMiss(words, q.startWord, q.endWord, [srcStart, srcEnd], p.sourceFps);
        if (miss) throw new Error(`Edges miss requested words (${miss}). Try a source span.`);
      }
      const remove = { srcStart, srcEnd, kept: false };
      const edit = applySpanWithBounds(ranges, remove, words, { fps: p.sourceFps });
      if (sameCut(edit.ranges, ranges)) throw new Error("Already cut. Check the previous edits.");
      const silent = await silentPiecesFor(deps.wf, { ...p, cutRanges: ranges }, remove);
      const next = cutSilentPieces(edit.ranges, silent, words, p.sourceFps).ranges;
      if (!next.some(r => r.kept)) throw new Error("Keep at least one range.");
      if ("startWord" in q && wordsLeftByCut(next, words, q.startWord, q.endWord, "heard").length) {
        throw new Error("Some requested words would still play. Check the source times.");
      }
      const [left, right] = edgesAfterMerge(next, { srcStart: edit.srcStart, srcEnd: edit.srcEnd, kept: false });
      const before = ranges.filter(r => r.kept), after = next.filter(r => r.kept);
      const removed = words.filter(w => w.end >= left && w.start <= right && keptRangeForWord(before, w) && !keptRangeForWord(after, w));
      const join = {
        leftSrcEnd: left, rightSrcStart: right,
        atSec: keptSeconds(after.filter(r => r.srcEnd <= left + 1e-6)),
        lastWord: reversed.find(w => w.start < left && keptRangeForWord(after, w))?.word ?? null,
        nextWord: words.find(w => w.end > right && keptRangeForWord(after, w))?.word ?? null,
      };
      // A span names the words it takes; a word cut names the words it was asked for.
      const taken = "startWord" in q ? q : removed.length
        ? { startWord: words.indexOf(removed[0]), endWord: words.indexOf(removed[removed.length - 1]) } : {};
      results[i] = { index: i, ok: true, ...where({ ...taken, srcStart: edit.srcStart, srcEnd: edit.srcEnd }), words: removed.map(w => w.word).join(" "),
        removedSec: Number((keptSeconds(before) - keptSeconds(after)).toFixed(3)), join, review: silent.review };
      ranges = next;
      passed++;
    } catch (error) {
      fail(i, error, q.srcStart, q);
    }
  }
  return { ranges, results, passed, note };
}
