import { promises as fs } from "node:fs";
import path from "node:path";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { RouteModule } from "./extensions.js";
import { serveFile } from "./media.js";
import { projectConfigPatch, requestObject } from "./schemas.js";
import * as SW from "./wf-sources.js";
import { baselineFolder, scanNow, watchServiceFor } from "./watch-sources.js";

const assetKind = z.enum(["video", "audio", "image", "lut", "font", "doc"]);
const httpUrl = z.string().trim().min(8).max(4000).refine((u) => /^https?:\/\//i.test(u), "Use an http or https link");

export const sourcesSchemas = {
  assetAdd: requestObject({
    path: z.string().min(1),
    mode: z.enum(["copy", "reference"]).default("copy"),
    name: z.string().max(160).optional(),
    kind: assetKind.optional(),
    license: z.string().max(200).optional(),
    attribution: z.string().max(1000).optional(),
    sourceUrl: z.string().max(4000).optional(),
    note: z.string().max(1000).optional(),
  }),
  importUrl: requestObject({
    url: httpUrl,
    name: z.string().max(160).optional(),
    maxMb: z.number().positive().max(512 * 1024).optional(),
  }),
  importUrlProject: requestObject({
    url: httpUrl,
    name: z.string().max(160).optional(),
    maxMb: z.number().positive().max(512 * 1024).optional(),
    config: projectConfigPatch.optional(),
  }),
  watch: requestObject({
    action: z.enum(["set", "clear", "status", "scan"]).default("status"),
    path: z.string().min(1).optional(),
    mode: z.enum(["copy", "reference"]).default("copy"),
    importExisting: z.boolean().default(false),
  }),
  webCapture: requestObject({
    url: z.string().trim().min(5).max(4000).refine((u) => /^(https?|file):\/\//i.test(u), "Use an http, https or file link"),
    width: z.number().int().min(200).max(7680).default(1920),
    height: z.number().int().min(200).max(4320).default(1080),
    scale: z.number().min(0.5).max(8).default(1),
    fullPage: z.boolean().default(false),
    selector: z.string().max(500).optional(),
    waitMs: z.number().int().min(0).max(30000).default(500),
    name: z.string().max(160).optional(),
  }),
  findImages: requestObject({
    query: z.string().trim().min(1).max(300),
    limit: z.coerce.number().int().min(1).max(50).default(12),
    type: z.enum(["photo", "any"]).default("photo"),
  }),
  commons: requestObject({
    title: z.string().trim().min(3).max(1000),
    maxWidth: z.number().int().min(320).max(8192).default(3840),
  }),
  brandIcon: requestObject({
    name: z.string().trim().max(120).default(""),
    site: z.string().trim().min(3).max(2000).optional(),
    color: z.string().trim().regex(/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Use a hex colour such as ffffff").optional(),
  }).refine((b) => b.name || b.site, "Give the product name, its site, or both"),
  clip: requestObject({
    url: httpUrl,
    startSec: z.number().min(0),
    endSec: z.number().positive(),
    maxHeight: z.number().int().min(144).max(4320).default(1080),
    name: z.string().max(160).optional(),
  }).refine((b) => b.endSec > b.startSec, "endSec must be after startSec")
    .refine((b) => b.endSec - b.startSec <= 1800, "Clips are limited to 30 minutes"),
  narration: requestObject({
    text: z.string().min(1).max(60000).optional(),
    scriptPath: z.string().min(1).optional(),
    voice: z.string().max(200).optional(),
    rate: z.number().min(80).max(400).optional(),
    engine: z.enum(["auto", "say", "espeak", "piper", "sapi", "elevenlabs"]).default("auto"),
    name: z.string().max(120).optional(),
  }).refine((b) => !!b.text !== !!b.scriptPath, "Give text or scriptPath, not both"),
  captionsImport: requestObject({
    path: z.string().min(1),
    name: z.string().max(160).optional(),
    timebase: z.enum(["source", "output"]).default("source"),
    offsetSec: z.number().min(-36000).max(36000).optional(),
    language: z.string().max(20).optional(),
  }),
  captionsExport: requestObject({
    format: z.enum(["srt", "vtt"]).default("srt"),
    startSec: z.number().min(0).optional(),
    endSec: z.number().positive().optional(),
    trackId: z.string().optional(),
    rebase: z.boolean().default(true),
    /** "shorts": one line of 1 to 4 words. Defaults to shorts for a 9:16 project. */
    lineStyle: z.enum(["standard", "shorts"]).optional(),
  }).refine((b) => b.startSec === undefined || b.endSec === undefined || b.endSec > b.startSec, "endSec must be after startSec"),
  premiere: requestObject({ sequenceName: z.string().max(160).optional() }),
  chapters: requestObject({
    minSec: z.number().min(5).max(600).default(10),
    minCount: z.number().int().min(1).max(20).default(3),
    maxCount: z.number().int().min(1).max(50).optional(),
  }),
  estimate: requestObject({ versionId: z.string().optional(), sample: z.boolean().default(false) }),
  lut: requestObject({ path: z.string().min(1), name: z.string().max(160).optional() }),
};

const S = sourcesSchemas;

export const register: RouteModule = (app, { ctx, wf, project, body, startJob }) => {
  // ------------------------------------------------------------------ assets
  app.get("/api/projects/:id/assets", async (c) => {
    const p = await project(c.req.param("id"));
    const kind = c.req.query("kind");
    const assets = (p.assets ?? []).filter((a) => !kind || a.kind === kind);
    return c.json({ assets });
  });

  app.post("/api/projects/:id/assets", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.assetAdd.parse(await body(c));
    return c.json(await SW.addAsset(wf, id, { ...b, source: "local" }), 201);
  });

  app.delete("/api/projects/:id/assets/:assetId", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const del = /^(1|true|yes)$/i.test(c.req.query("deleteFile") ?? "");
    return c.json(await SW.removeAsset(wf, id, c.req.param("assetId"), del));
  });

  const ACTIVE_ASSET_EXTS = new Set([".html", ".htm", ".svg", ".xml", ".js", ".mjs"]);

  app.get("/api/projects/:id/assets/:assetId/file", async (c) => {
    const p = await project(c.req.param("id"));
    const asset = (p.assets ?? []).find((a) => a.id === c.req.param("assetId"));
    if (!asset) throw new HTTPException(404, { message: "asset not found" });
    const safeName = path.basename(asset.path).replace(/["\r\n]/g, "");
    const ext = path.extname(asset.path).toLowerCase();
    const disposition = ACTIVE_ASSET_EXTS.has(ext) ? "attachment" : "inline";
    return serveFile(asset.path, c.req.header("range"), {
      "Content-Disposition": `${disposition}; filename="${safeName}"`,
      "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    });
  });

  // ------------------------------------------------------------------ links and the web
  app.post("/api/projects/:id/assets/import-url", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.importUrl.parse(await body(c));
    return c.json({ job: startJob(id, "import_media", (j) => SW.importUrlToProject(wf, id, j, b)) }, 202);
  });

  app.post("/api/import-url", async (c) => {
    const b = S.importUrlProject.parse(await body(c));
    const job = startJob("", "import_media", (j) => SW.importUrlAsProject(wf, j, b));
    return c.json({ job, next: `GET /api/jobs/${job.id} until it succeeds; result.projectId is the new project.` }, 202);
  });

  app.post("/api/projects/:id/assets/web-capture", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.webCapture.parse(await body(c));
    return c.json({ job: startJob(id, "import_media", (j) => SW.webCapture(wf, id, j, b)) }, 202);
  });

  const findImages = async (input: unknown) => SW.findImages(ctx.paths, S.findImages.parse(input));
  app.get("/api/sources/commons/search", async (c) => c.json(await findImages({
    query: c.req.query("q") ?? c.req.query("query"), limit: c.req.query("limit"), type: c.req.query("type"),
  })));
  app.post("/api/sources/commons/search", async (c) => c.json(await findImages(await body(c))));

  app.post("/api/projects/:id/assets/commons", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.commons.parse(await body(c));
    return c.json(await SW.downloadCommonsImage(wf, id, b), 201);
  });

  app.post("/api/projects/:id/assets/brand-icon", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.brandIcon.parse(await body(c));
    return c.json(await SW.downloadBrandIcon(wf, id, b), 201);
  });

  app.post("/api/projects/:id/assets/clip", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.clip.parse(await body(c));
    return c.json({ job: startJob(id, "import_media", (j) => SW.fetchVideoClip(wf, id, j, b)), rightsReminder: SW.RIGHTS_REMINDER }, 202);
  });

  // ------------------------------------------------------------------ watch folder
  const watchReply = async (id: string) => {
    const svc = watchServiceFor(wf.store);
    if (svc) return svc.status(id);
    const p = await project(id);
    return {
      projectId: id, config: p.watchFolder ?? null, running: false,
      note: "Folders are watched while the Studio server runs (vibe-edit serve). Use action scan to import now.",
    };
  };

  app.get("/api/projects/:id/watch-folder", async (c) => c.json(await watchReply(c.req.param("id"))));

  app.post("/api/projects/:id/watch-folder", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.watch.parse(await body(c));
    const svc = watchServiceFor(wf.store);
    if (b.action === "set") {
      if (!b.path) throw new HTTPException(400, { message: "path is required to set a watch folder" });
      const folder = path.resolve(b.path);
      const st = await fs.stat(folder).catch(() => null);
      if (!st?.isDirectory()) throw new HTTPException(400, { message: `Folder not found: ${folder}` });
      const assetsDir = path.resolve(SW.assetsRoot(wf, id));
      if (folder === assetsDir || folder.startsWith(assetsDir + path.sep)) {
        throw new HTTPException(400, { message: "Watch a folder outside the project's own assets folder." });
      }
      svc?.stop(id);
      await wf.store.update(id, (p) => {
        p.watchFolder = { path: folder, mode: b.mode, importExisting: b.importExisting, setAt: new Date().toISOString() };
      });
      const skipped = b.importExisting ? 0 : await baselineFolder(wf, id, folder);
      await wf.store.logDecision(id, `Watch folder set to ${folder} (${b.mode}${b.importExisting ? ", importing existing files" : ""})`);
      svc?.start(id);
      return c.json({ ...(await watchReply(id)), existingSkipped: skipped });
    }
    if (b.action === "clear") {
      svc?.stop(id);
      await wf.store.update(id, (p) => {
        p.watchFolder = null;
      });
      await wf.store.logDecision(id, "Watch folder cleared");
      return c.json(await watchReply(id));
    }
    if (b.action === "scan") {
      const p = await project(id);
      if (!p.watchFolder?.path) throw new HTTPException(400, { message: "Set a watch folder first." });
      return c.json(await scanNow(wf, id));
    }
    return c.json(await watchReply(id));
  });

  // ------------------------------------------------------------------ narration
  app.get("/api/sources/narration/voices", async (c) => c.json(
    await SW.narrationVoices(ctx.paths, /^(1|true|yes)$/i.test(c.req.query("cloud") ?? "")),
  ));

  app.post("/api/projects/:id/narration", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.narration.parse(await body(c));
    return c.json({ job: startJob(id, "generate_media", (j) => SW.generateNarration(wf, id, j, b)) }, 202);
  });

  // ------------------------------------------------------------------ captions
  app.get("/api/projects/:id/captions", async (c) => {
    const p = await project(c.req.param("id"));
    return c.json({ tracks: (p.captionTracks ?? []).map(SW.trackSummary) });
  });

  app.post("/api/projects/:id/captions/import", async (c) => {
    const id = c.req.param("id");
    await project(id);
    return c.json(await SW.importCaptions(wf, id, S.captionsImport.parse(await body(c))), 201);
  });

  app.post("/api/projects/:id/captions/export", async (c) => {
    const id = c.req.param("id");
    await project(id);
    return c.json(await SW.exportCaptionsRange(wf, id, S.captionsExport.parse(await body(c))));
  });

  // ------------------------------------------------------------------ exports and LUTs
  app.post("/api/projects/:id/export/premiere-xml", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.premiere.parse(await body(c));
    return c.json({ job: startJob(id, "export_nle", async (j) => void (await SW.exportPremiereXml(wf, id, j, b))) }, 202);
  });

  app.post("/api/projects/:id/export/chapters", async (c) => {
    const id = c.req.param("id");
    await project(id);
    return c.json(await SW.exportChapters(wf, id, S.chapters.parse(await body(c))));
  });

  const estimate = async (id: string, input: unknown) => {
    await project(id);
    return SW.exportEstimate(wf, id, S.estimate.parse(input));
  };
  app.get("/api/projects/:id/export/estimate", async (c) => c.json(await estimate(c.req.param("id"), {
    versionId: c.req.query("versionId"), sample: /^(1|true|yes)$/i.test(c.req.query("sample") ?? ""),
  })));
  app.post("/api/projects/:id/export/estimate", async (c) => c.json(await estimate(c.req.param("id"), await body(c))));

  app.post("/api/projects/:id/luts/import", async (c) => {
    const id = c.req.param("id");
    await project(id);
    return c.json(await SW.importLut(wf, id, S.lut.parse(await body(c))), 201);
  });
};
