import type { Hono } from "hono";
import { z } from "zod";
import { runEngine } from "./engine.js";
import type { RouteDeps } from "./extensions.js";
import { engineLogger, ensureDiskSpace, exportPath, mustGet, stamp, targetVideoPath } from "./workflows.js";

/**
 * Even levels: ride each spoken phrase toward one reference level, like a fader move per
 * phrase, so quiet asides and loud bursts sit together before the master.
 */

const evenBody = z.object({
  versionId: z.string().optional(),
  maxBoostDb: z.number().min(0).max(12).optional(),
  maxCutDb: z.number().min(0).max(12).optional(),
  strength: z.number().min(0.1).max(1).optional(),
});
const measureBody = z.object({ versionId: z.string().optional() });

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
      await ensureDiskSpace(wf.store.dir(id));
      const out = await exportPath(wf, id, `${p.id}-even-levels-${stamp()}.mp4`);
      const args = ["even", targetVideoPath(p, opts.versionId), "--out", out];
      if (opts.maxBoostDb !== undefined) args.push("--max-boost", String(opts.maxBoostDb));
      if (opts.maxCutDb !== undefined) args.push("--max-cut", String(opts.maxCutDb));
      if (opts.strength !== undefined) args.push("--strength", String(opts.strength));
      const res = await runEngine<{ outputPath: string }>(wf.paths, "levels", args, engineLogger(j, 0, 98), {}, j.signal);
      j.job.result = res;
      j.log(`OUTPUT ${res.outputPath}`);
      j.progress(100, "Levels evened");
    });
    return c.json({ job }, 202);
  });
}
