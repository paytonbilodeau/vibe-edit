import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  importSummary, keptRangeForWord, parseNotesFile, placeNote, quoteSpans, type FeedbackNote, type ProjectState, type VersionRecord,
} from "@vibe-edit/shared";
import { safeJoinReal } from "./media.js";
import type { ProjectStore } from "./store.js";

function active(p: ProjectState) {
  const v = p.versions.find(v => v.id === p.activeVersionId);
  if (!v) throw new Error("Make the first cut first. Notes attach to a version.");
  return v;
}

function media(p: ProjectState, v: VersionRecord) {
  return { kind: "video", name: `${p.name}-${v.id}.mp4`, label: v.id, durationSec: v.durationSec, fps: v.fps, width: v.width, height: v.height };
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
  return { words, toOutput, toSource, durationSec: v.durationSec };
}

function reviewedMix(p: ProjectState, name?: string) {
  return p.mixes?.find(m => m.lastRender && name && (name === path.basename(m.lastRender.path)
    || name.endsWith("-" + path.basename(m.lastRender.path))));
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
    const reviewedMedia = compared ? parsed.compare : parsed.media;
    const name = compared ? parsed.compare?.name : parsed.mediaName;
    const duration = compared ? parsed.compare?.durationSec : parsed.durationSec;
    const mix = reviewedMix(p, name);
    const differentName = !!name && !matches(name);
    const differentLength = duration !== undefined && Math.abs(duration - v.durationSec) > 0.05;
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
      const at = placeNote(n, {
        ...clock, isKept: () => true, sameTimeline: !hasIdentity && n.atSec < v.durationSec, keepWithinQuote: !differentLength,
      });
      const markedAtSec = n.markedAtSec === undefined ? undefined :
        Math.max(0, Math.min(v.durationSec, n.markedAtSec + (at.atSec - n.atSec)));
      const fps = reviewedMedia?.fps || v.fps;
      const note: FeedbackNote = {
        id: ids.has(n.id) ? `n-${randomUUID()}` : n.id, versionId: v.id, tab: p.cutLocked ? "motion" : "review",
        reviewedMedia, reviewedMixId: mix?.id,
        createdAt: new Date().toISOString(), timestampSec: at.atSec,
        endTimestampSec: at.endSec && at.endSec > at.atSec ? at.endSec : undefined,
        spokenQuote: n.quote, category: n.category, text: n.text, marks: n.marks,
        sourceCut: n.sourceCut, compare: parsed.compare, markedAtSec, author: n.author, rule: n.rule,
        frame: at.atSec === n.atSec && n.frame !== undefined ? n.frame :
          fps ? Math.floor((markedAtSec ?? at.atSec) * fps + 1e-7) : n.frame,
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
      if (at.how === "quote") counts.byQuote++;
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
  const origin = notes.find(n => n.reviewedMixId) ?? notes.find(n => n.reviewedMedia?.width && n.reviewedMedia.height);
  const mix = p.mixes?.find(m => m.id === origin?.reviewedMixId);
  const target = media(p, v);
  // The reviewed video names the export only while it still has this cut's length: notes made on an
  // earlier cut and imported later keep their own reviewed media per note instead.
  const reviewed = origin?.reviewedMedia;
  const sameCut = reviewed && origin.versionId === v.id
    && (reviewed.durationSec === undefined || Math.abs(reviewed.durationSec - v.durationSec) <= 0.05);
  if (sameCut) {
    Object.assign(target, Object.fromEntries(Object.entries(reviewed).filter(([, value]) => value !== undefined)));
  } else if (mix?.lastRender && Date.parse(mix.lastRender.renderedAt) >= Date.parse(v.createdAt)) {
    // Name a mix render only when it was made from the active cut; before the next render the active version is the video.
    Object.assign(target, { name: path.basename(mix.lastRender.path), label: mix.name, width: mix.width, height: mix.height });
  }
  const rows = [];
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
    if (previous && previous.sha256 !== v.sha256) {
      const old = timeline(p, previous);
      const map = (s: number) => Math.max(0, Math.min(v.durationSec, clock.toOutput(old.toSource(s))));
      let start = map(atSec);
      if (n.spokenQuote) {
        const nearest = (a: { start: number }, b: { start: number }) =>
          Math.abs(old.toOutput(a.start) - atSec) - Math.abs(old.toOutput(b.start) - atSec);
        const original = quoteSpans(old.words, n.spokenQuote).sort(nearest)[0];
        const hits = quoteSpans(clock.words, n.spokenQuote).sort(nearest);
        // Never move a mark on a removed take to another occurrence of the same words.
        const hit = original ? hits.find(h => h.start === original.start) : hits[0];
        if (!hit) quoteStatus = original ? "removed" : "not_found";
        else if (atSec < old.toOutput(hit.start) - 0.08 || atSec > old.toOutput(hit.end) + 0.08) start = clock.toOutput(hit.start);
      }
      const shift = start - map(atSec);
      const move = (s: number) => Math.round(Math.max(0, Math.min(v.durationSec, map(s) + shift)) * 1e6) / 1e6;
      atSec = move(atSec);
      if (endSec !== undefined) {
        endSec = move(endSec);
        if (endSec <= atSec) endSec = undefined;
      }
      if (markedAtSec !== undefined) markedAtSec = move(markedAtSec);
      frame = Math.floor((markedAtSec ?? atSec) * target.fps + 1e-7);
    }
    rows.push({
      id: n.id, atSec, endSec, markedAtSec, frame, quoteStatus, reviewedMedia: n.reviewedMedia,
      category: n.category, text: n.text, quote: n.spokenQuote,
      resolved: Boolean(n.resolvedInVersion), author: n.author, rule: n.rule ?? n.bikeMethod, frameImage,
      marks: n.marks.map(({ kind, points, color }) => ({ kind, points, color })),
    });
  }
  // All exported rows use this version's clock. Only a different cut can remain the comparison.
  const compare = notes.find(n => n.compare && (!n.sourceCut || n.sourceCut !== n.compare.name))?.compare;
  const appVersion: string = JSON.parse(await fs.readFile(new URL("../../../package.json", import.meta.url), "utf8")).version;
  return { format: "vibe-note", version: 1, source: { app: "Vibe Edit", appVersion, exportedAt: new Date().toISOString() },
    media: target, compare, notes: rows.sort((a, b) => a.atSec - b.atSec) };
}
