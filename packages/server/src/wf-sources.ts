import { NotFoundError } from "./errors.js";
import { randomUUID } from "node:crypto";
import { constants as FS, promises as fs } from "node:fs";
import path from "node:path";
import type { Asset, AssetKind, AssetSource, CaptionTrack, CutRange, ProjectState, WordTiming } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import type { JobContext } from "./jobs.js";
import type { Paths } from "./paths.js";
import { assertEditCurrent } from "./store.js";
import {
  engineLogger, ensureDiskSpace, exportPath, mustGet, outputWords, stamp, targetVideoPath, workDir, type Ctx,
} from "./workflows.js";

// ---------------------------------------------------------------------------- shared helpers

interface ProbeResult {
  path: string;
  name: string;
  bytes: number;
  kind: AssetKind;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  hasVideo?: boolean;
}

interface DownloadResult extends ProbeResult {
  sourceUrl: string;
  resolvedUrl?: string;
  via: "direct" | "drive" | "dropbox" | "page";
  title?: string | null;
  uploader?: string | null;
  license?: string | null;
  needsReview?: boolean;
  rightsNote?: string;
  warning?: string;
}

export const RIGHTS_REMINDER =
  "Check that you have the rights to use this media before you publish. Credit the source, and keep clips short when relying on fair use.";

const MB = 1024 * 1024;

export function safeFileName(name: string, fallback = "file"): string {
  let base = path.basename(name || "").replace(/[\x00-\x1f<>:"/\\|?*]+/g, "_").replace(/\s+/g, " ").trim();
  base = base.replace(/^\.+/, "");
  if (base.length > 120) {
    const ext = path.extname(base);
    base = base.slice(0, 120 - ext.length) + ext;
  }
  return base || fallback;
}

async function exists(p: string): Promise<boolean> {
  return fs.lstat(p).then(() => true, () => false);
}

export async function uniquePath(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let i = 2; await exists(candidate); i++) candidate = path.join(dir, `${stem} (${i})${ext}`);
  return candidate;
}

function isInside(root: string, file: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function assetsRoot(ctx: Ctx, id: string): string {
  return path.join(ctx.store.dir(id), "assets");
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await fs.copyFile(from, to);
    await fs.unlink(from);
  }
}

function slug(text: string, fallback = "asset"): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || fallback;
}

/** Ranges to export: the cut, or the whole source as one clip when there is no cut yet. */
export function exportRanges(p: ProjectState): CutRange[] {
  if (p.cutRanges.length) return p.cutRanges;
  const d = p.sourceDurationSec;
  return [{ id: "r0001", srcStart: 0, srcEnd: d, recStart: 0, duration: d, kept: true, reason: "speech" }];
}

// ---------------------------------------------------------------------------- assets

export interface AddAssetInput {
  path: string;
  /** copy (default) or reference for files the user owns; move is used for downloads made by Vibe Edit. */
  mode?: "copy" | "reference" | "move";
  name?: string;
  kind?: AssetKind;
  source?: AssetSource;
  license?: string | null;
  attribution?: string | null;
  sourceUrl?: string | null;
  needsReview?: boolean;
  note?: string;
  meta?: Record<string, unknown>;
  /** Sidecar files (attribution text, capture metadata) that travel with the asset. */
  sidecars?: Array<{ from: string; suffix: string }>;
}

