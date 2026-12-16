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
import { mustGet, workDir } from "./workflows.js";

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
      await store.writeSide(id, "pending-base.json", { version: proj.activeVersionId, ranges: proj.cutRanges, locked: proj.cutLocked });
    }
    proj.cutRanges = ranges;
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
    return c.json(await runEngine(ctx.paths, "cut_engine", ["review", p.sourceVideoPath, "--ranges", rf]));
  });

  app.post("/api/projects/:id/cuts/tighten", async (c) => {
    const b = tightenBody.parse(await body(c));
    const id = c.req.param("id");
    const p = await mustGet(deps.wf, id);
    checkTimes(b, p.sourceDurationSec);
    const rf = await rangesFile(deps, p, "tighten");
    const args = ["tighten", p.sourceVideoPath, "--ranges", rf];
    if (b.startSec !== undefined) args.push("--start", String(b.startSec));
    if (b.endSec !== undefined) args.push("--end", String(b.endSec));
    if (b.maxPauseSec !== undefined) args.push("--max-pause", String(b.maxPauseSec));
    const res = await runEngine<{ cutRanges: CutRange[]; pausesShortened: number; removedSec: number }>(ctx.paths, "cut_engine", args);
    const apply = b.apply ?? true;
    if (!apply || !res.pausesShortened) return c.json({ ...res, applied: false });
    const project = await savePending(deps, id, res.cutRanges,
      `Tightened ${res.pausesShortened} pause(s) between ${b.startSec ?? 0}s and ${b.endSec ?? "end"}s (-${res.removedSec}s)`);
    return c.json({ pausesShortened: res.pausesShortened, removedSec: res.removedSec, applied: true, project });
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
    return c.json({ ...rest, applied: true, project });
  });

  app.post("/api/projects/:id/story/hooks", async (c) => {
    const b = hooksBody.parse(await body(c));
    const p = await mustGet(deps.wf, c.req.param("id"));
    const rf = await rangesFile(deps, p, "hooks");
    return c.json(await runEngine(ctx.paths, "story", ["hooks", "--ranges", rf, "--count", String(b.count ?? 5)]));
  });

  app.post("/api/projects/:id/story/sponsor", async (c) => {
    const p = await mustGet(deps.wf, c.req.param("id"));
    requestObject({}).parse(await body(c));
    const rf = await rangesFile(deps, p, "sponsor");
    return c.json(await runEngine(ctx.paths, "story", ["sponsor", "--ranges", rf]));
  });
}
