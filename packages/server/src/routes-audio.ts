import { requestObject } from "./schemas.js";
import path from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import { runEngine } from "./engine.js";
import type { RouteDeps } from "./extensions.js";
import { chainVersion, engineLogger, ensureDiskSpace, exportPath, mustGet, stamp, targetVideoPath } from "./workflows.js";

/**
 * Even levels: ride each spoken phrase toward one reference level, like a fader move per
 * phrase, so quiet asides and loud bursts sit together before the master.
 */

const evenBody = requestObject({
  versionId: z.string().optional(),
  maxBoostDb: z.number().min(0).max(12).optional(),
  maxCutDb: z.number().min(0).max(12).optional(),
  strength: z.number().min(0.1).max(1).optional(),
});
const measureBody = requestObject({ versionId: z.string().optional() });

export function registerAudioRoutes(app: Hono, deps: RouteDeps): void {
  const { wf, body, startJob, project } = deps;

  app.post("/api/projects/:id/audio/levels", async (c) => {
    const id = c.req.param("id");
    const { versionId } = measureBody.parse(await body(c));
    const p = await mustGet(wf, id);
    return c.json(await runEngine(wf.paths, "levels", ["measure", targetVideoPath(p, versionId)]));
  });

  app.post("/api/projects/:id/audio/even-levels", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = evenBody.parse(await body(c));
    const job = startJob(id, "audio_op", async (j) => {
      const p = await mustGet(wf, id);
      if (p.cutsPending && (!opts.versionId || opts.versionId === p.activeVersionId)) {
        throw new Error("Render or reset the pending cut changes before evening levels.");
      }
      await ensureDiskSpace(wf.store.dir(id));
      const out = await exportPath(wf, id, `${p.id}-even-levels-${stamp()}.mp4`);
      const args = ["even", targetVideoPath(p, opts.versionId), "--out", out];
      if (opts.maxBoostDb !== undefined) args.push("--max-boost", String(opts.maxBoostDb));
      if (opts.maxCutDb !== undefined) args.push("--max-cut", String(opts.maxCutDb));
      if (opts.strength !== undefined) args.push("--strength", String(opts.strength));
      const res = await runEngine<{ outputPath: string; phrasesChanged: number }>(wf.paths, "levels", args, engineLogger(j, 0, 92), {}, j.signal);
      // The evened file becomes the next version, so the master and every later step use it.
      const base = p.versions.find((v) => v.id === (opts.versionId ?? p.activeVersionId));
      const prompt = `Even levels: ${res.phrasesChanged} phrase(s) moved`;
      let saved: Awaited<ReturnType<typeof chainVersion>> | { versionId: string } = { versionId: null };
      if (base && opts.versionId === undefined) {
        if (base.stage === "first_cut" || base.stage === "raw") {
          j.progress(95, "Saving version");
          const { version } = await wf.store.addVersion(id, {
            source: p, filePath: res.outputPath, stage: "first_cut", title: "Levels evened", prompt, cutMap: base.cutMap,
            cut: { words: p.words, cutRanges: p.cutRanges, takeGroups: p.takeGroups, joinMetrics: p.joinMetrics },
          });
          saved = { versionId: version.id };
        } else {
          saved = await chainVersion(wf, id, p, res.outputPath, "Levels evened", prompt, j);
        }
      }
      const { versionId } = saved;
      const message = versionId
        ? `Levels evened: saved as ${versionId}${base?.stage === "first_cut" ? "; Lock cut & master will use it" : ""}.`
        : `Levels evened: saved to exports as ${path.basename(res.outputPath)}.`;
      j.job.result = { ...res, ...saved, message };
      j.log(`OUTPUT ${res.outputPath}`);
      j.progress(100, message);
    });
    return c.json({ job }, 202);
  });
}