export async function addAsset(ctx: Ctx, id: string, input: AddAssetInput): Promise<{ asset: Asset; duplicate: boolean }> {
  const p = await mustGet(ctx, id);
  const abs = path.resolve(input.path);
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat?.isFile()) throw new NotFoundError(`File not found: ${abs}`);
  const mode = input.mode ?? "copy";
  if (mode !== "move") {
    const dup = (p.assets ?? []).find((a) => a.originalPath === abs && a.bytes === stat.size && a.meta?.mtimeMs === stat.mtimeMs);
    if (dup) return { asset: dup, duplicate: true };
  }
  const info = await runEngine<ProbeResult>(ctx.paths, "sources", ["probe", abs, ...(input.kind ? ["--kind", input.kind] : [])]);
  const kind = info.kind;
  const dir = path.join(assetsRoot(ctx, id), kind);
  await fs.mkdir(dir, { recursive: true });
  const ext = path.extname(abs);
  let wanted = safeFileName(input.name ? (path.extname(input.name) ? input.name : input.name + ext) : path.basename(abs));
  let dest: string;
  let storage: Asset["storage"] = "copy";
  const meta: Record<string, unknown> = { ...(input.meta ?? {}), mtimeMs: stat.mtimeMs };
  if (kind === "lut" && ext.toLowerCase() === ".3dl") {
    wanted = wanted.replace(/\.3dl$/i, ".cube");
    dest = await uniquePath(dir, wanted);
    const conv = await runEngine<{ size: number; resampled: boolean }>(ctx.paths, "lut_io", ["convert", abs, "--out", dest, "--title", path.parse(abs).name]);
    meta.convertedFrom = abs;
    meta.lutSize = conv.size;
    if (mode === "move") await fs.rm(abs, { force: true });
  } else {
    if (kind === "lut") {
      const chk = await runEngine<{ size: number }>(ctx.paths, "lut_io", ["check", abs]);
      meta.lutSize = chk.size;
    }
    dest = await uniquePath(dir, wanted);
    if (mode === "move") {
      await moveFile(abs, dest);
    } else if (mode === "copy") {
      await ensureDiskSpace(dir, stat.size + 256 * MB);
      await fs.copyFile(abs, dest, FS.COPYFILE_FICLONE);
    } else {
      storage = "link";
      try {
        await fs.symlink(abs, dest);
      } catch {
        try {
          await fs.link(abs, dest);
        } catch {
          storage = "reference";
          dest = abs;
        }
      }
    }
  }
  for (const s of input.sidecars ?? []) {
    if (await exists(s.from)) await moveFile(s.from, dest + s.suffix).catch(() => undefined);
  }
  const asset: Asset = {
    id: `a-${randomUUID().slice(0, 8)}`,
    kind,
    path: dest,
    name: path.basename(dest),
    source: input.source ?? "local",
    addedAt: new Date().toISOString(),
    bytes: kind === "lut" ? (await fs.stat(dest)).size : stat.size,
    storage,
    ...(mode !== "move" ? { originalPath: abs } : {}),
    ...(input.license ? { license: input.license } : {}),
    ...(input.attribution ? { attribution: input.attribution } : {}),
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    ...(info.durationSec !== undefined ? { durationSec: info.durationSec } : {}),
    ...(info.width ? { width: info.width } : {}),
    ...(info.height ? { height: info.height } : {}),
    ...(info.hasAudio !== undefined && kind === "video" ? { hasAudio: info.hasAudio } : {}),
    ...(input.needsReview ? { needsReview: true } : {}),
    ...(input.note ? { note: input.note } : {}),
    meta,
  };
  await ctx.store.update(id, (proj) => {
    (proj.assets ??= []).push(asset);
  });
  await ctx.store.logDecision(id, `Asset ${asset.id} added (${asset.kind}, ${asset.source}): ${asset.name}`);
  return { asset, duplicate: false };
}

export async function removeAsset(ctx: Ctx, id: string, assetId: string, deleteFile = false): Promise<{ removed: Asset; fileDeleted: boolean }> {
  let removed: Asset | undefined;
  let source = "";
  await ctx.store.update(id, (p) => {
    const i = (p.assets ?? []).findIndex((a) => a.id === assetId);
    if (i < 0) throw new NotFoundError(`asset ${assetId} not found`);
    source = p.sourceVideoPath;
    if (deleteFile && path.resolve(p.assets![i].path) === path.resolve(source)) {
      throw new Error("This file is the project's source recording. Remove it without deleteFile.");
    }
    [removed] = p.assets!.splice(i, 1);
    for (const t of p.captionTracks ?? []) if (t.assetId === assetId) delete t.assetId;
  });
  let fileDeleted = false;
  if (deleteFile && removed && removed.storage !== "reference" && isInside(assetsRoot(ctx, id), removed.path)) {
    await fs.rm(removed.path, { force: true });
    for (const suffix of [".attribution.txt", ".json"]) await fs.rm(removed.path + suffix, { force: true });
    fileDeleted = true;
  }
  await ctx.store.logDecision(id, `Asset ${assetId} removed${fileDeleted ? " and its file deleted" : ""}`);
  return { removed: removed!, fileDeleted };
}

