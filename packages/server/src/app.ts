import { weeklyStatus } from "./update-schedule.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, promises as fs } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z, ZodError } from "zod";
import type { JobStatus, ProjectConfig, WordTiming } from "@vibe-edit/shared";
import { NotFoundError } from "./errors.js";
import { runEngine } from "./engine.js";
import { exportNotes, importFeedback } from "./feedback.js";
import { CLOSING_MESSAGE, JobRunner } from "./jobs.js";
import { Library } from "./library.js";
import { approveReview, discardEvidence, learningReview, recordEditReview } from "./learning.js";
import { context, contextPatch, localNote, ruleChange, ruleText, scopeSchema, type LocalNote, type PreferenceProject } from "./preferences.js";
import { checkProjectTimes, checkTimes } from "./time-input.js";
import mediaExtensions from "./media-extensions.json" with { type: "json" };
import { extractWaveform, probeMedia, safeJoinReal, serveFile, waveformWindow } from "./media.js";
import type { Paths } from "./paths.js";
import * as S from "./schemas.js";
import { ensureSfx } from "./sfx.js";
import { DamagedProject, ProjectStore, SOURCE_CHANGED, sourceChanged } from "./store.js";
import { applyTranscriptEdits, refreshRangeTexts } from "./transcript.js";
import { isDeepStrictEqual } from "node:util";
import { applySpanWithBounds, cutTimeOf, sameCut, spanEdgeWindow, wordEdgesMiss, wordEdgeWindows, wordSpanFor } from "./cut-span.js";
import {
  cutBounds, cutSilentPieces, cutSummary, measureEdgesAfterMerge, placeEdgesPastMiddles, placeQuietEdges, silentPiecesFor, wordsLeftByCut,
  type PlacedEdge,
} from "./cut-edges.js";
import * as W from "./workflows.js";
import { exportMixes } from "./wf-review.js";
import { registerExtensionRoutes } from "./extensions.js";

export const VERSION: string = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version;

