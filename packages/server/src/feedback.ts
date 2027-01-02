import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  importSummary, keptRangeForWord, parseNotesFile, placeNote, quoteSpans, type FeedbackNote, type Mix, type NoteMedia,
  type ParsedNote, type ProjectState, type RenderPiece as Piece, type VersionRecord,
} from "@vibe-edit/shared";
import { feedbackKey, previousImports } from "./feedbackIdentity.js";
import { runEngine } from "./engine.js";
import { NotFoundError } from "./errors.js";
import { Library } from "./library.js";
import { probeMedia, safeJoinReal } from "./media.js";
import { assertEditCurrent, sha256File, type ProjectStore, type StoredVersion } from "./store.js";
import { masterGap, planDoc } from "./wf-plan.js";
import { EXPORT_HOOKS, type ExportHook } from "./workflows.js";

function active(p: ProjectState) {
  const v = p.versions.find(v => v.id === p.activeVersionId);
  if (!v) throw new Error("Make the first cut first. Notes attach to a version.");
  return v;
}

function media(p: ProjectState, v: VersionRecord) {
  return { kind: "video" as const, name: `${p.name}-${v.id}.mp4`, label: v.id, durationSec: v.durationSec, fps: v.fps, width: v.width, height: v.height };
}

// A range stops before the join. A point at the same time refers to the incoming frame.
function cutSource(cuts: NonNullable<VersionRecord["cutMap"]>["removedSpans"], t: number, end = false) {
  return t + cuts.reduce((sum, cut) => sum + ((end ? t > cut.outputSec : t >= cut.outputSec) ? cut.removedSec : 0), 0);
}

function timeline(p: ProjectState, v: StoredVersion) {
  const cuts = v.cutMap?.removedSpans ?? [];
  const kept: { srcStart: number; srcEnd: number }[] = [];
  let srcStart = 0;
  for (const cut of cuts) {
    if (cut.atOriginalSec > srcStart) kept.push({ srcStart, srcEnd: cut.atOriginalSec });
    srcStart = cut.atOriginalSec + cut.removedSec;
  }
  kept.push({ srcStart, srcEnd: p.sourceDurationSec });
  const words = p.words.filter(w => keptRangeForWord(kept, w));
  const toOutput = (s: number) => s - cuts.reduce((sum, c) => sum + Math.max(0, Math.min(c.removedSec, s - c.atOriginalSec)), 0);
  const toSource = (s: number, end = false) => cutSource(cuts, s, end);
  const cutDurationSec = toOutput(p.sourceDurationSec);
  const plainCut = !v.renderedPlan && v.stage !== "final" &&
    Math.abs(cutDurationSec - v.durationSec) <= Math.max(0.05, 1 / v.fps);
  // Compare on the cut map's microsecond clock, including sums of adjacent cut lengths.
  const keptAt = (t: number, end = false) => kept.some(k => end
    ? seconds(k.srcStart) < seconds(t) && seconds(t) <= seconds(k.srcEnd)
    : seconds(k.srcStart) <= seconds(t) && seconds(t) < seconds(k.srcEnd));
  return { words, toOutput, toSource, durationSec: v.durationSec, cutDurationSec, plainCut, keptAt };
}

function reviewedMix(p: ProjectState, name?: string) {
  if (!name) return;
  for (const mix of p.mixes ?? []) {
    for (const render of [mix.lastRender, mix.lastFinal]) {
      if (!render || render.partial) continue;
      const file = path.basename(render.path);
      if (name === file || name === render.downloadName || name.endsWith("-" + file)) return { mix, render };
    }
  }
}

function onCut(render: NonNullable<Mix["lastRender"]>, v: VersionRecord) {
  return render.versionId ? render.versionId === v.id : Date.parse(render.renderedAt) >= Date.parse(v.createdAt);
}

const seconds = (s: number) => Math.round(s * 1e6) / 1e6;

function mappedFrame(frame: number | undefined, before: number, after: number, oldFps?: number, fps?: number) {
  if (frame !== undefined && oldFps === fps && Math.abs(after - before) < 1e-9) return frame;
  if (!fps) return undefined;
  // Cut maps store microseconds. Frame 103 at 30 fps can arrive as 3.433333.
  const nearest = Math.round(after * fps);
  if (Math.abs(after - seconds(nearest / fps)) < 1e-9) return nearest;
  return Math.floor(after * fps + 1e-7);
}