/** Words spread evenly through each cue, for chapters and captions when there is no transcript. */
export function cueWords(cues: CaptionTrack["cues"]): WordTiming[] {
  const out: WordTiming[] = [];
  for (const c of cues) {
    const parts = c.text.split(/\s+/).filter(Boolean);
    const step = (c.end - c.start) / Math.max(1, parts.length);
    parts.forEach((word, i) => out.push({ word, start: c.start + i * step, end: c.start + (i + 1) * step }));
  }
  return out;
}

function latestTrack(p: ProjectState): CaptionTrack | undefined {
  const tracks = p.captionTracks ?? [];
  return tracks[tracks.length - 1];
}

export function trackSummary(t: CaptionTrack) {
  return {
    id: t.id, name: t.name, format: t.format, timebase: t.timebase, language: t.language, assetId: t.assetId,
    cueCount: t.cues.length, firstCues: t.cues.slice(0, 3), endSec: t.cues.length ? t.cues[t.cues.length - 1].end : 0,
    addedAt: t.addedAt,
  };
}

// ---------------------------------------------------------------------------- URL import

export interface ImportUrlOptions {
  url: string;
  name?: string;
  maxMb?: number;
}

function downloadArgs(opts: ImportUrlOptions, dir: string, mediaOnly = false): string[] {
  const args = ["import-url", opts.url, "--out-dir", dir];
  if (opts.maxMb) args.push("--max-bytes", String(Math.floor(opts.maxMb * MB)));
  if (mediaOnly) args.push("--media-only");
  return args;
}

function downloadAssetInput(res: DownloadResult, name?: string): AddAssetInput {
  const titled = res.title ? `${res.title}${path.extname(res.path)}` : undefined;
  return {
    path: res.path, mode: "move", source: "url", sourceUrl: res.sourceUrl, license: res.license ?? undefined,
    needsReview: !!res.needsReview, name: name ?? titled,
    note: res.needsReview ? res.rightsNote ?? RIGHTS_REMINDER : undefined,
    meta: {
      via: res.via, ...(res.resolvedUrl && res.resolvedUrl !== res.sourceUrl ? { resolvedUrl: res.resolvedUrl } : {}),
      ...(res.title ? { title: res.title } : {}), ...(res.uploader ? { uploader: res.uploader } : {}),
    },
  };
}

