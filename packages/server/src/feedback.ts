import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  importSummary, keptRangeForWord, parseNotesFile, placeNote, quoteSpans, type FeedbackNote, type Mix, type NoteMedia,
  type ParsedNote, type ProjectState, type VersionRecord,
} from "@vibe-edit/shared";
import { probeMedia, safeJoinReal } from "./media.js";
import type { ProjectStore } from "./store.js";

function active(p: ProjectState) {
  const v = p.versions.find(v => v.id === p.activeVersionId);
  if (!v) throw new Error("Make the first cut first. Notes attach to a version.");
  return v;
}

function media(p: ProjectState, v: VersionRecord) {
  return { kind: "video" as const, name: `${p.name}-${v.id}.mp4`, label: v.id, durationSec: v.durationSec, fps: v.fps, width: v.width, height: v.height };
}

function timeline(p: ProjectState, v: VersionRecord) {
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
  const toSource = (s: number) => s + cuts.reduce((sum, c) => sum + (s >= c.outputSec ? c.removedSec : 0), 0);
  return { words, toOutput, toSource, durationSec: v.durationSec, cutDurationSec: toOutput(p.sourceDurationSec) };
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
  return fps ? Math.floor(after * fps + 1e-7) : undefined;
}

type Clock = ReturnType<typeof timeline>;
type Piece = { srcStart: number; srcEnd: number; outStart: number; outEnd: number; speed: number };
type Render = NonNullable<Mix["lastRender"]> & { timeline?: { pieces: Piece[] } };

function changesTiming(mix: Mix, render: Render) {
  if (!render.edits) return false;
  const edits = mix.plan.edits.filter(e => render.editsAt ? Object.hasOwn(render.editsAt, e.id)
    : e.status === "kept" || (e.status === "proposed" && render.includeProposed));
  return edits.length < render.edits || edits.some(e => ["speed", "move", "transition"].includes(e.kind));
}

/** A mix shares the version ID even when its picture plays at a different speed. */
function noteSource(old: Clock, current: Clock, match: { mix: Mix; render: Render } | undefined, duration: number | undefined,
                    { atSec, endSec, markedAtSec, quote }: Pick<ParsedNote, "atSec" | "endSec" | "markedAtSec" | "quote">) {
  const pieces = match?.render.timeline?.pieces;
  if (pieces?.length) {
    const source = (s: number) => {
      const hits = pieces.filter(p => s === endSec ? p.outStart < s && s <= p.outEnd : p.outStart <= s && s < p.outEnd);
      if (hits.length !== 1) return;
      const p = hits[0];
      return Math.min(p.srcEnd, p.srcStart + (s - p.outStart) * p.speed);
    };
    if ([atSec, endSec, markedAtSec].every(s => s === undefined || Number.isFinite(source(s))))
      return { toSource: (s: number) => source(s)!, byQuote: false };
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

export async function importFeedback(store: ProjectStore, id: string, doc: unknown) {
  const parsed = parseNotesFile(doc);
  const counts = { added: 0, byQuote: 0, outOfRange: 0, skipped: parsed.skipped, resolved: parsed.resolved };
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
    for (const n of parsed.notes) {
      // Never clamp notes from a different clock to this video's last frame.
      if (compared ? n.sourceCut !== name : n.sourceCut && n.sourceCut !== parsed.mediaName) {
        otherCut.push({ ...n, sourceCut: n.sourceCut ?? parsed.mediaName });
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
        reviewedMedia, reviewedMixId: match?.mix.id, reviewedVersionId: prior?.id,
        createdAt: new Date().toISOString(), timestampSec: at.atSec,
        endTimestampSec: at.endSec && at.endSec > at.atSec ? at.endSec : undefined,
        spokenQuote: n.quote, category: n.category, text: n.text, marks: n.marks,
        sourceCut: n.sourceCut, compare: parsed.compare, frame, author: n.author, rule: n.rule,
        markedAtSec: previous && markedAtSec !== undefined ? seconds(markedAtSec) : markedAtSec,
      };
      if (n.frameImage?.startsWith("data:")) {
        // Imported ids are labels, never local filenames.
        const saved = await store.saveAnnotation(id, randomUUID(), n.frameImage, true);
        note.annotatedFramePath = saved.filePath;
        note.annotatedFrameUrl = saved.url;
      } else if (n.frameImage) {
        // Keep the reference so an export hands it back; only the picture itself is missing here.
        note.frameImage = n.frameImage;
        warnings.push(`Frame image ${n.frameImage} for ${n.id} was not included. To include it, import the notes file by path from the folder that holds the image.`);
      }
      ids.add(note.id);
      p.notes.push(note);
      counts.added++;
      if (source?.byQuote || at.how === "quote") counts.byQuote++;
      if (at.how === "out_of_range") counts.outOfRange++;
    }
  });
  if (otherCut.length) warnings.push(`${otherCut.length} for the other cut, left out.`);
  const summary = [...warnings, importSummary(counts)].join(" ");
  return { project, ...counts, placed: counts.added, otherCut, compare: parsed.compare, warnings, summary };
}

