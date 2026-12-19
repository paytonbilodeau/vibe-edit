import { checkTimes } from "./time-input.js";
import { requestObject } from "./schemas.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { CutRange, ProjectState } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import type { RouteDeps } from "./extensions.js";
import { checkRepeats, mustGet, workDir } from "./workflows.js";
import { applyJoinDismissals, updateDismissals, type ReviewItem } from "./review-dismiss.js";
import { cutChange, rejectTakeInState, sameCut } from "./cut-span.js";
import { changeReview } from "./cut-edges.js";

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
async function savePending(deps: RouteDeps, id: string, ranges: CutRange[], note: string): Promise<ProjectState> {
  const { store, jobs } = deps.ctx;
  const updated = await store.update(id, async (proj) => {
    if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
      throw new HTTPException(409, { message: "Wait for the current job before editing cuts." });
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
      let next;
      try {
        next = rejectTakeInState(proj, groupId);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        throw new HTTPException(/not found/.test(message) ? 404 : 400, { message });
      }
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