export function isLoopbackHost(host: string | undefined): boolean {
  return !!host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host);
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Allow only loopback HTTP origins. Block cross-site requests. */
export function isAllowedLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) return false;
    if ((u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOSTS.has(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

export interface AppContext {
  paths: Paths;
  store: ProjectStore;
  library: Library;
  jobs: JobRunner;
  port: number;
}

export function createContext(paths: Paths, port = 4173): AppContext {
  return { paths, store: new ProjectStore(paths), library: new Library(paths), jobs: new JobRunner({ home: paths.home }), port };
}

export function createApp(ctx: AppContext): Hono {
  const { paths, store, library, jobs } = ctx;
  const app = new Hono();
  const wf: W.Ctx = { paths, store, library };
  const waveformInFlight = new Map<string, Promise<Awaited<ReturnType<typeof extractWaveform>>>>();

  app.use("*", async (c, next) => {
    // In-process CLI requests have a URL but no Host header.
    if (!isLoopbackHost(c.req.header("host") ?? new URL(c.req.url).host))
      throw new HTTPException(403, { message: "Use a loopback host." });
    await next();
  });

  // Block cross-site state-changing requests from arbitrary browser tabs while allowing local API, CLI and MCP clients.
  app.use("/api/*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    c.header("Cache-Control", "no-store");
    if (c.req.header("sec-fetch-site") === "cross-site") {
      throw new HTTPException(403, { message: "cross-site request forbidden" });
    }
    const origin = c.req.header("origin");
    if (origin !== undefined && !isAllowedLoopbackOrigin(origin))
      throw new HTTPException(403, { message: "Use the local Vibe Edit API origin." });
    await next();
  });

  class JobConflict extends Error {
    constructor(readonly jobId: string) {
      super(`This job is already running. Follow job ${jobId} or wait for it to finish.`);
    }
  }

  app.onError((err, c) => {
    if (err instanceof DamagedProject) return c.json({ error: err.message, projectId: err.id }, 409);
    if (err instanceof JobConflict) return c.json({ error: err.message, jobId: err.jobId }, 409);
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    if (err instanceof ZodError) return c.json({ error: S.invalidRequestMessage(err.issues), issues: err.issues }, 400);
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === CLOSING_MESSAGE) return c.json({ error: msg }, 503);
    return c.json({ error: msg }, err instanceof NotFoundError ? 404 : 400);
  });

  const project = async (id: string) => {
    const p = await store.get(id);
    if (!p) throw new HTTPException(404, { message: `project ${id} not found` });
    return p;
  };
  const body = async (c: { req: { json: () => Promise<unknown>; raw?: Request } }) => {
    try {
      if (!c.req.raw) return await c.req.json();
      const text = await c.req.raw.text();
      return text.trim() ? JSON.parse(text) as unknown : {};
    } catch {
      throw new HTTPException(400, { message: "Send a valid JSON body." });
    }
  };
  const startJob = (id: string, kind: JobStatus["kind"], fn: Parameters<JobRunner["start"]>[2], previewMix?: string) => {
    if (jobs.closed) throw new HTTPException(503, { message: CLOSING_MESSAGE });
    const running = jobs.activeWrite(id, kind, previewMix);
    if (running) throw new JobConflict(running.id);
    return jobs.start(id, kind, fn, previewMix);
  };

  // ------------------------------------------------------------------ projects and media
  app.get("/api/health", (c) => c.json({ ok: true, version: VERSION, port: ctx.port, workspaceRoot: paths.home, weekly: weeklyStatus(paths) }));

  app.get("/api/projects", async (c) => c.json({ projects: await store.list(), projectWarnings: Object.fromEntries(store.damage) }));

  // A browser File is already a stream. Bound disk writes, preserve backpressure and
  // never serve an incomplete copy. The original name is display metadata only.
  async function importStream(input: unknown, stream: ReadableStream<Uint8Array> | null, signal: AbortSignal) {
    const { filename, size, name, config } = S.uploadMeta.parse(input);
    const ext = path.extname(filename).toLowerCase();
    if (!stream || !mediaExtensions.includes(ext.slice(1)))
      throw new HTTPException(400, { message: "Choose a video or audio file, such as MP4, MOV, WebM or WAV." });
    const uploads = path.join(paths.home, "uploads");
    await fs.mkdir(uploads, { recursive: true });
    await W.ensureDiskSpace(uploads, size + 256 * 1024 * 1024);
    const dest = path.join(uploads, randomUUID() + ext);
    const file = await fs.open(dest, "wx", 0o600);
    try {
      try {
        const reader = stream.getReader();
        let received = 0;
        try {
          for (;;) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > size) throw new HTTPException(413, { message: "Video exceeds the declared file size." });
            await file.writeFile(value);
          }
          if (received !== size) throw new HTTPException(400, { message: "Import interrupted. Choose the file again." });
        } finally {
          reader.releaseLock();
        }
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      return await store.create({ name, sourceVideoPath: dest, ownedUpload: true, config: config as Partial<ProjectConfig> });
    } catch (err) {
      await fs.unlink(dest).catch(() => {});
      throw err;
    }
  }

  app.post("/api/projects/upload", async (c) => {
    if (c.req.header("content-type") !== "application/octet-stream")
      throw new HTTPException(415, { message: "Expected binary media." });
    const header = c.req.header("x-vibe-upload") ?? "";
    if (!header || header.length > 8192) throw new HTTPException(400, { message: "Missing or oversized file metadata." });
    const input = S.uploadMeta.parse(JSON.parse(decodeURIComponent(header)));
    const length = c.req.header("content-length");
    if (length && Number(length) !== input.size) throw new HTTPException(400, { message: "File size changed during import." });
    const p = await importStream(input, c.req.raw.body, c.req.raw.signal);
    return c.json({ project: p }, 201);
  });

  // Preserve the older form API for small clients. Large files use the stream route.
  app.post("/api/projects", bodyLimit({
    maxSize: 128 * 1024 * 1024,
    onError: (c) => c.json({error:"Use /api/projects/upload or a local file path for files over 128 MB."}, 413),
  }), async (c) => {
    const type = c.req.header("content-type") ?? "";
    if (type.includes("multipart/form-data")) {
      const form = await c.req.parseBody();
      const file = form.video;
      if (!(file instanceof File)) throw new HTTPException(400, { message: "multipart upload needs a video file field" });
      const p = await importStream({
        name: String(form.name || file.name).slice(0, 120),
        size: file.size, filename: file.name,
        config: typeof form.config === "string" && form.config ? JSON.parse(form.config) : undefined,
      }, file.stream(), c.req.raw.signal);
      return c.json({ project: p }, 201);
    }
    const input = S.createProjectJson.parse(await body(c));
    const p = await store.create({ ...input, config: input.config as Partial<ProjectConfig> });
    return c.json({ project: p }, 201);
  });

  app.post("/api/projects/sample", async (c) => {
    S.noArgs.parse(await body(c));
    const p = await W.createSampleProject(wf);
    return c.json({ project: p }, 201);
  });

  // Saved renders remain playable even when their recording was replaced or moved.
  app.use("/api/projects/:id/*", async (c, next) => {
    const id = c.req.param("id");
    const action = c.req.path.split("/").slice(4).join("/");
    if (action && action !== "first-cut" && !/^(notes|versions|exports|preferences)(\/|$)/.test(action)
        && (!action.startsWith("media/") || action === "media/source")
        && !(action === "waveform" && c.req.query("versionId") && c.req.query("versionId") !== "source")) {
      const p = await store.get(id);
      if (p && await sourceChanged(p)) return c.json({ error: SOURCE_CHANGED, sourceChanged: true }, 409);
    }
    await next();
  });

  app.get("/api/projects/:id", async (c) => {
    const p = await project(c.req.param("id"));
    const changed = await sourceChanged(p);
    return c.json({ project: p, sourceChanged: changed, warning: store.damage.get(p.id) ?? (changed ? SOURCE_CHANGED : undefined),
      learningReview: c.req.query("learning") === "1" ? await learningReview(store, p) : undefined });
  });

  app.delete("/api/projects/:id", async (c) => {
    const id = c.req.param("id");
    if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
      throw new HTTPException(409, { message: "Cancel or wait for active jobs before deleting this project." });
    }
    const ok = await store.delete(id);
    if (!ok) throw new HTTPException(404, { message: `project ${id} not found` });
    return c.json({ ok: true, id });
  });

  app.patch("/api/projects/:id/config", async (c) => {
    const patch = S.projectConfigPatch.parse(await body(c));
    await project(c.req.param("id"));
    const p = await store.update(c.req.param("id"), (proj) => {
      proj.config = { ...proj.config, ...(patch as Partial<ProjectConfig>) };
    });
    return c.json({ project: p });
  });

  app.patch("/api/projects/:id/transcript", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.transcriptFixBody.parse(await body(c));
    const edits = [...(b.replacements ?? []), ...(b.edits ?? [])];
    let result: ReturnType<typeof applyTranscriptEdits> | undefined;
    const updated = await store.update(id, (proj) => {
      result = applyTranscriptEdits(proj.words, edits, proj.cutRanges);
      proj.words = result.words;
      if (proj.cutRanges.length) proj.cutRanges = refreshRangeTexts(proj.cutRanges, proj.words);
    });
    const changed = result?.changed ?? 0;
    await store.logDecision(id, `Transcript updated (${changed} word(s) changed)`);
    return c.json({ project: updated, changed, applied: result?.applied ?? [], skipped: result?.skipped ?? [] });
  });

  app.get("/api/projects/:id/transcript/check", async (c) => c.json(await W.checkTranscript(wf, c.req.param("id"))));

  app.get("/api/projects/:id/media/*", async (c) => {
    const p = await project(c.req.param("id"));
    const prefix = `/api/projects/${p.id}/media/`;
    const rest = c.req.path.slice(c.req.path.indexOf(prefix) + prefix.length);
    // A project also stores private state, logs and intermediate exports.
    // Only expose media explicitly referenced by this project.
    const url = prefix + rest;
    const version = p.versions.find((v) => v.videoUrl === url);
    if (rest !== "source" && !version &&
        !p.beats.some(b => b.previewStillUrl === url) &&
        !p.notes.some(n => n.annotatedFrameUrl === url)) {
      throw new HTTPException(403, { message: "Not a published project preview" });
    }
    const file = rest === "source" ? p.sourceVideoPath : await safeJoinReal(store.dir(p.id), rest);
    if (!file) throw new HTTPException(403, { message: "path outside project" });
    return serveFile(file, c.req.header("range"), version ? {
      ETag: `"${version.sha256}"`,
      "Cache-Control": "private, max-age=31536000, immutable",
    } : {}, c.req.raw.headers);
  });

  app.get("/api/projects/:id/waveform", async (c) => {
    const p = await project(c.req.param("id"));
    const versionId = c.req.query("versionId");
    const v = versionId ? p.versions.find((x) => x.id === versionId) : null;
    if (versionId && versionId !== "source" && !v) throw new HTTPException(404, { message: "Version not found." });
    const file = v?.videoPath ?? p.sourceVideoPath;
    const key = v?.sha256 ?? (p.sourceIdentity ? `source:${p.sourceIdentity.size}:${p.sourceIdentity.mtimeMs}` : "source");
    const duration = v?.durationSec ?? p.sourceDurationSec;
    const { from, to, points } = z.object({
      from: z.coerce.number().min(0).default(0),
      to: z.coerce.number().positive().max(duration).default(duration),
      points: z.coerce.number().int().min(1).max(10000).default(1000),
    }).parse(c.req.query());
    if (from >= to) throw new HTTPException(400, { message: "Choose a waveform start before the end." });
    const flightKey = `${p.id}:${key}`;
    let pending = waveformInFlight.get(flightKey);
    if (!pending) {
      const name = `waveforms/${createHash("sha256").update(key).digest("hex")}.json`;
      pending = (async () => {
        const cached = await store.readSide<Awaited<ReturnType<typeof extractWaveform>> | null>(p.id, name, null);
        if (cached?.peaks?.length && cached.durationSec > 0) return cached;
        // Aim for 10 ms per peak. Bound memory on multi-hour recordings.
        const wave = await extractWaveform(file, Math.max(1000, Math.min(2_000_000, Math.ceil(duration * 100))));
        await store.writeSide(p.id, name, wave);
        return wave;
      })().finally(() => waveformInFlight.delete(flightKey));
      waveformInFlight.set(flightKey, pending);
    }
    const wave = await pending;
    const result = waveformWindow(wave, from, to, points);
    return c.json(c.req.query("from") === undefined && c.req.query("to") === undefined
      ? { ...wave, peaks: result.peaks } : result);
  });

  // ------------------------------------------------------------------ cutting, review, mastering
  app.post("/api/projects/:id/first-cut", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.firstCut.parse(await body(c));
    const patch = b.config && S.projectConfigPatch.parse(b.config);
    return c.json({ job: startJob(id, "first_cut", async (j) => {
      if (patch) await store.update(id, (proj) => {
        proj.config = { ...proj.config, ...(patch as Partial<ProjectConfig>) };
      });
      await W.firstCut(wf, id, j);
    }) }, 202);
  });

  app.patch("/api/projects/:id/cuts/:rangeId", async (c) => {
    const id = c.req.param("id");
    const patch = S.cutPatch.parse(await body(c));
    const updated = await store.update(id, async (proj) => {
      if (jobs.list(id).some(j => j.status === "running" || j.status === "queued"))
        throw new HTTPException(409, { message: "Wait for the current job before editing cuts." });
      const ranges = W.applyRangePatch(proj.cutRanges, c.req.param("rangeId"), patch, proj.sourceFps);
      if (!ranges.some(r => r.kept)) throw new HTTPException(400, { message: "Keep at least one range." });
      if (!proj.cutsPending) {
        await store.writeSide(id, "pending-base.json", { version: proj.activeVersionId, ranges: proj.cutRanges, locked: proj.cutLocked, joinMetrics: proj.joinMetrics });
      }
      proj.cutRanges = ranges;
      delete proj.joinMetrics;
      proj.cutsPending = true;
      proj.cutLocked = false;
    });
    await store.logDecision(id, `Range ${c.req.param("rangeId")} edited: ${JSON.stringify(patch)}`);
    return c.json({ project: updated });
  });

  app.post("/api/projects/:id/cuts/batch", async (c) => {
    const id = c.req.param("id");
    const { edits } = S.batchCutEdits.parse(await body(c));
    const updated = await store.update(id, async (proj) => {
      if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
        throw new HTTPException(409, { message: "Wait for the current job before editing cuts." });
      }
      let ranges = proj.cutRanges;
      for (const { rangeId, ...patch } of edits) {
        ranges = W.applyRangePatch(ranges, rangeId, patch, proj.sourceFps);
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
    await store.logDecision(id, `Batch edited ${edits.length} cut range(s)`);
    return c.json({ project: updated, editedCount: edits.length });
  });

  // Cut or keep any span of the source; ranges crossing its edges are split. With snap "words" each
  // edge goes to the quietest frame between the words, measured in the sound.
  app.post("/api/projects/:id/cuts/span", async (c) => {
    const id = c.req.param("id");
    const span = S.cutSpan.parse(await body(c));
    const noChange = new Error("no change");
    const before = await project(id);
    let edges = { srcStart: Math.min(span.srcStart, span.srcEnd), srcEnd: Math.max(span.srcStart, span.srcEnd) };
    let placed: PlacedEdge[] | undefined;
    let note: string | undefined;
    if (span.snap === "words" && before.words?.length && before.cutRanges.length) {
      const bounds = cutBounds(before.cutRanges);
      const res = await placeQuietEdges(wf, before, [
        spanEdgeWindow(before.words, edges.srcStart, "start", span.kept, bounds),
        spanEdgeWindow(before.words, edges.srcEnd, "end", span.kept, bounds),
      ]);
      const frame = before.sourceFps && before.sourceFps > 1 ? 1 / before.sourceFps : 0.001;
      if (res.edges[1].t - res.edges[0].t < frame - 1e-6) {
        // Both edges fell in the same gap: a frame selection there is deliberate, so it keeps its times.
        note = "Both edges fell in the same gap between words, so the span keeps your times.";
      } else {
        placed = res.edges;
        note = res.note;
        edges = { srcStart: placed[0].t, srcEnd: placed[1].t };
      }
    }
    let prior = before.cutRanges;
    let applied: ReturnType<typeof applySpanWithBounds> | undefined;
    // A kept piece the cut leaves between two cuts with no voice in it is cut too, or flagged.
    const silent = await silentPiecesFor(wf, before, { ...edges, kept: span.kept });
    let silentMerged: Array<{ srcStart: number; srcEnd: number }> = [];
    const updated = await store.update(id, async (proj) => {
      if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
        throw new HTTPException(409, { message: "Wait for the current job before editing cuts." });
      }
      if (placed && !isDeepStrictEqual(proj.words, before.words)) {
        throw new HTTPException(409, { message: "The transcript changed while the cut edges were measured. Try again." });
      }
      try {
        applied = applySpanWithBounds(proj.cutRanges, { ...edges, kept: span.kept }, proj.words, { fps: proj.sourceFps });
      } catch (e) {
        throw new HTTPException(400, { message: e instanceof Error ? e.message : String(e) });
      }
      // A selection that keeps and removes the same time as now changes nothing: no lock, no log.
      if (sameCut(applied.ranges, proj.cutRanges)) throw noChange;
      if (!proj.cutsPending) {
        await store.writeSide(id, "pending-base.json", { version: proj.activeVersionId, ranges: proj.cutRanges, locked: proj.cutLocked, joinMetrics: proj.joinMetrics });
      }
      prior = proj.cutRanges;
      const cleaned = cutSilentPieces(applied.ranges, silent, proj.words, proj.sourceFps);
      silentMerged = cleaned.merged;
      proj.cutRanges = cleaned.ranges;
      delete proj.joinMetrics;
      proj.cutsPending = true;
      proj.cutLocked = false;
    }).catch((e) => {
      if (e === noChange) return null;
      throw e;
    });
    if (!updated) {
      return c.json({ project: await store.get(id), unchanged: true, message: `Nothing changed: that span is already ${span.kept ? "kept" : "cut"}.` });
    }
    await store.logDecision(id, `Span ${applied!.srcStart.toFixed(3)}-${applied!.srcEnd.toFixed(3)}s ${span.kept ? "kept" : "cut"}`);
    const real = await measureEdgesAfterMerge(wf, updated, { srcStart: applied!.srcStart, srcEnd: applied!.srcEnd, kept: span.kept }, placed);
    const summary = cutSummary({ ...before, cutRanges: prior }, updated, { srcStart: applied!.srcStart, srcEnd: applied!.srcEnd, kept: span.kept }, {
      placed: real.placed, edges: real.edges, live: real.live, note, sliversMerged: applied!.sliversMerged, silent: { merged: silentMerged, review: silent.review },
    });
    return c.json({ project: updated, ...summary });
  });

  // Cut or keep a phrase inside a range, by its words; each edge goes to the quietest frame between
  // the words, measured in the sound, so the cut clips no word.
  app.post("/api/projects/:id/cuts/words", async (c) => {
    const id = c.req.param("id");
    const q = S.cutWords.parse(await body(c));
    const noChange = new Error("no change");
    const before = await project(id);
    if (!before.cutRanges.length) throw new HTTPException(400, { message: "This project has no cut yet. Make the first cut first." });
    let picked: ReturnType<typeof wordSpanFor>;
    try {
      if (q.keep && q.occurrenceIn === "kept") throw new Error("To put words back, count copies in the recording: leave out occurrenceIn.");
      picked = wordSpanFor(before.words ?? [], q, before.cutRanges);
    } catch (e) {
      throw new HTTPException(400, { message: e instanceof Error ? e.message : String(e) });
    }
    const kept = q.keep ?? false;
    const bounds = cutBounds(before.cutRanges);
    let { edges: placed, note } = await placeQuietEdges(wf, before, wordEdgeWindows(before.words, picked.startWord, picked.endWord, kept, bounds));
    // A cut that would leave the middle of a word it names is measured again past it; the batch does the same.
    if (!kept) {
      const again = await placeEdgesPastMiddles(wf, before, bounds, [{ ...picked, edges: [placed[0], placed[1]] }]);
      if (again.moved[0]) ({ edges: placed, note } = { edges: again.edges[0], note: again.note });
    }
    // Never save, or report as done, a span that misses the words asked for.
    const miss = wordEdgesMiss(before.words, picked.startWord, picked.endWord, [placed[0].t, placed[1].t], before.sourceFps);
    if (miss) {
      throw new HTTPException(400, { message: `Nothing changed: the measured edges do not cover "${picked.text}" (${miss}). ` +
        `Listen there and ${kept ? "keep" : "cut"} it by time with vibe_cut_span.` });
    }
    let prior = before.cutRanges;
    let applied: ReturnType<typeof applySpanWithBounds> | undefined;
    const silent = await silentPiecesFor(wf, before, { srcStart: placed[0].t, srcEnd: placed[1].t, kept });
    let silentMerged: Array<{ srcStart: number; srcEnd: number }> = [];
    let stillKept: WordTiming[] = [];
    const updated = await store.update(id, async (proj) => {
      if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
        throw new HTTPException(409, { message: "Wait for the current job before editing cuts." });
      }
      if (!isDeepStrictEqual(proj.words, before.words)) {
        throw new HTTPException(409, { message: "The transcript changed while the cut edges were measured. Try again." });
      }
      try {
        applied = applySpanWithBounds(proj.cutRanges, { srcStart: placed[0].t, srcEnd: placed[1].t, kept }, proj.words, { fps: proj.sourceFps });
      } catch (e) {
        throw new HTTPException(400, { message: e instanceof Error ? e.message : String(e) });
      }
      if (sameCut(applied.ranges, proj.cutRanges)) throw noChange;
      if (!proj.cutsPending) {
        await store.writeSide(id, "pending-base.json", { version: proj.activeVersionId, ranges: proj.cutRanges, locked: proj.cutLocked, joinMetrics: proj.joinMetrics });
      }
      prior = proj.cutRanges;
      const cleaned = cutSilentPieces(applied.ranges, silent, proj.words, proj.sourceFps);
      silentMerged = cleaned.merged;
      // A word that still counts as kept is reported, never passed off as cut.
      if (!kept) stillKept = wordsLeftByCut(cleaned.ranges, proj.words, picked.startWord, picked.endWord, "heard");
      proj.cutRanges = cleaned.ranges;
      delete proj.joinMetrics;
      proj.cutsPending = true;
      proj.cutLocked = false;
    }).catch((e) => {
      if (e === noChange) return null;
      throw e;
    });
    if (!updated) {
      return c.json({
        project: await store.get(id),
        span: picked,
        unchanged: true,
        message: `Nothing changed: "${picked.text}" is already ${kept ? "kept" : "cut"}.`,
      });
    }
    await store.logDecision(id, `Words ${picked.startWord}-${picked.endWord} "${picked.text.slice(0, 60)}" ${kept ? "kept" : "cut"}`);
    const real = await measureEdgesAfterMerge(wf, updated, { srcStart: applied!.srcStart, srcEnd: applied!.srcEnd, kept }, placed);
    const summary = cutSummary({ ...before, cutRanges: prior }, updated, { srcStart: applied!.srcStart, srcEnd: applied!.srcEnd, kept }, {
      placed: real.placed, edges: real.edges, live: real.live, note, text: picked.text, sliversMerged: applied!.sliversMerged, silent: { merged: silentMerged, review: silent.review },
      stillKept,
    });
    return c.json({
      project: updated,
      ...summary,
      // cutSec: where the span began in the cut before this edit (null when none of it was in the cut).
      span: { startWord: picked.startWord, endWord: picked.endWord, text: picked.text, ...summary.span,
        cutSec: cutTimeOf(prior, { srcStart: applied!.srcStart, srcEnd: applied!.srcEnd }) },
    });
  });

  app.post("/api/projects/:id/takes/:groupId/select", async (c) => {
    const id = c.req.param("id");
    const groupId = c.req.param("groupId");
    const { takeIndex } = S.selectTakeBody.parse(await body(c));
    const updated = await store.update(id, async (proj) => {
      if (jobs.list(id).some((j) => j.status === "running" || j.status === "queued")) {
        throw new HTTPException(409, { message: "Wait for the current job before swapping takes." });
      }
      const next = W.selectTakeInState(proj, groupId, takeIndex);
      if (!proj.cutsPending) {
        await store.writeSide(id, "pending-base.json", { version: proj.activeVersionId, ranges: proj.cutRanges, locked: proj.cutLocked, joinMetrics: proj.joinMetrics });
      }
      proj.cutRanges = next.cutRanges;
      proj.takeGroups = next.takeGroups;
      delete proj.joinMetrics;
      proj.cutsPending = true;
      proj.cutLocked = false;
    });
    await store.logDecision(id, `Take group ${groupId}: selected take ${takeIndex}`);
    return c.json({ project: updated });
  });

  app.post("/api/projects/:id/audit-joins", async (c) => {
    S.noArgs.parse(await body(c));
    return c.json(await W.auditJoins(wf, c.req.param("id"), c.req.raw.signal));
  });

  app.post("/api/projects/:id/check-repeats", async (c) => {
    const b = S.checkRepeats.parse(await body(c));
    return c.json(await W.checkRepeats(wf, c.req.param("id"), b.minSilence, b.minClip, c.req.raw.signal));
  });

  app.post("/api/projects/:id/reset-cuts", async (c) => {
    S.noArgs.parse(await body(c));
    const id = c.req.param("id");
    const project = await store.update(id, async (p) => {
      const base = await store.readSide<{ version: string; ranges: typeof p.cutRanges; locked: boolean; joinMetrics?: typeof p.joinMetrics } | null>(id, "pending-base.json", null);
      if (!p.cutsPending || !base || base.version !== p.activeVersionId || jobs.list(id).some(j => j.status === "running" || j.status === "queued"))
        throw new HTTPException(409, { message: "No pending edits available to reset." });
      p.cutRanges = base.ranges;
      p.cutLocked = base.locked;
      if (base.joinMetrics !== undefined) p.joinMetrics = base.joinMetrics;
      else delete p.joinMetrics;
      p.cutsPending = false;
    });
    return c.json({ project });
  });

  app.post("/api/projects/:id/apply-cut-feedback", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.cutFeedback.parse(await body(c));
    return c.json({ job: startJob(id, "apply_cut_feedback", (j) => W.applyCutFeedback(wf, id, j, b)) }, 202);
  });

  app.post("/api/projects/:id/lock-cut", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.lockCut.parse(await body(c));
    return c.json({ job: startJob(id, "master_audio_color", (j) => W.lockCut(wf, id, j, b)) }, 202);
  });

  // ------------------------------------------------------------------ notes and versions
  app.patch("/api/projects/:id/preferences/context", async c => {
    const { assignNoteId, ...patch } = contextPatch.parse(await body(c));
    const saved = await store.update(c.req.param("id"), (p: PreferenceProject) => {
      if (assignNoteId) {
        const note: LocalNote | undefined = p.notes.find(n => n.id === assignNoteId);
        const clientId = patch.clientId;
        const current = p.preferenceContext?.clientId;
        if (!clientId || (current && current !== clientId) || !note?.localSource ||
            !localNote(note, note.localSource) || (note.localSource.clientId && note.localSource.clientId !== clientId) ||
            (!note.localSource.clientId && (note.promotedToRule || note.resolvedInVersion))) {
          throw new HTTPException(409, { message: "Only an open, unassigned local creator note can be assigned to this client." });
        }
        note.localSource.clientId = clientId;
      }
      const next = { ...p.preferenceContext, ...patch };
      p.preferenceContext = { clientId: next.clientId ?? undefined, channelId: next.channelId ?? undefined,
        format: next.format ?? undefined, styleId: next.styleId ?? undefined };
    });
    const p = await store.preferences.effective(saved);
    return c.json({ context: context(p), rules: p.rules, learningReview: await learningReview(store, p) });
  });

  app.patch("/api/projects/:id/preferences/rules/:ruleId", async c => {
    const id = c.req.param("id");
    const change = ruleChange.parse(await body(c));
    await store.withProjectLock(id, p => store.preferences.manage(p, c.req.param("ruleId"), change));
    const p = await project(id);
    return c.json({ rules: p.rules, learningReview: await learningReview(store, p) });
  });

  app.post("/api/projects/:id/preferences/approve", async c => {
    const id = c.req.param("id");
    const { versionId } = z.strictObject({ versionId: z.string().min(1) }).parse(await body(c));
    const review = await approveReview(store, id, versionId);
    return c.json({ review, learningReview: await learningReview(store, await project(id)) });
  });

  app.get("/api/projects/:id/notes", async (c) => c.json({ notes: (await project(c.req.param("id"))).notes }));

  app.post("/api/projects/:id/notes/import", bodyLimit({ maxSize: 128 * 1024 * 1024 }), async c =>
    c.json(await importFeedback(store, c.req.param("id"), await body(c))));
  app.get("/api/projects/:id/notes/export", async c => {
    const mix = z.tuple([z.string().trim().min(1)]).optional().parse(c.req.queries("mixId"));
    return c.json(await exportNotes(store, await project(c.req.param("id")), mix?.[0]));
  });

  app.post("/api/projects/:id/notes", async (c) => {
    const id = c.req.param("id");
    const { annotatedPngDataUrl, ...note } = S.createNote.extend({ oneOff: z.boolean().optional() }).parse(await body(c));
    checkProjectTimes(await project(id), {
      versionId: note.versionId === "v0" ? "source" : note.versionId, startSec: note.timestampSec, endSec: note.endTimestampSec, atSec: note.markedAtSec,
    });
    const saved = await store.addNote(id, note, annotatedPngDataUrl);
    return c.json({ note: saved }, 201);
  });

  app.patch("/api/projects/:id/notes/:noteId", async (c) => {
    const id = c.req.param("id");
    const noteId = c.req.param("noteId");
    const patch = S.patchNote.extend({ rule: ruleText.optional(), scope: scopeSchema.optional() }).parse(await body(c));
    if (patch.promotedToRule) {
      if (patch.resolvedInVersion !== undefined) throw new Error("Resolve the note separately before promoting it.");
      // Older Studio builds send the proposed rule in a combined text field.
      const wording = patch.rule ?? patch.text?.split("\nPermanent rule: ").at(-1);
      const updated = await store.promoteRule(id, wording, noteId, patch.scope);
      return c.json({ note: updated.notes.find(n => n.id === noteId), project: updated });
    }
    if (patch.rule || patch.scope) throw new Error("Set promotedToRule to save a rule.");
    if (patch.promotedToRule === false) throw new Error("Deactivate the saved rule with vibe_manage_rule.");
    const updated = await store.update(id, async (proj) => {
      const n: LocalNote | undefined = proj.notes.find(x => x.id === noteId);
      if (!n) throw new NotFoundError(`note ${noteId} not found`);
      if (patch.resolvedInVersion && !["source", "v0"].includes(patch.resolvedInVersion) &&
          !proj.versions.some(v => v.id === patch.resolvedInVersion)) throw new NotFoundError("Resolution version not found.");
      if (n.resolvedInVersion && (patch.text !== undefined ||
          (patch.resolvedInVersion !== undefined && patch.resolvedInVersion !== n.resolvedInVersion))) {
        await discardEvidence(store, id, noteId);
      }
      if (patch.text !== undefined) {
        n.text = patch.text;
        delete n.checkedInVersion;
      }
      if (patch.resolvedInVersion !== undefined) {
        n.resolvedInVersion = patch.resolvedInVersion;
        n.checkedInVersion = patch.resolvedInVersion;
      }
    });
    const review = patch.resolvedInVersion
      ? await recordEditReview(store, id, updated.activeVersionId ?? "source", "resolved") : undefined;
    const p = await store.preferences.effective(updated);
    return c.json({ note: p.notes.find(n => n.id === noteId), project: p, review,
      learningReview: review ? await learningReview(store, p) : undefined });
  });

  app.delete("/api/projects/:id/notes/:noteId", async (c) => {
    const id = c.req.param("id");
    const noteId = c.req.param("noteId");
    const p = await project(id);
    const n = p.notes.find((x) => x.id === noteId);
    if (!n) throw new HTTPException(404, { message: `note ${noteId} not found` });
    await store.update(id, async (proj) => {
      if (n.resolvedInVersion) await discardEvidence(store, id, noteId);
      proj.notes = proj.notes.filter((x) => x.id !== noteId);
    });
    if (n.annotatedFramePath) await fs.rm(n.annotatedFramePath, { force: true });
    await store.logDecision(id, `Note ${noteId} deleted`);
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/versions/:versionId/restore", async (c) => {
    S.noArgs.parse(await body(c));
    await project(c.req.param("id"));
    return c.json({ project: await store.restore(c.req.param("id"), c.req.param("versionId")) });
  });

  // ------------------------------------------------------------------ motion library, style lab, SFX
  app.get("/api/library/templates", async (c) => c.json({ templates: await library.templates() }));

  app.patch("/api/library/templates/:id", async (c) => {
    const b = S.curation.parse(await body(c));
    const t = await library.curate(c.req.param("id"), { curation: b.curation, note: b.note });
    if (!t) throw new HTTPException(404, { message: "template not found" });
    return c.json({ template: t });
  });

  app.get("/api/library/styles", async (c) => c.json({ styles: await library.styles() }));

  app.post("/api/library/styles", async (c) => {
    const style = S.styleTokens.parse(await body(c));
    const saved = await library.saveStyle(style);
    return c.json({ style: saved.style }, 201);
  });

  app.get("/api/library/styles/:id/export-skill", async (c) => {
    const res = await library.exportSkill(c.req.param("id"));
    if (!res) throw new HTTPException(404, { message: "style not found" });
    return c.json(res);
  });

  app.post("/api/projects/:id/plan-beats", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.planBeats.parse(await body(c));
    return c.json({ job: startJob(id, "plan_beats", (j) => W.planBeats(wf, id, j, b)) }, 202);
  });

  app.patch("/api/projects/:id/beats/:beatId", async (c) => {
    const id = c.req.param("id");
    const p = await project(id);
    const patch = S.motionBeatPatch.parse(await body(c));
    if (!p.beats.some((b) => b.id === c.req.param("beatId"))) throw new HTTPException(404, { message: "beat not found" });
    const updated = await store.update(id, (proj) => {
      Object.assign(proj.beats.find((b) => b.id === c.req.param("beatId"))!, patch);
    });
    return c.json({ project: updated });
  });

  app.post("/api/projects/:id/render-motion", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.renderMotion.parse(await body(c));
    return c.json({ job: startJob(id, "render_motion", (j) => W.renderMotion(wf, id, j, b)) }, 202);
  });

  // ------------------------------------------------------------------ v2 Pro Editing Suite routes (color, audio, inspection, ops, 3D)
  app.post("/api/projects/:id/color/analyze", async (c) => {
    const opts = S.colorAnalyzeBody.parse(await body(c));
    if (opts.atSec !== undefined) {
      if (opts.sourcePath) checkTimes(opts, (await probeMedia(opts.sourcePath)).durationSec);
      else checkProjectTimes(await project(c.req.param("id")), opts);
    }
    return c.json(await W.analyzeColor(wf, c.req.param("id"), opts));
  });

  app.post("/api/projects/:id/color/match", async (c) => {
    const opts = S.colorMatchBody.parse(await body(c));
    checkProjectTimes(await project(c.req.param("id")), { atSec: opts.atSec, versionId: opts.versionId });
    if (opts.refAtSec !== undefined) checkTimes({ refAtSec: opts.refAtSec }, (await probeMedia(opts.referencePath)).durationSec);
    return c.json(await W.matchColor(wf, c.req.param("id"), opts));
  });

  app.post("/api/projects/:id/color/create-lut", async (c) => {
    const opts = S.createLutBody.parse(await body(c));
    return c.json(await W.createLut(wf, c.req.param("id"), opts), 201);
  });

  app.post("/api/projects/:id/color/grade", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.applyGradeBody.parse(await body(c));
    return c.json({ job: startJob(id, "color_op", (j) => W.applyGrade(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/audio/loudness", async (c) => {
    const b = S.versionBody.parse(await body(c));
    return c.json(await W.analyzeLoudness(wf, c.req.param("id"), b.versionId));
  });

  app.post("/api/projects/:id/audio/sync", async (c) => {
    const { secondaryPath, referencePath } = S.audioSyncBody.parse(await body(c));
    return c.json(await W.syncAudio(wf, c.req.param("id"), secondaryPath, referencePath));
  });

  app.post("/api/projects/:id/audio/duck", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.duckMusicBody.parse(await body(c));
    return c.json({ job: startJob(id, "audio_op", (j) => W.duckMusic(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/audio/beats", async (c) => {
    const opts = S.audioBeatsBody.parse(await body(c));
    return c.json(await W.detectBeats(wf, c.req.param("id"), opts));
  });

  app.post("/api/projects/:id/audio/clip", async (c) => {
    const opts = S.audioClipBody.parse(await body(c));
    checkProjectTimes(await project(c.req.param("id")), opts);
    return c.json(await W.extractAudioClip(wf, c.req.param("id"), opts));
  });

  app.post("/api/projects/:id/inspect/sheet", async (c) => {
    const opts = S.inspectSheetBody.parse(await body(c));
    return c.json(await W.contactSheet(wf, c.req.param("id"), opts, c.req.raw.signal));
  });

  app.post("/api/projects/:id/inspect/frame", async (c) => {
    const opts = S.inspectFrameBody.parse(await body(c));
    return c.json(await W.extractFrame(wf, c.req.param("id"), opts, c.req.raw.signal));
  });

  app.post("/api/projects/:id/inspect/sound-picture", async (c) => {
    const opts = S.inspectSoundPictureBody.parse(await body(c));
    return c.json(await W.soundPicture(wf, c.req.param("id"), opts, c.req.raw.signal));
  });

  app.post("/api/projects/:id/inspect/faces", async (c) => {
    const b = S.facesBody.parse(await body(c));
    checkProjectTimes(await project(c.req.param("id")), b);
    return c.json(await W.detectFaces(wf, c.req.param("id"), b.atSec, b.versionId, c.req.raw.signal));
  });

  app.post("/api/projects/:id/inspect/screen-activity", async (c) => {
    const b = S.activityBody.parse(await body(c));
    checkProjectTimes(await project(c.req.param("id")), b);
    return c.json(await W.detectScreenActivity(wf, c.req.param("id"), b, c.req.raw.signal));
  });

  app.post("/api/projects/:id/inspect/lip-sync", async (c) => {
    const b = S.versionBody.parse(await body(c));
    return c.json(await W.checkLipSync(wf, c.req.param("id"), b.versionId, c.req.raw.signal));
  });

  app.post("/api/projects/:id/qa", async (c) => {
    const b = S.versionBody.parse(await body(c));
    return c.json({ qa: await W.runQa(wf, c.req.param("id"), b.versionId, c.req.raw.signal) });
  });

  app.post("/api/projects/:id/ops/punch-in", async (c) => {
    const id = c.req.param("id");
    const opts = S.punchInBody.parse(await body(c));
    checkProjectTimes(await project(id), opts);
    return c.json({ job: startJob(id, "video_op", (j) => W.reframePunchIn(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/ops/pip", async (c) => {
    const id = c.req.param("id");
    const opts = S.pipBody.parse(await body(c));
    checkProjectTimes(await project(id), opts);
    return c.json({ job: startJob(id, "video_op", (j) => W.composePip(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/ops/transition", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.transitionBody.parse(await body(c));
    return c.json({ job: startJob(id, "video_op", (j) => W.applyTransition(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/ops/speed-ramp", async (c) => {
    const id = c.req.param("id");
    const opts = S.speedRampBody.parse(await body(c));
    checkProjectTimes(await project(id), opts);
    return c.json({ job: startJob(id, "video_op", (j) => W.speedRamp(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/ops/split-edit", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.splitEditBody.parse(await body(c));
    return c.json({ job: startJob(id, "video_op", (j) => W.splitEdit(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/ops/multicam", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.multicamBody.parse(await body(c));
    return c.json({ job: startJob(id, "video_op", (j) => W.multicamSwitch(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/ops/captions", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.burnCaptionsBody.parse(await body(c));
    return c.json({ job: startJob(id, "video_op", (j) => W.burnCaptions(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/ops/clips", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.extractClipsBody.parse(await body(c));
    return c.json({ job: startJob(id, "video_op", (j) => W.extractClips(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/render-html", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.renderHtmlGraphicBody.parse(await body(c));
    return c.json({ job: startJob(id, "render_motion", (j) => W.renderHtmlGraphic(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/render-blender", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const opts = S.renderBlenderBody.parse(await body(c));
    return c.json({ job: startJob(id, "render_motion", (j) => W.renderBlenderScene(wf, id, j, opts)) }, 202);
  });

  app.post("/api/projects/:id/apply-motion-feedback", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const b = S.motionFeedback.parse(await body(c));
    return c.json({ job: startJob(id, "agent_run", (j) => W.applyMotionFeedback(wf, id, j, { ...b, noteIds: b.noteIds ?? [] })) }, 202);
  });

  app.get("/api/library/kits/:styleId", async (c) => {
    const style = await library.getStyle(c.req.param("styleId"));
    if (!style) throw new HTTPException(404, { message: "style not found" });
    const templates = await library.templates();
    const templateCuration: Record<string, { curation?: "keep" | "cut" | "unmarked"; note?: string }> = {};
    for (const t of templates) {
      if ((t.curation && t.curation !== "unmarked") || t.note) {
        templateCuration[t.id] = { curation: t.curation, note: t.note };
      }
    }
    const projectId = c.req.query("projectId");
    const p = projectId ? await store.get(projectId) : null;
    // A shareable style kit may contain the project's own rules, never inherited defaults.
    const rules = p ? p.rules.filter(r => "sourceProjectId" in r && r.sourceProjectId === p.id).map(r => r.rule) : [];
    return c.json({
      kit: {
        format: "vibe-kit",
        version: VERSION,
        exportedAt: new Date().toISOString(),
        style,
        templateCuration,
        rules,
      },
    });
  });

  app.post("/api/library/kits/import", async (c) => {
    const kit = S.vibeKitImport.parse(await body(c));
    const { style, folderPath } = await library.saveStyle(kit.style);
    let curatedCount = 0;
    if (kit.templateCuration) {
      for (const [tid, patch] of Object.entries(kit.templateCuration)) {
        const res = await library.curate(tid, patch);
        if (res) curatedCount++;
      }
    }
    return c.json({ style, folderPath, curatedCount, rulesCount: kit.rules?.length ?? 0 }, 201);
  });

  app.get("/api/library/sfx", async (c) => {
    const sounds = await ensureSfx(paths.sfxDir);
    const approvals = await readJson<Record<string, "yes" | "maybe" | "no">>(path.join(paths.sfxDir, "approvals.json"), {});
    return c.json({
      sounds: sounds.map((s) => ({ id: s.id, name: s.name, category: s.category, durationSec: s.durationSec, path: s.filePath, filePath: s.filePath, url: `/api/library/sfx/${s.id}.wav`, approved: approvals[s.id] })),
    });
  });

  app.get("/api/library/sfx/:file", async (c) => {
    await ensureSfx(paths.sfxDir);
    const file = await safeJoinReal(paths.sfxDir, c.req.param("file"));
    if (!file || !file.endsWith(".wav")) throw new HTTPException(404, { message: "not found" });
    return serveFile(file, c.req.header("range"));
  });

  app.patch("/api/library/sfx/:id", async (c) => {
    const sfxId = c.req.param("id");
    if (!/^[\w-]+$/.test(sfxId) || sfxId === "__proto__" || sfxId === "constructor" || sfxId === "prototype") {
      throw new HTTPException(400, { message: "bad sfx id" });
    }
    const b = S.approval.parse(await body(c));
    if (!b.approved || !["yes", "maybe", "no"].includes(b.approved)) throw new HTTPException(400, { message: "approved must be yes, maybe or no" });
    const file = path.join(paths.sfxDir, "approvals.json");
    const approvals = await readJson<Record<string, string>>(file, {});
    approvals[sfxId] = b.approved;
    await fs.mkdir(paths.sfxDir, { recursive: true });
    await fs.writeFile(file, JSON.stringify(approvals, null, 2));
    return c.json({ ok: true });
  });

  const exportRequest = S.exportBody.safeExtend({ source: S.exportSource.optional() })
    .refine(b => !b.source || !b.mixIds, "Omit source when exporting mixes.")
    .refine(b => !b.source || !b.mixId, "Choose either mixId or source for MP4.")
    .refine(b => !b.source || b.format === "mp4", "Choose MP4 to select the active version or the plan.");
  app.post("/api/projects/:id/export", async (c) => {
    const id = c.req.param("id");
    await project(id);
    const { format, mixIds, ...options } = exportRequest.parse(await body(c));
    if (mixIds) return c.json({ job: startJob(id, "export_nle", j => exportMixes(wf, id, j, mixIds, options)) }, 202);
    return c.json({ job: startJob(id, "export_nle", async (j) => void (await W.exportDeliverable(wf, id, j, format, options))) }, 202);
  });

  app.get("/api/projects/:id/exports", async (c) => {
    const p = await project(c.req.param("id"));
    const root = path.join(store.dir(p.id), "exports");
    if (!existsSync(root) || !(await fs.lstat(root)).isDirectory()) return c.json({ exports: [] });
    const items: Array<{ name: string; sizeBytes: number; format: string; createdAt: string; url: string; filePath: string }> = [];
    const scan = async (dir: string, prefix: string) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.name.startsWith(".")) continue;
        if (entry.isDirectory()) {
          await scan(full, rel);
        } else if (entry.isFile()) {
          const stat = await W.inspectDeliverable(full);
          if (!stat) continue;
          const ext = path.extname(entry.name).toLowerCase().replace(/^\./, "") || "file";
          const urlPath = rel.split("/").map(encodeURIComponent).join("/");
          items.push({
            name: rel,
            sizeBytes: stat.size,
            format: ext,
            createdAt: stat.mtime.toISOString(),
            url: `/api/projects/${p.id}/exports/${urlPath}`,
            filePath: full,
          });
        }
      }
    };
    await scan(root, "");
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return c.json({ exports: items });
  });

  app.get("/api/projects/:id/exports/*", async (c) => {
    const p = await project(c.req.param("id"));
    const prefix = `/api/projects/${p.id}/exports/`;
    const rest = c.req.path.slice(c.req.path.indexOf(prefix) + prefix.length);
    const root = path.join(store.dir(p.id), "exports");
    if (!existsSync(root) || !(await fs.lstat(root)).isDirectory()) throw new HTTPException(404);
    const file = await safeJoinReal(root, rest);
    if (!file || path.relative(await fs.realpath(root), file).split(path.sep).some((part) => part.startsWith(".")) ||
        !await W.inspectDeliverable(file)) {
      throw new HTTPException(403, { message: "Not an exported file" });
    }
    const safeName = path.basename(file).replace(/["\r\n]/g, "");
    return serveFile(file, c.req.header("range"), {
      "Content-Disposition": `attachment; filename="${safeName}"`,
    });
  });

  // ------------------------------------------------------------------ jobs (setup routes live in routes-setup.ts)
  /** Every job this server holds, by id. `?active=1` keeps queued and running ones (checked before a desktop restart). */
  app.get("/api/jobs", (c) => {
    const active = c.req.query("active") === "1";
    const list = jobs.list(c.req.query("projectId") || undefined)
      .filter((j) => !active || j.status === "running" || j.status === "queued")
      .map((j) => ({ ...j, logs: j.logs.slice(-20) }));
    return c.json({ jobs: list });
  });

  app.get("/api/jobs/:jobId", (c) => {
    const job = jobs.get(c.req.param("jobId"));
    if (!job) throw new HTTPException(404, { message: "job not found" });
    return c.json({ job });
  });

  app.post("/api/jobs/:jobId/cancel", async (c) => {
    S.noArgs.parse(await body(c));
    const job = jobs.cancel(c.req.param("jobId"));
    if (!job) throw new HTTPException(404, { message: "job not found" });
    return c.json({ job: await jobs.wait(job.id) });
  });

  // ------------------------------------------------------------------ static Studio + library
  // Feature modules register their routes here (see extensions.ts).
  registerExtensionRoutes(app, { ctx, wf, project, body, startJob });

  app.get("/library/*", async (c) => {
    const rel = c.req.path.slice("/library/".length);
    // Template previews run in a sandbox with no origin of their own; these public library
    // files carry an open CORS header so the sandboxed page can still read them.
    const open = (res: Response) => {
      res.headers.set("Access-Control-Allow-Origin", "*");
      return res;
    };
    const file = await safeJoinReal(paths.libraryDir, rel);
    if (!file) throw new HTTPException(403, { message: "forbidden" });
    return open(await serveFile(file, c.req.header("range")));
  });

  app.get("/", (c) => c.json({ name: "Vibe Edit", version: VERSION, health: "/api/health" }));
  app.get("*", () => { throw new HTTPException(404, { message: "no such endpoint" }); });

  return app;
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}