type Clock = ReturnType<typeof timeline>;
type Render = NonNullable<Mix["lastRender"]>;

/** Source seconds into a piece to output seconds. Keep in step with Piece.elapsed in engine/compose.py. */
function elapsed(p: Piece, t: number) {
  if (!p.rampSec) return t / p.speed;
  const length = p.srcEnd - p.srcStart;
  const u = Math.min(1, Math.max(0, Math.min(t, length - t) / p.rampSec));
  const edge = p.rampSec * (u - u ** 3 * (1 - u / 2));
  return t / p.speed + (1 - 1 / p.speed) * (t <= length / 2 ? edge : p.rampSec - edge);
}

/** The inverse, as in Piece.source_elapsed. */
function sourceElapsed(p: Piece, t: number) {
  if (!p.rampSec) return t * p.speed;
  let lo = 0;
  let hi = p.srcEnd - p.srcStart;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (elapsed(p, mid) < t) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function changesTiming(mix: Mix, render: Render) {
  if (!render.edits) return false;
  const edits = mix.plan.edits.filter(e => render.editsAt ? Object.hasOwn(render.editsAt, e.id)
    : e.status === "kept" || (e.status === "proposed" && render.includeProposed));
  return edits.length < render.edits || edits.some(e => ["speed", "move", "transition"].includes(e.kind));
}

/** A mix shares the version ID even when its picture plays at a different speed. */
function noteSource(old: Clock, current: Clock, match: { mix: Mix; render: Render } | undefined, duration: number | undefined,
                    { atSec, endSec, markedAtSec, quote }: Pick<ParsedNote, "atSec" | "endSec" | "markedAtSec" | "quote">) {
  const timeline = match?.render.timeline;
  if (timeline?.pieces?.length) {
    const { pieces, fps } = timeline;
    if (fps && duration !== undefined && Math.abs(duration - pieces.at(-1)!.outEnd) > Math.max(0.05, 1 / fps))
      return;
    const source = (s: number, end = false) => {
      // Restore only exact serialized frame times before a speed change magnifies rounding.
      if (fps) {
        const grid = Math.round(s * fps) / fps;
        if (s === seconds(grid)) s = grid;
      }
      const hits = pieces.filter(p => end ? p.outStart < s && s <= p.outEnd : p.outStart <= s && s < p.outEnd);
      if (hits.length !== 1) return;
      const p = hits[0];
      // The rendered length is rounded to whole frames. Use the actual cut at either edge.
      if (s === p.outStart) return p.srcStart;
      if (s === p.outEnd) return p.srcEnd;
      const src = Math.min(p.srcEnd, p.srcStart + sourceElapsed(p, s - p.outStart));
      // Remove bisection noise at an exact trim without rounding arbitrary subframe marks.
      return Math.abs(src - seconds(src)) < 1e-9 ? seconds(src) : src;
    };
    // A cut map collapses removed time onto a join. Never put a missing mark on its neighbour.
    if (!current.plainCut) return;
    const place = (s: number, end = false) => {
      const src = source(s, end);
      if (src === undefined || !current.keptAt(src, end)) return;
      const t = current.toOutput(src);
      if (end ? seconds(t) <= seconds(current.durationSec) : seconds(t) < seconds(current.durationSec)) return t;
    };
    const start = place(atSec);
    if (start === undefined || (markedAtSec !== undefined && place(markedAtSec) === undefined)) return;
    if (endSec !== undefined) {
      const stop = place(endSec, true);
      if (stop === undefined || seconds(stop) <= seconds(start)) return;
    }
    return { toSource: (s: number, end = false) => source(s, end)!, byQuote: false };
  } else if ((duration === undefined || Math.abs(duration - old.durationSec) <= 0.05
    || (!match && Math.abs(duration - old.cutDurationSec) <= 0.05))
    && (!match || !changesTiming(match.mix, match.render))) {
    return { toSource: old.toSource, byQuote: false };
  }
  // A quote can locate one point, but cannot tell us how a range was stretched.
  if (!quote || endSec !== undefined || (markedAtSec !== undefined && markedAtSec !== atSec)) return;
  const before = quoteSpans(old.words, quote);
  const after = quoteSpans(current.words, quote);
  if (before.length === 1 && after.length === 1 && before[0].start === after[0].start)
    return { toSource: () => after[0].start, byQuote: true };
}

// Leave project.json, its backup and updatedAt intact when the locked update has nothing to save.
class UnchangedImport {
  constructor(readonly project: ProjectState) {}
}

export async function importFeedback(store: ProjectStore, id: string, doc: unknown) {
  const parsed = parseNotesFile(doc);
  const counts = { added: 0, duplicates: 0, byQuote: 0, outOfRange: 0, skipped: parsed.skipped, resolved: parsed.resolved };
  const otherCut: typeof parsed.notes = [];
  const warnings: string[] = [];
  const project = await store.update(id, async p => {
    const v = active(p);
    const names = new Set([media(p, v).name, path.basename(v.videoPath), v.title]);
    const matches = (name?: string) => names.has(name ?? "") || !!reviewedMix(p, name);
    const compared = matches(parsed.compare?.name) && !matches(parsed.mediaName);
    const details = compared ? parsed.compare : parsed.media;
    const name = compared ? parsed.compare?.name : parsed.mediaName;
    const duration = compared ? parsed.compare?.durationSec : parsed.durationSec;
    const match = reviewedMix(p, name);
    // Older files put the video name and duration outside the media object.
    const reviewedMedia: NoteMedia | undefined = match ? { kind: "video", ...details, name, durationSec: duration } : details;
    const sameMix = !!match && onCut(match.render, v);
    const prior = p.versions.find(x => x.id !== v.id && (x.id === match?.render.versionId || name === media(p, x).name));
    const previous = prior && timeline(p, prior);
    const differentName = !!name && !matches(name);
    const differentLength = !sameMix && duration !== undefined && Math.abs(duration - v.durationSec) > 0.05;
    const hasIdentity = !!name || duration !== undefined;
    if (differentName) warnings.push(`These notes name ${name}. The open cut is ${media(p, v).name}.`);
    if (differentLength)
      warnings.push(`The notes cover ${duration}s. This cut lasts ${v.durationSec}s.`);
    const clock = timeline(p, v);
    const ids = new Set(p.notes.map(n => n.id));
    const keys = new Set(p.notes.map(n => n.importKey));
    const recognize = previousImports(store, p);
    const warned = new Set<string>();
    let upgraded = false;
    for (const n of parsed.notes) {
      // Never clamp notes from a different clock to this video's last frame.
      if (compared ? n.sourceCut !== name : n.sourceCut && n.sourceCut !== parsed.mediaName) {
        otherCut.push({ ...n, sourceCut: n.sourceCut ?? parsed.mediaName });
        continue;
      }
      const importKey = feedbackKey(parsed, n);
      if (n.frameImage && !n.frameImage.startsWith("data:") && !warned.has(importKey)) {
        warned.add(importKey);
        warnings.push(`Frame image ${n.frameImage} for ${n.id} was not included. To include it, import the notes file by path from the folder that holds the image.`);
      }
      if (keys.has(importKey)) {
        counts.duplicates++;
        continue;
      }
      const source = previous && noteSource(previous, clock, match, duration, n);
      if (previous && !source) {
        otherCut.push({ ...n, sourceCut: name });
        warnings.push(`Could not place ${n.id} from ${name}. Check the mark on that video.`);
        continue;
      }
      // A mix can end later than its master, and the notes need not include a duration.
      const at = sameMix ? { atSec: n.atSec, endSec: n.endSec, markedAtSec: n.markedAtSec, how: "time" } : placeNote(n, {
        ...clock, previous: previous && { ...previous, ...source }, isKept: () => true,
        sameTimeline: !hasIdentity && n.atSec < v.durationSec, keepWithinQuote: true,
      });
      const markedAtSec = at.markedAtSec ?? (n.markedAtSec === undefined ? undefined :
        Math.max(0, Math.min(v.durationSec, n.markedAtSec + (at.atSec - n.atSec))));
      const oldFps = reviewedMedia?.fps || prior?.fps || v.fps;
      const frame = mappedFrame(n.frame, n.markedAtSec ?? n.atSec, markedAtSec ?? at.atSec, oldFps, previous ? v.fps : oldFps);
      if (previous) {
        at.atSec = seconds(at.atSec);
        if (at.endSec !== undefined) at.endSec = seconds(at.endSec);
      }
      const note: FeedbackNote = {
        id: ids.has(n.id) ? `n-${randomUUID()}` : n.id, versionId: v.id, tab: p.cutLocked ? "motion" : "review",
        importKey, variant: n.variant,
        reviewedMedia, reviewedMixId: match?.mix.id, reviewedVersionId: prior?.id,
        createdAt: new Date().toISOString(), timestampSec: at.atSec,
        endTimestampSec: at.endSec && at.endSec > at.atSec ? at.endSec : undefined,
        spokenQuote: n.quote, category: n.category, text: n.text, marks: n.marks,
        sourceCut: n.sourceCut, compare: parsed.compare, frame, author: n.author, rule: n.rule,
        markedAtSec: previous && markedAtSec !== undefined ? seconds(markedAtSec) : markedAtSec,
      };
      keys.add(importKey);
      const mark = n.markedAtSec ?? n.atSec;
      if (await recognize(n, note, mappedFrame(n.frame, mark, mark, oldFps, oldFps))) {
        upgraded = true;
        counts.duplicates++;
        continue;
      }
      if (n.frameImage?.startsWith("data:")) {
        // Imported ids are labels, never local filenames.
        const saved = await store.saveAnnotation(id, randomUUID(), n.frameImage, true);
        note.annotatedFramePath = saved.filePath;
        note.annotatedFrameUrl = saved.url;
      } else if (n.frameImage) {
        // Keep the reference so an export hands it back; only the picture itself is missing here.
        note.frameImage = n.frameImage;
      }
      ids.add(note.id);
      p.notes.push(note);
      counts.added++;
      if (source?.byQuote || at.how === "quote") counts.byQuote++;
      if (at.how === "out_of_range") counts.outOfRange++;
    }
    if (!counts.added && !upgraded) throw new UnchangedImport(p);
  }).catch(error => {
    if (error instanceof UnchangedImport) return error.project;
    throw error;
  });
  if (otherCut.length) warnings.push(`${otherCut.length} for the other cut, left out.`);
  const summary = [...warnings, importSummary(counts)].join(" ");
  return { project, ...counts, placed: counts.added, otherCut, compare: parsed.compare, warnings, summary };
}

type MixTimeline = { fps: number; durationSec: number; frames: number; pieces: (Piece & { frames: number; copy: boolean })[] };

/** A normal MP4 export retains the render basename. Phone and review copies can change geometry. */
async function reviewFilename(root: string, id: string, render: Render, sha256: string) {
  const file = path.basename(render.path);
  const dir = path.join(root, "exports");
  if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) return file;
  const latest = (await fs.readdir(dir)).filter(name => name.startsWith(id + "-") && name.endsWith("-" + file)
    && !name.endsWith("-phone-" + file) && !name.endsWith("-review-" + file)).sort().at(-1);
  for (const name of [latest, render.downloadName]) {
    if (!name || name !== path.win32.basename(name)) continue;
    const copy = path.join(dir, name);
    if ((await fs.lstat(copy).catch(() => null))?.isFile() && await sha256File(copy) === sha256) return name;
  }
  return file;
}