export async function exportNotes(store: ProjectStore, p: ProjectState) {
  const v = active(p);
  const notes = p.notes;
  const clock = timeline(p, v);
  const onMix = (n: FeedbackNote) => n.reviewedMixId && !n.reviewedVersionId && n.versionId === v.id;
  // Use the active cut for any notes already mapped there, even when a current mix was also reviewed.
  const mixed = notes.some(onMix) && notes.some(n => !onMix(n));
  const origin = mixed ? undefined : notes.find(n => n.reviewedMixId) ?? notes.find(n => n.reviewedMedia?.width && n.reviewedMedia.height);
  const mix = p.mixes?.find(m => m.id === origin?.reviewedMixId);
  let target: NoteMedia = media(p, v);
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
    let frameImage = n.frameImage;
    if (n.annotatedFramePath) {
      const file = await safeJoinReal(store.dir(p.id), `annotations/${path.basename(n.annotatedFramePath)}`);
      if (file && /\.(png|jpeg|webp)$/.test(file))
        frameImage = `data:image/${path.extname(file).slice(1)};base64,${await fs.readFile(file, "base64")}`;
    }
    const previous = p.versions.find(x => x.id === n.versionId);
    let atSec = n.timestampSec, endSec = n.endTimestampSec, markedAtSec = n.markedAtSec, frame = n.frame;
    let quoteStatus: "removed" | "not_found" | undefined;
    let separate: NoteMedia | undefined;
    const old = previous && previous.sha256 !== v.sha256 ? timeline(p, previous) : undefined;
    const source = old && n.reviewedMixId && !n.reviewedVersionId
      ? noteSource(old, clock, reviewedMix(p, n.reviewedMedia?.name), n.reviewedMedia?.durationSec,
        { atSec, endSec, markedAtSec, quote: n.spokenQuote }) : old;
    if (previous && old && source) {
      const duration = target.durationSec ?? v.durationSec;
      const map = (s: number) => Math.max(0, Math.min(duration, clock.toOutput(source.toSource(s))));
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
      const move = (s: number) => Math.max(0, Math.min(duration, map(s) + shift));
      const mark = markedAtSec ?? atSec;
      const oldFps = n.reviewedVersionId ? previous.fps : n.reviewedMedia?.fps ?? previous.fps;
      frame = mappedFrame(frame, mark, move(mark), oldFps, target.fps);
      atSec = seconds(move(atSec));
      if (endSec !== undefined) {
        endSec = seconds(move(endSec));
        if (endSec <= atSec) endSec = undefined;
      }
      if (markedAtSec !== undefined) markedAtSec = seconds(move(markedAtSec));
    } else if (n.reviewedMixId && !n.reviewedVersionId && n.reviewedMedia?.name && (old || n.reviewedMedia.name !== reviewed?.name)) {
      separate = n.reviewedMedia;
    }
    const row = {
      id: n.id, atSec, endSec, markedAtSec, frame, quoteStatus, reviewedMedia: n.reviewedMedia,
      category: n.category, text: n.text, quote: n.spokenQuote,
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
  compare ??= notes.find(n => n.compare && (!n.sourceCut || n.sourceCut !== n.compare.name))?.compare;
  const appVersion: string = JSON.parse(await fs.readFile(new URL("../../../package.json", import.meta.url), "utf8")).version;
  return { format: "vibe-note", version: 1, source: { app: "Vibe Edit", appVersion, exportedAt: new Date().toISOString() },
    media: target, compare, notes: rows.sort((a, b) => a.atSec - b.atSec), ...(unmapped.length ? { unmapped } : {}) };
}
