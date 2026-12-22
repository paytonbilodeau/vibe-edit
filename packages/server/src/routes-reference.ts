import { promises as fs } from "node:fs";
import path from "node:path";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { runEngine } from "./engine.js";
import type { RouteModule } from "./extensions.js";
import { assertReadable } from "./folder-access.js";
import { requestObject } from "./schemas.js";

const study = requestObject({
  referencePath: z.string().min(1).max(4096),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().positive().optional(),
  includeImage: z.boolean().optional(),
}).refine(b => b.endSec === undefined || b.endSec > (b.startSec ?? 0), "endSec must be after startSec");

function localVideo(file: string): boolean {
  // No URLs, UNC/device paths, alternate streams or traversal, including on Windows.
  const root = path.parse(file).root;
  return path.isAbsolute(file) && (process.platform !== "win32" || /^[a-z]:[\\/]$/i.test(root))
    && !/^[\\/]{2}|[\x00-\x1f]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)
    && !file.slice(root.length).includes(":") && /\.(mp4|m4v|mov|mkv|webm|avi|mxf|mts|m2ts|mpg|mpeg|ogv)$/i.test(file);
}

export const register: RouteModule = (app, { wf, body }) => {
  // A reference may arrive before any recording. No project, job, or library entry is created.
  let busy = false;
  app.post("/api/reference/study", bodyLimit({ maxSize: 32 * 1024 }), async c => {
    const { referencePath, startSec, endSec, includeImage } = study.parse(await body(c));
    if (!localVideo(referencePath)) throw new Error("Give the full path to one local video file.");
    if (busy) throw new HTTPException(429, { message: "A reference study is running. Wait for it to finish." });
    const timeout = AbortSignal.timeout(90_000);
    const signal = AbortSignal.any([c.req.raw.signal, timeout]);
    busy = true;
    try {
      signal.throwIfAborted();
      const stat = await fs.lstat(referencePath).catch(() => null);
      if (!stat?.isFile() || !stat.size) throw new Error("Choose a nonempty video file, not a folder or link.");
      const file = await fs.realpath(referencePath).catch(() => "");
      if (!localVideo(file)) throw new Error("Choose a local video file.");
      await assertReadable(file, { home: wf.paths.userHome }).catch(() => {
        throw new Error("Check read access to the reference video or choose a readable local copy.");
      });
      const args = [file];
      if (startSec !== undefined) args.push("--start", String(startSec));
      if (endSec !== undefined) args.push("--end", String(endSec));
      if (includeImage) args.push("--include-image");
      const report = await runEngine<Record<string, unknown>>(wf.paths, "reference_study", args, undefined, {}, signal);
      signal.throwIfAborted();
      return c.json(report);
    } catch (error) {
      if (timeout.aborted) throw new HTTPException(408, { message: "Reference study timed out. Try a shorter range." });
      if (signal.aborted) throw new Error("Reference study cancelled.");
      throw error;
    } finally {
      busy = false;
    }
  });
};