async function mixTarget(store: ProjectStore, p: ProjectState, mixId: string) {
  const mix = p.mixes?.find(m => m.id === mixId);
  if (!mix || !mixId) throw new NotFoundError("Mix not found. Check the mixId.");
  const again = new Error("Cannot verify a current full final for this mix. Run vibe_render_plan in final mode for the current cut.");
  // The MP4 hook with an explicit mix only selects a file and checks its plan revision.
  // Never allow the notes request to run an export job or silently select the active cut.
  const ctx = { paths: store.paths, store, library: new Library(store.paths) };
  const refuse = (): never => { throw again; };
  const readOnly = { signal: AbortSignal.abort(), log: refuse, progress: refuse, get job(): never { return refuse(); } };
  try {
    if (masterGap(p)) throw again;
    let selected: Awaited<ReturnType<ExportHook>> = null;
    for (const hook of EXPORT_HOOKS) {
      selected = await hook(ctx, p, "mp4", "", readOnly, undefined, undefined, mixId);
      if (selected) break;
    }
    if (!selected?.video || !selected.assertCurrent) throw again;
    const { videoPath, sha256 } = selected.video;
    const render = [mix.lastRender, mix.lastFinal].find(r => r?.sha256 === sha256 && r.mode === "final" && r.partial === false && r.revision);
    if (!render || await sha256File(videoPath) !== sha256) throw again;
    const { hasVideo, width, height, fps, durationSec } = await probeMedia(videoPath);
    if (!hasVideo || width !== mix.width || height !== mix.height || !(fps > 0 && durationSec > 0)) throw again;
    const name = await reviewFilename(store.dir(p.id), p.id, render, sha256);
    const media = { kind: "video" as const, name, label: path.win32.basename(mix.name), width, height, fps, durationSec };
    // Explicit final export needs frame counts and copy flags, including for older renders.
    const dir = await fs.mkdtemp(path.join(tmpdir(), "vibe-note-"));
    try {
      const doc = path.join(dir, "plan.json");
      await fs.writeFile(doc, JSON.stringify(planDoc(p, mix).doc));
      const report = await runEngine<MixTimeline>(store.paths, "compose",
        ["timeline", doc, ...(render.includeProposed ? ["--include-proposed"] : [])]);
      if (!report.pieces.length || Math.abs(report.fps - fps) > 0.001 || Math.abs(report.durationSec - durationSec) > 1 / fps)
        throw again;
      const current = await store.get(p.id);
      if (!current) throw again;
      assertEditCurrent(current, p);
      await selected.assertCurrent(current);
      const ambiguous = report.pieces.some((q, i, pieces) => q.copy || (i > 0 &&
        (q.srcStart < pieces[i - 1].srcEnd || q.outStart < pieces[i - 1].outEnd)));
      return { mix, media, render, report, ambiguous };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  } catch {
    // Probe, hashing and engine diagnostics can contain private absolute paths.
    throw again;
  }
}

function mixPlacement(p: ProjectState, n: FeedbackNote, target: Awaited<ReturnType<typeof mixTarget>>):
  Pick<ParsedNote, "atSec" | "endSec" | "markedAtSec" | "frame"> | { reason: string } {
  const { mix, media, render, report } = target;
  const version: StoredVersion | undefined = p.versions.find(v => v.id === n.versionId);
  const reviewed = n.reviewedMedia;
  const onMix = n.reviewedMixId && !n.reviewedVersionId;
  if (n.reviewedMixId && n.reviewedMixId !== mix.id) return { reason: "Reviewed a different mix." };
  if (onMix && (reviewedMix(p, reviewed?.name)?.render !== render || n.versionId !== render.versionId ||
    (reviewed?.durationSec !== undefined && Math.abs(reviewed.durationSec - media.durationSec) > 1 / media.fps)))
    return { reason: "Reviewed a different render." };
  const same = onMix || version?.sha256 === render.sha256;
  const raw = n.versionId === "source" || n.versionId === "v0";
  const cuts = version?.cutMap?.removedSpans ?? [];
  const cutDuration = cuts.reduce((duration, cut) => duration - cut.removedSec, p.sourceDurationSec);
  if (!same && !raw && (!version || version.renderedPlan || version.stage === "final" ||
    Math.abs(cutDuration - version.durationSec) > Math.max(0.05, 1 / version.fps)))
    return { reason: "The original cut clock is unknown." };
  if (!same && (n.marks.length || n.annotatedFramePath || n.frameImage))
    return { reason: "Check the drawing on the original picture." };
  if (n.frameImage && path.win32.isAbsolute(n.frameImage))
    return { reason: "The frame image uses a private file path." };

  // Starts at a cut belong to the next piece. An exclusive end belongs to the preceding one.
  if (!same && target.ambiguous)
    return { reason: "Cannot transfer a cut note across a move, copy or overlapping transition." };
  const map = (t: number, end = false) => {
    if (same) return t;
    const src = cutSource(cuts, t, end);
    const source = seconds(src);
    const q = report.pieces.find(piece => end ? piece.srcStart < source && source <= piece.srcEnd
      : piece.srcStart <= source && source < piece.srcEnd);
    if (!q) return NaN;
    const start = Math.round(q.outStart * media.fps) / media.fps;
    const stop = start + q.frames / media.fps;
    if (source === q.srcStart) return start;
    if (source === q.srcEnd) return stop;
    const output = start + elapsed(q, src - q.srcStart);
    return output < stop ? output : NaN;
  };
  const atSec = map(n.timestampSec);
  const endSec = n.endTimestampSec === undefined ? undefined : map(n.endTimestampSec, true);
  const markedAtSec = n.markedAtSec === undefined ? undefined : map(n.markedAtSec);
  const mark = markedAtSec ?? atSec;
  const frame = mappedFrame(n.frame, n.markedAtSec ?? n.timestampSec, mark,
    onMix ? reviewed?.fps ?? media.fps : version?.fps ?? p.sourceFps, media.fps);
  if (!(atSec >= 0 && atSec < media.durationSec && mark >= 0 && mark < media.durationSec &&
    frame !== undefined && Number.isInteger(frame) && frame >= 0 && frame < report.frames &&
    (endSec === undefined || (endSec > atSec && endSec <= media.durationSec + 1e-6))))
    return { reason: "The marked time is missing from this final." };
  return { atSec: seconds(atSec), endSec: endSec === undefined ? undefined : seconds(endSec),
    markedAtSec: markedAtSec === undefined ? undefined : seconds(markedAtSec), frame };
}

export async function exportNotes(store: ProjectStore, p: ProjectState, mixId?: string) {
  const v = active(p);
  const selected = mixId === undefined ? undefined : await mixTarget(store, p, mixId);
  const notes = p.notes;
  const clock = timeline(p, v);
  const onMix = (n: FeedbackNote) => n.reviewedMixId && !n.reviewedVersionId && n.versionId === v.id;
  // Use the active cut for any notes already mapped there, even when a current mix was also reviewed.
  const mixed = notes.some(onMix) && notes.some(n => !onMix(n));
  const origin = selected || mixed ? undefined : notes.find(n => n.reviewedMixId) ?? notes.find(n => n.reviewedMedia?.width && n.reviewedMedia.height);
  const mix = p.mixes?.find(m => m.id === origin?.reviewedMixId);
  let target: NoteMedia = selected?.media ?? media(p, v);
  const reviewed = origin?.reviewedMedia;
  const sameCut = reviewed && !origin.reviewedVersionId && origin.versionId === v.id
    && (reviewed.durationSec === undefined || Math.abs(reviewed.durationSec - v.durationSec) <= 0.05);
  const match = reviewedMix(p, reviewed?.name);
  const originVersion = p.versions.find(x => x.id === origin?.versionId);
  const canRemap = originVersion && originVersion.sha256 !== v.sha256;
  // A later render of the same mix can have a different speed. Switch files only when moving the marks.
  const render = match?.render ?? (canRemap ? mix?.lastFinal ?? mix?.lastRender : undefined);
  if (mix && render && !render.partial && onCut(render, v) && !(canRemap && changesTiming(mix, render))) {
    const name = match && reviewed?.name ? path.basename(reviewed.name) : path.basename(render.path);
    // A review or phone copy can have a different frame size from its full final.
    const copy = name !== path.basename(render.path) && await safeJoinReal(store.dir(p.id), `exports/${encodeURIComponent(name)}`);
    const file = copy && (await fs.lstat(copy).catch(() => null))?.isFile() ? copy : render.path;
    const info = await probeMedia(file).catch(() => null);
    if (info?.hasVideo) {
      const { durationSec, width, height, fps } = info;
      target = { kind: "video", name: path.basename(file), label: mix.name, durationSec, width, height, fps };
    } else if (match && reviewed && (sameCut || origin?.versionId !== v.id || render.versionId === v.id)) {
      // Missing video: only use measurements from the named file, never from a different aspect.
      target = { ...reviewed, name };
    }
  } else if (!match && !canRemap && origin?.reviewedMixId && !origin.reviewedVersionId && reviewed?.name) {
    target = { ...reviewed, name: path.basename(reviewed.name) };
  } else if (!mix && sameCut) {
    Object.assign(target, Object.fromEntries(Object.entries(reviewed).filter(([, value]) => value !== undefined)));
  }
  const rows = [];
  const unmapped = [];
  let compare: NoteMedia | undefined;
  for (const n of notes) {
    const placement = selected && mixPlacement(p, n, selected);
    if (placement && "reason" in placement) {
      unmapped.push({ id: n.id, reason: placement.reason });
      continue;
    }
    let frameImage = n.frameImage;
    if (n.annotatedFramePath) {
      const file = await safeJoinReal(store.dir(p.id), `annotations/${path.basename(n.annotatedFramePath)}`);
      if (file && /\.(png|jpeg|webp)$/.test(file)) {
        const image = await fs.readFile(file, "base64").catch(error => {
          if (selected) throw new Error("Cannot read the marked frame for this mix. Check the saved annotation.");
          throw error;
        });
        frameImage = `data:image/${path.extname(file).slice(1)};base64,${image}`;
      }
    }
    const previous = p.versions.find(x => x.id === n.versionId);
    let atSec = n.timestampSec, endSec = n.endTimestampSec, markedAtSec = n.markedAtSec, frame = n.frame;
    let quoteStatus: "removed" | "not_found" | undefined;
    let separate: NoteMedia | undefined;
    const old = !selected && previous && previous.sha256 !== v.sha256 ? timeline(p, previous) : undefined;
    const source = old && n.reviewedMixId && !n.reviewedVersionId
      ? noteSource(old, clock, reviewedMix(p, n.reviewedMedia?.name), n.reviewedMedia?.durationSec,
        { atSec, endSec, markedAtSec, quote: n.spokenQuote }) : old;
    if (placement) {
      ({ atSec, endSec, markedAtSec, frame } = placement);
    } else if (previous && old && source) {
      const duration = target.durationSec ?? v.durationSec;
      const map = (s: number, end = false) => Math.max(0, Math.min(duration, clock.toOutput(source.toSource(s, end))));
      let start = map(atSec);
      if (n.spokenQuote) {
        const originalTime = old.toOutput(source.toSource(atSec));
        const nearest = (a: { start: number }, b: { start: number }) =>
          Math.abs(old.toOutput(a.start) - originalTime) - Math.abs(old.toOutput(b.start) - originalTime);
        const original = quoteSpans(old.words, n.spokenQuote).sort(nearest)[0];
        const hits = quoteSpans(clock.words, n.spokenQuote).sort(nearest);
        // Never move a mark on a removed take to another occurrence of the same words.
        const hit = original ? hits.find(h => h.start === original.start) : hits[0];
        if (!hit) quoteStatus = original ? "removed" : "not_found";
        else if (!original) start = clock.toOutput(hit.start);
      }
      const shift = start - map(atSec);
      const move = (s: number, end = false) => Math.max(0, Math.min(duration, map(s, end) + shift));
      const mark = markedAtSec ?? atSec;
      const oldFps = n.reviewedVersionId ? previous.fps : n.reviewedMedia?.fps ?? previous.fps;
      frame = mappedFrame(frame, mark, move(mark), oldFps, target.fps);
      atSec = seconds(move(atSec));
      if (endSec !== undefined) {
        endSec = seconds(move(endSec, true));
        if (endSec <= atSec) endSec = undefined;
      }
      if (markedAtSec !== undefined) markedAtSec = seconds(move(markedAtSec));
    } else if (n.reviewedMixId && !n.reviewedVersionId && n.reviewedMedia?.name && (old || n.reviewedMedia.name !== reviewed?.name)) {
      separate = n.reviewedMedia;
    }
    const row = {
      id: n.id, atSec, endSec, markedAtSec, frame, quoteStatus, reviewedMedia: selected ? undefined : n.reviewedMedia,
      category: n.category, text: n.text, quote: n.spokenQuote, variant: n.variant,
      resolved: Boolean(n.resolvedInVersion), author: n.author, rule: n.rule ?? n.bikeMethod, frameImage,
      marks: n.marks.map(({ kind, points, color }) => ({ kind, points, color })),
    };
    // A notes file has room for two clocks. Keep any further files off both timelines.
    if (separate?.name) {
      compare ??= separate;
      const other = { ...row, sourceCut: separate.name, ...(old ? { unmapped: true } : {}) };
      if (separate.name === compare.name) rows.push(other);
      else unmapped.push(other);
    } else rows.push(row);
  }
  if (!selected) compare ??= notes.find(n => n.compare && (!n.sourceCut || n.sourceCut !== n.compare.name))?.compare;
  const appVersion: string = JSON.parse(await fs.readFile(new URL("../../../package.json", import.meta.url), "utf8")).version;
  return { format: "vibe-note", version: 1, source: { app: "Vibe Edit", appVersion, exportedAt: new Date().toISOString() },
    media: target, compare, notes: rows.sort((a, b) => a.atSec - b.atSec), ...(unmapped.length ? { unmapped } : {}) };
}
