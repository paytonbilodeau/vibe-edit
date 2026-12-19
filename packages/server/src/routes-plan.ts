import { promises as fs } from "node:fs";
import path from "node:path";
import { HTTPException } from "hono/http-exception";
import type { RouteModule } from "./extensions.js";
import { safeJoinReal, serveFile } from "./media.js";
import * as S from "./schemas-plan.js";
import * as P from "./wf-plan.js";
import { faceFramingWarning } from "./wf-setup.js";

/** Edit plan: one timeline of reviewable edits per mix, rendered in one pass. */
export const register: RouteModule = (app, { ctx, wf, project, body, startJob }) => {
  const base = "/api/projects/:id";

  app.get(`${base}/plan`, async (c) => {
    const p = await project(c.req.param("id"));
    const mixes = P.mixesOf(p);
    const mix = P.findMix(mixes, c.req.query("mixId"));
    const { doc } = P.planDoc(p, mix);
    return c.json({
      mixId: mix.id, mix, mixes: mixes.map(P.mixSummary), media: doc.media,
      history: await P.historyDepth(wf, p.id),
    });
  });

  app.get(`${base}/plan/edits`, async (c) => {
    const p = await project(c.req.param("id"));
    const mix = P.findMix(P.mixesOf(p), c.req.query("mixId"));
    const filter = S.editFilter.parse(c.req.query("filter") ?? "all");
    return c.json({ mixId: mix.id, filter, edits: P.filterEdits(mix.plan.edits, filter) });
  });

  app.post(`${base}/plan/edits`, async (c) => {
    const id = c.req.param("id");
    await project(id);
    const raw = (await body(c)) as Record<string, unknown>;
    // One edit may be sent on its own; several go in `edits`.
    const shaped = raw && typeof raw === "object" && !("edits" in raw) && "kind" in raw
      ? (({ mixId, timeBase, link, ...edit }) => ({ mixId, timeBase, link, edits: [edit] }))(raw)
      : raw;
    const b = S.addEditsBody.parse(shaped);
    const { result: added } = await P.mutatePlan(wf, id, (mixes, p) =>
      P.addEdits(p, P.findMix(mixes, b.mixId), b.edits, { timeBase: b.timeBase, link: b.link, createdBy: "user" }));
    return c.json({ mixId: b.mixId ?? P.MAIN_MIX_ID, added }, 201);
  });

  app.post(`${base}/plan/edits/review`, async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.reviewBody.parse(await body(c));
    const { result: changed } = await P.mutatePlan(wf, id, (mixes) => P.reviewEdits(P.findMix(mixes, b.mixId), b.editIds, b.decision, b.note));
    await ctx.store.logDecision(id, `Plan ${b.decision}: ${changed.map((e) => `${e.id} (${e.label})`).join(", ")}${b.note ? ` - ${b.note}` : ""}`);
    return c.json({ mixId: b.mixId ?? P.MAIN_MIX_ID, decision: b.decision, changed: changed.map((e) => e.id), edits: changed });
  });

  app.patch(`${base}/plan/edits/:editId`, async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.updateEditBody.parse(await body(c));
    const { mixId, ...patch } = b;
    const { result: edit } = await P.mutatePlan(wf, id, (mixes, p) => P.patchEdit(p, P.findMix(mixes, mixId), c.req.param("editId"), patch));
    return c.json({ mixId: mixId ?? P.MAIN_MIX_ID, edit });
  });

  app.post(`${base}/plan/edits/:editId/preview`, async (c) => {
    const id = c.req.param("id");
    const p = await project(id);
    const b = S.previewEditBody.parse(await body(c));
    P.findEdit(P.findMix(P.mixesOf(p), b.mixId), c.req.param("editId"));
    const editId = c.req.param("editId");
    return c.json({ job: startJob(id, "render_plan", (j) => P.previewEdit(wf, id, j, editId, b).then(() => undefined), b.mixId ?? P.MAIN_MIX_ID) }, 202);
  });

  app.post(`${base}/plan/render`, async (c) => {
    const id = c.req.param("id");
    const p = await project(id);
    const b = S.renderPlanBody.parse(await body(c));
    P.findMix(P.mixesOf(p), b.mixId);
    // A final after the cut changed since the lock would carry the unmastered sound: say so now.
    const gap = b.mode === "final" ? P.masterGap(p) : null;
    if (gap) return c.json(gap, 409);
    return c.json({ job: startJob(id, "render_plan", (j) => P.renderPlan(wf, id, j, b).then(() => undefined), b.mode === "preview" ? b.mixId ?? P.MAIN_MIX_ID : undefined) }, 202);
  });

  app.post(`${base}/plan/validate`, async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.mixIdBody.parse(await body(c));
    return c.json(await P.validatePlan(wf, id, b.mixId));
  });

  for (const direction of ["undo", "redo"] as const) {
    app.post(`${base}/plan/${direction}`, async (c) => {
      const id = c.req.param("id");
      await project(id);
      const { project: p, depth } = await P.stepHistory(wf, id, direction);
      return c.json({ mixes: P.mixesOf(p).map(P.mixSummary), history: depth });
    });
  }

  app.get(`${base}/mixes`, async (c) => {
    const p = await project(c.req.param("id"));
    return c.json({ mixes: P.mixesOf(p).map(P.mixSummary) });
  });

  app.post(`${base}/mixes`, async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.mixCreateBody.parse(await body(c));
    let crops = false;
    const { result: mix } = await P.mutatePlan(wf, id, (mixes, p) => {
      const from = P.findMix(mixes, b.fromMixId);
      const made = P.createMix(p, mixes, b);
      crops = made.reframe === "face" && P.aspectOf(made.width, made.height) !== P.aspectOf(from.width, from.height);
      return made;
    });
    await ctx.store.logDecision(id, `Mix ${mix.id} created (${mix.width}x${mix.height}, ${mix.plan.edits.length} edits)`);
    const warning = crops ? await faceFramingWarning(ctx.paths) : null;
    return c.json(warning ? { mix, warnings: [warning] } : { mix }, 201);
  });

  app.patch(`${base}/mixes/:mixId`, async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.mixUpdateBody.parse(await body(c));
    const { result: mix } = await P.mutatePlan(wf, id, (mixes, p) => {
      const m = P.findMix(mixes, c.req.param("mixId"));
      P.updateMix(p, m, b);
      return m;
    });
    return c.json({ mix: P.mixSummary(mix) });
  });

  app.delete(`${base}/mixes/:mixId`, async (c) => {
    const id = c.req.param("id");
    await project(id);
    const { result: mix } = await P.mutatePlan(wf, id, (mixes) => P.deleteMix(mixes, c.req.param("mixId")));
    await ctx.store.logDecision(id, `Mix ${mix.id} deleted`);
    return c.json({ deleted: mix.id });
  });

  // Plan renders and before/after clips. Only finished MP4 and WAV files are served.
  app.get(`${base}/renders/*`, async (c) => {
    const p = await project(c.req.param("id"));
    const prefix = `/api/projects/${p.id}/renders/`;
    const rest = c.req.path.slice(c.req.path.indexOf(prefix) + prefix.length);
    const root = P.rendersDir(wf, p.id);
    const file = await safeJoinReal(root, rest);
    const rel = file ? path.relative(await fs.realpath(root).catch(() => root), file) : "";
    if (!file || !/\.(mp4|wav)$/i.test(file) || rel.split(path.sep).some((part) => part.startsWith(".") || part === "cache")) {
      throw new HTTPException(403, { message: "Not a plan render" });
    }
    return serveFile(file, c.req.header("range"));
  });
};