export async function importUrlToProject(ctx: Ctx, id: string, job: JobContext, opts: ImportUrlOptions): Promise<void> {
  await mustGet(ctx, id);
  const dir = await workDir(ctx, id, "import");
  try {
    await ensureDiskSpace(dir);
    const res = await runEngine<DownloadResult>(ctx.paths, "sources", downloadArgs(opts, dir), engineLogger(job, 0, 92), {}, job.signal);
    job.signal.throwIfAborted();
    job.progress(95, "Adding to project assets");
    const { asset } = await addAsset(ctx, id, downloadAssetInput(res, opts.name));
    job.job.result = { projectId: id, asset, via: res.via, ...(asset.needsReview ? { rightsReminder: asset.note } : {}) };
    job.log(`OUTPUT ${asset.path}`);
    job.progress(100, "Imported");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function importUrlAsProject(
  ctx: Ctx, job: JobContext, opts: ImportUrlOptions & { config?: Partial<ProjectState["config"]> | null },
): Promise<void> {
  await fs.mkdir(ctx.paths.home, { recursive: true });
  const dir = await fs.mkdtemp(path.join(ctx.paths.home, ".import-"));
  try {
    await ensureDiskSpace(dir);
    const res = await runEngine<DownloadResult>(ctx.paths, "sources", downloadArgs(opts, dir, true), engineLogger(job, 0, 90), {}, job.signal);
    job.signal.throwIfAborted();
    job.progress(93, "Creating the project");
    const name = (opts.name || res.title || path.parse(res.name).name).slice(0, 120);
    const project = await ctx.store.create({ name, sourceVideoPath: res.path, config: opts.config ?? undefined });
    const { asset } = await addAsset(ctx, project.id, downloadAssetInput(res));
    await ctx.store.update(project.id, (p) => {
      p.sourceVideoPath = asset.path;
    });
    job.job.result = { projectId: project.id, asset, via: res.via, ...(asset.needsReview ? { rightsReminder: asset.note } : {}) };
    job.log(`Project ${project.id} created from ${res.via} link`);
    job.progress(100, "Project ready");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------- web capture, Commons, clips

export interface WebCaptureOptions {
  url: string;
  width: number;
  height: number;
  scale: number;
  fullPage: boolean;
  selector?: string;
  waitMs: number;
  name?: string;
}

export async function webCapture(ctx: Ctx, id: string, job: JobContext, opts: WebCaptureOptions): Promise<void> {
  await mustGet(ctx, id);
  const dir = await workDir(ctx, id, "capture");
  try {
    const host = (() => {
      try {
        return new URL(opts.url).hostname || "page";
      } catch {
        return "page";
      }
    })();
    const out = path.join(dir, `${slug(host, "page")}-${stamp()}.png`);
    const args = ["capture-web", opts.url, "--out", out, "--width", String(opts.width), "--height", String(opts.height),
      "--scale", String(opts.scale), "--wait-ms", String(opts.waitMs)];
    if (opts.fullPage) args.push("--full-page");
    if (opts.selector) args.push("--selector", opts.selector);
    const res = await runEngine<{ outputPath: string; metadataPath: string; title: string; finalUrl: string; capturedAt: string; width: number; height: number; deviceScale: number; fullPage: boolean; selector: string | null; httpStatus: number | null }>(
      ctx.paths, "sources", args, engineLogger(job, 0, 90), {}, job.signal,
    );
    job.signal.throwIfAborted();
    const name = opts.name ?? (res.title ? `${slug(res.title, "page")}.png` : path.basename(res.outputPath));
    const { asset } = await addAsset(ctx, id, {
      path: res.outputPath, mode: "move", kind: "image", source: "web", sourceUrl: res.finalUrl, needsReview: true,
      name, note: RIGHTS_REMINDER,
      meta: { url: opts.url, title: res.title, capturedAt: res.capturedAt, deviceScale: res.deviceScale, fullPage: res.fullPage, selector: res.selector, httpStatus: res.httpStatus },
      sidecars: [{ from: res.metadataPath, suffix: ".json" }],
    });
    job.job.result = { projectId: id, asset, title: res.title, capturedAt: res.capturedAt, width: res.width, height: res.height };
    job.log(`OUTPUT ${asset.path}`);
    job.progress(100, "Page captured");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function findImages(paths: Paths, opts: { query: string; limit: number; type: "photo" | "any" }): Promise<unknown> {
  return runEngine(paths, "sources", ["commons-search", opts.query, "--limit", String(opts.limit), "--type", opts.type]);
}

export async function downloadCommonsImage(ctx: Ctx, id: string, opts: { title: string; maxWidth: number }): Promise<{ asset: Asset; attribution: string }> {
  await mustGet(ctx, id);
  const dir = await workDir(ctx, id, "commons");
  try {
    const res = await runEngine<DownloadResult & {
      attribution: string; attributionPath: string; license: string | null; licenseUrl: string | null; artist: string | null;
      attributionRequired: boolean; fileUrl: string; title: string; originalWidth: number; originalHeight: number;
    }>(ctx.paths, "sources", ["commons-download", opts.title, "--out-dir", dir, "--max-width", String(opts.maxWidth)]);
    const { asset } = await addAsset(ctx, id, {
      path: res.path, mode: "move", kind: "image", source: "commons", sourceUrl: res.sourceUrl, license: res.license,
      attribution: res.attribution, needsReview: !!res.needsReview,
      note: res.attributionRequired ? "Credit the author with the attribution line when you publish." : undefined,
      meta: {
        title: res.title, artist: res.artist, licenseUrl: res.licenseUrl, fileUrl: res.fileUrl,
        attributionRequired: res.attributionRequired, originalWidth: res.originalWidth, originalHeight: res.originalHeight,
      },
      sidecars: [{ from: res.attributionPath, suffix: ".attribution.txt" }],
    });
    return { asset, attribution: res.attribution };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** A product logo: Simple Icons vector (CC0) by name, else the site's own icon, with its license recorded. */
export async function downloadBrandIcon(
  ctx: Ctx, id: string, opts: { name: string; site?: string; color?: string },
): Promise<{ asset: Asset; attribution: string; vector: boolean; note?: string }> {
  await mustGet(ctx, id);
  const dir = await workDir(ctx, id, "brand-icon");
  try {
    const args = ["brand-icon", opts.name, "--out-dir", dir];
    if (opts.site) args.push("--site", opts.site);
    if (opts.color) args.push("--color", opts.color);
    const res = await runEngine<{
      path: string; source: "simple-icons" | "site-icon"; format: string; vector: boolean; slug?: string; title: string;
      license: string | null; licenseUrl: string | null; attribution: string; sourceUrl: string; fileUrl: string;
      attributionPath: string; needsReview: boolean; note?: string; width?: number | null; height?: number | null;
      lowResolution?: boolean;
    }>(ctx.paths, "sources", args);
    if (!res.vector && ((res.width ?? 0) <= 0 || (res.height ?? 0) <= 0)) {
      throw new Error("The icon has no readable size. Choose another image.");
    }
    const { asset } = await addAsset(ctx, id, {
      path: res.path, mode: "move", kind: "image", source: "brand-icon", sourceUrl: res.sourceUrl, license: res.license,
      attribution: res.attribution, needsReview: res.needsReview, note: res.note,
      meta: {
        title: res.title, from: res.source, slug: res.slug, format: res.format, vector: res.vector, fileUrl: res.fileUrl,
        licenseUrl: res.licenseUrl, width: res.width ?? undefined, height: res.height ?? undefined, lowResolution: res.lowResolution,
      },
      sidecars: [{ from: res.attributionPath, suffix: ".attribution.txt" }],
    });
    return { asset, attribution: res.attribution, vector: res.vector, note: res.note };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function fetchVideoClip(
  ctx: Ctx, id: string, job: JobContext, opts: { url: string; startSec: number; endSec: number; maxHeight: number; name?: string },
): Promise<void> {
  await mustGet(ctx, id);
  const dir = await workDir(ctx, id, "clip");
  try {
    await ensureDiskSpace(dir);
    const res = await runEngine<DownloadResult & { startSec: number; endSec: number }>(
      ctx.paths, "sources",
      ["fetch-clip", opts.url, "--start", String(opts.startSec), "--end", String(opts.endSec), "--out-dir", dir, "--max-height", String(opts.maxHeight)],
      engineLogger(job, 0, 92), {}, job.signal,
    );
    job.signal.throwIfAborted();
    const { asset } = await addAsset(ctx, id, {
      path: res.path, mode: "move", kind: "video", source: "clip", sourceUrl: res.sourceUrl, license: res.license ?? undefined,
      needsReview: true, note: RIGHTS_REMINDER, name: opts.name ?? (res.title ? `${res.title} ${Math.round(opts.startSec)}-${Math.round(opts.endSec)}s${path.extname(res.path)}` : undefined),
      meta: { title: res.title, uploader: res.uploader, startSec: opts.startSec, endSec: opts.endSec, ...(res.warning ? { warning: res.warning } : {}) },
    });
    job.job.result = { projectId: id, asset, rightsReminder: RIGHTS_REMINDER, ...(res.warning ? { warning: res.warning } : {}) };
    job.log(`OUTPUT ${asset.path}`);
    job.progress(100, "Clip ready");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------- narration

export function voicesDir(paths: Paths): string {
  return path.join(paths.home, "voices");
}

export async function narrationVoices(paths: Paths, includeCloud: boolean): Promise<unknown> {
  return runEngine(paths, "narration", ["voices", "--voices-dir", voicesDir(paths), ...(includeCloud ? ["--include-cloud"] : [])]);
}

export async function generateNarration(
  ctx: Ctx, id: string, job: JobContext,
  opts: { text?: string; scriptPath?: string; voice?: string; rate?: number; engine: string; name?: string },
): Promise<void> {
  await mustGet(ctx, id);
  const dir = await workDir(ctx, id, "narration");
  try {
    let script: string;
    if (opts.scriptPath) {
      script = path.resolve(opts.scriptPath);
      if (!(await fs.stat(script).catch(() => null))?.isFile()) throw new NotFoundError(`Script not found: ${script}`);
    } else {
      script = path.join(dir, "script.txt");
      await fs.writeFile(script, opts.text ?? "", "utf8");
    }
    const base = slug(opts.name ? path.parse(opts.name).name : "narration", "narration");
    const out = path.join(dir, `${base}.wav`);
    const args = ["generate", "--text-file", script, "--out", out, "--engine", opts.engine, "--voices-dir", voicesDir(ctx.paths)];
    if (opts.voice) args.push("--voice", opts.voice);
    if (opts.rate !== undefined) args.push("--rate", String(opts.rate));
    const res = await runEngine<{ outputPath: string; engine: string; voice: string | null; rateWpm: number | null; durationSec: number; chars: number; cloud: boolean }>(
      ctx.paths, "narration", args, engineLogger(job, 0, 92), {}, job.signal,
    );
    job.signal.throwIfAborted();
    const { asset } = await addAsset(ctx, id, {
      path: res.outputPath, mode: "move", kind: "audio", source: "narration", name: `${base}-${stamp()}.wav`,
      note: res.cloud ? "Generated with ElevenLabs using your own API key." : undefined,
      meta: { engine: res.engine, voice: res.voice, rateWpm: res.rateWpm, chars: res.chars, cloud: res.cloud },
    });
    job.job.result = { projectId: id, asset, engine: res.engine, voice: res.voice, durationSec: res.durationSec };
    job.log(`OUTPUT ${asset.path}`);
    job.progress(100, "Narration ready");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------- captions

export async function importCaptions(
  ctx: Ctx, id: string,
  opts: { path: string; name?: string; timebase: "source" | "output"; offsetSec?: number; language?: string },
): Promise<{ track: ReturnType<typeof trackSummary>; skipped: number; warnings: string[] }> {
  const p = await mustGet(ctx, id);
  const abs = path.resolve(opts.path);
  if (!/\.(srt|vtt)$/i.test(abs)) throw new Error("Import an .srt or .vtt caption file");
  const args = ["parse-captions", abs];
  let tmp: string | undefined;
  if (opts.offsetSec) args.push("--offset", String(opts.offsetSec));
  const warnings: string[] = [];
  if (opts.timebase === "output") {
    if (p.cutsPending) throw new Error("Render or reset the pending cut changes before importing captions timed to the cut.");
    if (p.cutRanges.length) {
      tmp = await workDir(ctx, id, "captions-in");
      const cut = path.join(tmp, "cut.json");
      await fs.writeFile(cut, JSON.stringify({ cutRanges: p.cutRanges }));
      args.push("--ranges", cut, "--from-output");
    } else {
      warnings.push("This project has no cut yet, so output time equals source time.");
    }
  }
  const res = await runEngine<{ format: "srt" | "vtt"; cues: CaptionTrack["cues"]; skipped: number; outsideCut?: number }>(ctx.paths, "deliver", args)
    .finally(() => (tmp ? fs.rm(tmp, { recursive: true, force: true }) : undefined));
  if (!res.cues.length) throw new Error("No captions left after mapping them to the source");
  const { asset } = await addAsset(ctx, id, { path: abs, mode: "copy", kind: "doc", source: "local" });
  const track: CaptionTrack = {
    id: `ct-${randomUUID().slice(0, 8)}`,
    name: (opts.name || path.basename(abs)).slice(0, 120),
    format: res.format,
    timebase: "source",
    ...(opts.language ? { language: opts.language } : {}),
    assetId: asset.id,
    cues: res.cues,
    addedAt: new Date().toISOString(),
  };
  const last = res.cues[res.cues.length - 1].end;
  if (p.sourceDurationSec && last > p.sourceDurationSec + 1) {
    warnings.push(`Captions run to ${last.toFixed(1)} s but the source is ${p.sourceDurationSec.toFixed(1)} s. Check the offset or timebase.`);
  }
  if (res.skipped) warnings.push(`${res.skipped} empty or malformed cue(s) were skipped.`);
  if (res.outsideCut) warnings.push(`${res.outsideCut} cue(s) fall outside the current cut and were left out.`);
  await ctx.store.update(id, (proj) => {
    (proj.captionTracks ??= []).push(track);
  });
  await ctx.store.logDecision(id, `Caption track ${track.id} imported (${track.cues.length} cues) from ${path.basename(abs)}`);
  return { track: trackSummary(track), skipped: res.skipped, warnings };
}

export async function exportCaptionsRange(
  ctx: Ctx, id: string,
  opts: { format: "srt" | "vtt"; startSec?: number; endSec?: number; trackId?: string; rebase: boolean; lineStyle?: "standard" | "shorts" },
): Promise<unknown> {
  const p = await mustGet(ctx, id);
  if (p.cutsPending) throw new Error("Render or reset the pending cut changes before exporting captions.");
  const doc: Record<string, unknown> = { cutRanges: p.cutRanges };
  let source = "transcript";
  const hasWords = p.words.some((w) => w.word.trim());
  const track = opts.trackId ? (p.captionTracks ?? []).find((t) => t.id === opts.trackId) : hasWords ? undefined : latestTrack(p);
  if (opts.trackId && !track) throw new NotFoundError(`caption track ${opts.trackId} not found`);
  if (track) {
    doc.cues = track.cues;
    source = `track ${track.id}`;
  } else {
    if (!hasWords) {
      throw new Error("No transcript words. Import captions with vibe_captions_import or run the first cut with transcription.");
    }
    doc.words = p.words;
  }
  const dir = await workDir(ctx, id, "captions-out");
  const docFile = path.join(dir, "doc.json");
  await fs.writeFile(docFile, JSON.stringify(doc));
  const range = opts.startSec !== undefined || opts.endSec !== undefined
    ? `-${(opts.startSec ?? 0).toFixed(1)}-${opts.endSec !== undefined ? opts.endSec.toFixed(1) : "end"}`.replace(/\./g, "_")
    : "";
  const out = await exportPath(ctx, id, `${p.id}-captions${range}-${stamp()}.${opts.format}`);
  const args = ["captions", "--doc", docFile, "--format", opts.format, "--out", out];
  if (opts.startSec !== undefined) args.push("--start", String(opts.startSec));
  if (opts.endSec !== undefined) args.push("--end", String(opts.endSec));
  if (!opts.rebase) args.push("--no-rebase");
  const lineStyle = opts.lineStyle ?? (p.config.aspectRatio === "9:16" ? "shorts" : "standard");
  if (lineStyle === "shorts") args.push("--short-lines");
  try {
    const res = await runEngine<Record<string, unknown>>(ctx.paths, "deliver", args);
    return { ...res, captionSource: source, lineStyle };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------- exports

export async function exportPremiereXml(ctx: Ctx, id: string, job: JobContext, opts: { sequenceName?: string }): Promise<string> {
  const { signal } = job;
  const p = await mustGet(ctx, id);
  if (p.cutsPending) throw new Error("Render or reset the pending cut changes before exporting.");
  const ranges = exportRanges(p);
  if (!ranges.some((r) => r.kept)) throw new Error("Keep at least one range before exporting a timeline.");
  const dir = path.join(ctx.store.dir(id), "exports");
  await ensureDiskSpace(dir);
  const stage = await fs.mkdtemp(path.join(ctx.paths.home, ".export-"));
  const base = `${p.id}-${stamp()}-timeline`;
  const output = path.join(stage, `${base}.xml`);
  const dest = path.join(dir, `${base}.xml`);
  try {
    const cutFile = path.join(stage, "cut.json");
    await fs.writeFile(cutFile, JSON.stringify({ cutRanges: ranges }));
    const res = await runEngine<{ clips: number; audioTracks: number; fps: number; verification: { ok: boolean; issues: string[] } }>(
      ctx.paths, "deliver",
      ["premiere-xml", "--cut", cutFile, "--source", p.sourceVideoPath, "--out", output, "--name", opts.sequenceName || p.name],
      engineLogger(job, 0, 95), {}, signal,
    );
    if (!res.verification.ok) throw new Error(`XML timeline check failed: ${res.verification.issues.slice(0, 3).join("; ")}`);
    assertEditCurrent(await mustGet(ctx, id), p);
    signal.throwIfAborted();
    await fs.rename(output, dest);
    job.job.result = { outputPath: dest, clips: res.clips, audioTracks: res.audioTracks, fps: res.fps, verification: res.verification };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  job.log(`OUTPUT ${dest}`);
  job.progress(100, "Exported XML timeline");
  return dest;
}

/** Duration, size and rate of what an export would contain right now. */
function deliverableShape(p: ProjectState, versionId?: string) {
  const v = versionId && versionId !== "source"
    ? p.versions.find((x) => x.id === versionId)
    : versionId === "source" ? undefined : p.versions.find((x) => x.id === p.activeVersionId);
  if (versionId && versionId !== "source" && !v) throw new NotFoundError(`version ${versionId} not found`);
  const kept = p.cutRanges.filter((r) => r.kept).reduce((s, r) => s + r.duration, 0);
  const duration = p.cutsPending && kept > 0 ? kept : v?.durationSec ?? p.sourceDurationSec;
  return {
    durationSec: duration,
    width: v?.width || p.sourceWidth || 1920,
    height: v?.height || p.sourceHeight || 1080,
    fps: v?.fps || p.sourceFps || 30,
  };
}

export async function exportChapters(
  ctx: Ctx, id: string, opts: { minSec: number; minCount: number; maxCount?: number },
): Promise<unknown> {
  const p = await mustGet(ctx, id);
  if (p.cutsPending) throw new Error("Render or reset the pending cut changes before making chapters.");
  let words = outputWords(p);
  let source = "transcript";
  const track = latestTrack(p);
  if (!words.some((w) => w.word.trim()) && track) {
    words = outputWords({ ...p, words: cueWords(track.cues) });
    source = `track ${track.id}`;
  }
  if (!words.some((w) => w.word.trim())) {
    throw new Error("Chapters need a transcript or imported captions. Run the first cut with transcription or use vibe_captions_import.");
  }
  const dir = await workDir(ctx, id, "chapters");
  const wf = path.join(dir, "words.json");
  await fs.writeFile(wf, JSON.stringify({ words }));
  const exportsDir = path.dirname(await exportPath(ctx, id, "x"));
  const args = ["chapters", "--words", wf, "--out-dir", exportsDir, "--prefix", `${p.id}-${stamp()}`,
    "--min-sec", String(opts.minSec), "--min-count", String(opts.minCount), "--total", String(deliverableShape(p).durationSec)];
  if (opts.maxCount) args.push("--max-count", String(opts.maxCount));
  try {
    const res = await runEngine<Record<string, unknown>>(ctx.paths, "deliver", args);
    return { ...res, textSource: source };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function exportEstimate(ctx: Ctx, id: string, opts: { versionId?: string; sample: boolean }): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const shape = deliverableShape(p, opts.versionId);
  const media = targetVideoPath(p, opts.versionId);
  const exportsDir = path.dirname(await exportPath(ctx, id, "x"));
  const args = ["estimate", "--source", media, "--duration", String(shape.durationSec), "--width", String(shape.width),
    "--height", String(shape.height), "--fps", String(shape.fps), "--free-dir", exportsDir];
  if (opts.sample) args.push("--sample");
  const res = await runEngine<Record<string, unknown>>(ctx.paths, "deliver", args);
  return { ...res, basis: p.cutsPending ? "pending cut (kept ranges)" : opts.versionId ?? p.activeVersionId ?? "source" };
}

// ---------------------------------------------------------------------------- LUTs

export async function importLut(ctx: Ctx, id: string, opts: { path: string; name?: string }): Promise<{ asset: Asset; cubePath: string; converted: boolean; duplicate: boolean }> {
  const abs = path.resolve(opts.path);
  if (!/\.(cube|3dl)$/i.test(abs)) throw new Error("A LUT must be a .cube or .3dl file");
  const { asset, duplicate } = await addAsset(ctx, id, { path: abs, mode: "copy", kind: "lut", source: "local", name: opts.name });
  return { asset, cubePath: asset.path, converted: /\.3dl$/i.test(abs), duplicate };
}
