import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  importSummary, parseNotesFile, placeNote, type FeedbackNote, type ProjectState, type VersionRecord,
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

export async function importFeedback(store: ProjectStore, id: string, doc: unknown) {
  const parsed = parseNotesFile(doc);
  const counts = { added: 0, byQuote: 0, outOfRange: 0, skipped: parsed.skipped, resolved: parsed.resolved };
  const otherCut: typeof parsed.notes = [];
  const warnings: string[] = [];
  const project = await store.update(id, async p => {
    const v = active(p);
    const names = new Set([media(p, v).name, path.basename(v.videoPath), v.title]);
    const compared = parsed.compare?.name && names.has(parsed.compare.name) && !names.has(parsed.mediaName ?? "");
    const name = compared ? parsed.compare?.name : parsed.mediaName;
    const duration = compared ? parsed.compare?.durationSec : parsed.durationSec;
    const differentName = !!name && !names.has(name);
    const differentLength = duration !== undefined && Math.abs(duration - v.durationSec) > 0.05;
    const hasIdentity = !!name || duration !== undefined;
    if (differentName) warnings.push(`These notes name ${name}. The open cut is ${media(p, v).name}.`);
    if (differentLength)
      warnings.push(`The notes cover ${duration}s. This cut lasts ${v.durationSec}s.`);
    const cuts = v.cutMap?.removedSpans ?? [];
    for (const n of parsed.notes) {
      // Never clamp notes from a different clock to this video's last frame.
      if (compared ? n.sourceCut !== name : n.sourceCut && n.sourceCut !== parsed.mediaName) {
        otherCut.push({ ...n, sourceCut: n.sourceCut ?? parsed.mediaName });
        continue;
      }
      const at = placeNote(n, {
        durationSec: v.durationSec, words: p.words,
        sameTimeline: hasIdentity ? !differentName && !differentLength : n.atSec < v.durationSec,
        isKept: s => !cuts.some(c => s >= c.atOriginalSec && s < c.atOriginalSec + c.removedSec),
        toOutput: s => s - cuts.reduce((total, c) => total + Math.max(0, Math.min(c.removedSec, s - c.atOriginalSec)), 0),
      });
      const markedAtSec = n.markedAtSec === undefined ? undefined :
        Math.max(0, Math.min(v.durationSec, n.markedAtSec + (at.atSec - n.atSec)));
      const note: FeedbackNote = {
        id: `n-${randomUUID().slice(0, 8)}`, versionId: v.id, tab: p.cutLocked ? "motion" : "review",
        createdAt: new Date().toISOString(), timestampSec: at.atSec,
        endTimestampSec: at.endSec && at.endSec > at.atSec ? at.endSec : undefined,
        spokenQuote: n.quote, category: n.category, text: n.text, marks: n.marks,
        sourceCut: n.sourceCut, compare: parsed.compare, markedAtSec, author: n.author, rule: n.rule,
        frame: v.fps ? Math.floor((markedAtSec ?? at.atSec) * v.fps) : n.frame,
      };
      if (n.frameImage?.startsWith("data:")) {
        const saved = await store.saveAnnotation(id, note.id, n.frameImage, true);
        note.annotatedFramePath = saved.filePath;
        note.annotatedFrameUrl = saved.url;
      } else if (n.frameImage) {
        // Keep relative links portable. A notes document cannot ask the server to read local files.
        note.frameImage = n.frameImage;
      }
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
  const same = new Set(p.versions.filter(x => x.sha256 === v.sha256).map(x => x.id));
  const notes = p.notes.filter(n => same.has(n.versionId)).sort((a, b) => a.timestampSec - b.timestampSec);
  const rows = [];
  for (const n of notes) {
    let frameImage = n.frameImage;
    if (n.annotatedFramePath) {
      const file = await safeJoinReal(store.dir(p.id), `annotations/${path.basename(n.annotatedFramePath)}`);
      if (file && /\.(png|jpeg|webp)$/.test(file))
        frameImage = `data:image/${path.extname(file).slice(1)};base64,${await fs.readFile(file, "base64")}`;
    }
    rows.push({
      id: n.id, atSec: n.timestampSec, endSec: n.endTimestampSec, markedAtSec: n.markedAtSec,
      frame: n.frame, category: n.category, text: n.text, quote: n.spokenQuote,
      resolved: Boolean(n.resolvedInVersion), author: n.author, rule: n.rule ?? n.bikeMethod, frameImage,
      marks: n.marks.map(({ kind, points, color }) => ({ kind, points, color })),
    });
  }
  // All exported rows use this version's clock. Only a different cut can remain the comparison.
  const compare = notes.find(n => n.compare && (!n.sourceCut || n.sourceCut !== n.compare.name))?.compare;
  return { format: "vibe-note", version: 1, source: { app: "Vibe Edit", exportedAt: new Date().toISOString() },
    media: media(p, v), compare, notes: rows };
}
