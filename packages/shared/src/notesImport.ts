import type { FeedbackNote, FrameMark, WordTiming } from "./types.js";

/**
 * Read a vibe-note file (docs/vibe-note-format.md) or an older Vibe Feedback export.
 * Keep the original review clock until the server identifies and places each note.
 */
export interface ParsedNote {
  id: string;
  atSec: number;
  endSec?: number;
  text: string;
  category: FeedbackNote["category"];
  quote?: string;
  marks: FrameMark[];
  frameImage?: string;
  sourceCut?: string;
  variant?: string;
  markedAtSec?: number;
  frame?: number;
  author?: string;
  rule?: Record<string, unknown>;
}

export interface ParsedNotes {
  notes: ParsedNote[];
  media?: NoteMedia;
  mediaName?: string;
  compare?: NoteMedia;
  durationSec?: number;
  skipped: number;
  resolved: number;
}

export interface NoteMedia {
  kind: "video";
  name?: string;
  label?: string;
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
}

function readMedia(raw: unknown): NoteMedia | undefined {
  if (!raw || typeof raw !== "object") return;
  const v = raw as Record<string, unknown>;
  return {
    kind: "video", name: typeof v.name === "string" ? v.name : undefined,
    label: typeof v.label === "string" ? v.label : undefined,
    durationSec: num(v.durationSec), fps: num(v.fps), width: num(v.width), height: num(v.height),
  };
}

const CATEGORIES = new Set(["cut", "audio", "color", "motion", "caption", "pacing", "style", "other"]);
const KINDS = new Set(["freehand", "circle", "box", "arrow", "point"]);
const MIN_POINTS: Record<string, number> = { point: 1, box: 2, circle: 2, arrow: 2, freehand: 2 };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function readMarks(raw: unknown, noteId: string): FrameMark[] {
  if (!Array.isArray(raw)) return [];
  const marks: FrameMark[] = [];
  raw.forEach((m, i) => {
    if (!m || typeof m !== "object") return;
    const o = m as Record<string, unknown>;
    let kind = String(o.kind ?? o.tool ?? "").toLowerCase();
    if (kind === "pin") kind = "point";
    if (!KINDS.has(kind)) return;
    const points = (Array.isArray(o.points) ? o.points : [])
      .map((p) => {
        const x = num((p as Record<string, unknown>)?.x);
        const y = num((p as Record<string, unknown>)?.y);
        return x === undefined || y === undefined ? null : { x: clamp01(x), y: clamp01(y) };
      })
      .filter((p): p is { x: number; y: number } => !!p);
    if (points.length < MIN_POINTS[kind]) return;
    const mark: FrameMark = {
      id: `${noteId}-m${i + 1}`,
      kind: kind as FrameMark["kind"],
      color: typeof o.color === "string" && /^#[0-9a-f]{3,8}$/i.test(o.color) ? o.color : "#72DFA5",
      points,
    };
    if (kind === "box" || kind === "circle") {
      const a = points[0];
      const b = points[points.length - 1];
      mark.box = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
    }
    marks.push(mark);
  });
  return marks;
}

const NOT_NOTES = "Vibe Edit could not read these notes. Paste your feedback in chat or share a vibe-note JSON file or its local path.";

/** Parse a notes file. Throws a plain-words error when the file is not a notes file. */
export function parseNotesFile(doc: unknown): ParsedNotes {
  if (!doc || typeof doc !== "object") throw new Error(NOT_NOTES);
  const d = doc as Record<string, unknown>;
  const isVibeNote = d.format === "vibe-note";
  const legacy = !isVibeNote && typeof d.schemaVersion === "string" && Array.isArray(d.notes);
  if (!isVibeNote && !legacy) throw new Error(NOT_NOTES);
  if (isVibeNote) {
    const version = Number(d.version);
    if (!Number.isFinite(version) || Math.floor(version) > 1)
      throw new Error(`This notes file is version ${String(d.version)}. Update Vibe Edit to read it.`);
  }
  if (!Array.isArray(d.notes)) throw new Error("This notes file has no notes list.");
  const media = (d.media && typeof d.media === "object" ? d.media : {}) as Record<string, unknown>;
  if (media.kind === "image") throw new Error("Choose notes for a video.");
  const out: ParsedNotes = {
    media: readMedia(d.media),
    compare: readMedia(d.compare),
    notes: [],
    mediaName: typeof media.name === "string" ? media.name : typeof d.videoName === "string" ? d.videoName : undefined,
    durationSec: num(media.durationSec) ?? num(d.durationSec),
    skipped: 0,
    resolved: 0,
  };
  d.notes.forEach((n, i) => {
    if (!n || typeof n !== "object") {
      out.skipped++;
      return;
    }
    const o = n as Record<string, unknown>;
    const text = typeof o.text === "string" ? o.text.trim() : "";
    const atSec = num(o.atSec) ?? num(o.timestampSec);
    if (!text || atSec === undefined || atSec < 0) {
      out.skipped++;
      return;
    }
    if (o.resolved === true) {
      out.resolved++;
      return;
    }
    const id = typeof o.id === "string" && o.id ? o.id : `n${i + 1}`;
    const endSec = num(o.endSec) ?? num(o.endTimestampSec);
    const category = String(o.category ?? "other").toLowerCase();
    out.notes.push({
      id,
      atSec,
      endSec: endSec !== undefined && endSec > atSec ? endSec : undefined,
      text,
      category: (CATEGORIES.has(category) ? category : "other") as FeedbackNote["category"],
      quote: typeof o.quote === "string" && o.quote.trim() ? o.quote.trim() : typeof o.spokenQuote === "string" && o.spokenQuote.trim() ? o.spokenQuote.trim() : undefined,
      marks: readMarks(o.marks, id),
      sourceCut: typeof o.sourceCut === "string" ? o.sourceCut : undefined,
      variant: typeof o.variant === "string" ? o.variant : undefined,
      markedAtSec: num(o.markedAtSec),
      frame: num(o.frame),
      author: typeof o.author === "string" ? o.author : undefined,
      rule: o.rule && typeof o.rule === "object" && !Array.isArray(o.rule) ? o.rule as Record<string, unknown> : undefined,
      frameImage: typeof o.frameImage === "string" && (/^data:image\/(png|jpeg|webp);base64,/i.test(o.frameImage)
        || /^[\w .-]+(?:\/[\w .-]+)*\.(png|jpe?g|webp)$/i.test(o.frameImage) && !o.frameImage.split("/").includes(".."))
        ? o.frameImage : undefined,
    });
  });
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Source time of each place the quote is spoken, matched word by word. */
export function findQuote(words: WordTiming[], quote: string): number[] {
  return quoteSpans(words, quote).map(hit => hit.start);
}

/** Match the whole quote, including contractions and hyphenated words. */
export function quoteSpans(words: WordTiming[], quote: string): { start: number; end: number }[] {
  const want = norm(quote).split(" ").filter(Boolean);
  if (!want.length) return [];
  const tokens = words.flatMap(w => norm(w.word).split(" ").filter(Boolean).map(text => ({ text, w })));
  const hits = [];
  for (let i = 0; i + want.length <= tokens.length; i++) {
    if (want.every((part, j) => tokens[i + j].text === part))
      hits.push({ start: tokens[i].w.start, end: tokens[i + want.length - 1].w.end });
  }
  return hits;
}

export interface Placement {
  atSec: number;
  endSec?: number;
  markedAtSec?: number;
  how: "quote" | "time" | "out_of_range";
}

/** Follow the source frame through a recut. When the old timing is unknown, use the quote. */
export function placeNote(
  note: ParsedNote,
  opts: { words: WordTiming[]; durationSec: number; sameTimeline?: boolean; keepWithinQuote?: boolean;
    previous?: { words: WordTiming[]; toOutput: (srcSec: number) => number; toSource?: (outputSec: number, end?: boolean) => number };
    toOutput: (srcSec: number) => number; isKept: (srcSec: number) => boolean },
): Placement {
  const span = note.endSec !== undefined ? note.endSec - note.atSec : undefined;
  if (!opts.sameTimeline) {
    const hits = note.quote ? quoteSpans(opts.words, note.quote)
      .filter(hit => opts.isKept(hit.start) && opts.toOutput(hit.start) <= opts.durationSec) : [];
    const containsMark = (hit: { start: number; end: number }, clock: Pick<typeof opts, "words" | "toOutput">) =>
      note.atSec >= clock.toOutput(hit.start) - 0.08 && (note.atSec <= clock.toOutput(hit.end) + 0.08 ||
        (note.category === "cut" && !clock.words.some(w => w.start >= hit.end && clock.toOutput(w.start) < note.atSec)));
    const old = opts.previous;
    if (old) {
      const original = note.quote ? quoteSpans(old.words, note.quote).filter(hit => containsMark(hit, old)) : [];
      const hit = hits.find(h => original.some(o => o.start === h.start));
      const toSource = old.toSource;
      if (toSource || hit) {
        // A trim can fall between the quote, the marked frame and the end of the range.
        const shift = hit && !toSource ? opts.toOutput(hit.start) - old.toOutput(hit.start) : 0;
        const move = (s: number, end = false) => {
          const mapped = toSource ? opts.toOutput(toSource(s, end)) : s + shift;
          // Keep full precision until the caller has calculated the frame.
          return Math.min(opts.durationSec, Math.max(0, mapped));
        };
        const atSec = move(note.atSec);
        return { atSec, endSec: note.endSec === undefined ? undefined : move(note.endSec, true),
          markedAtSec: note.markedAtSec === undefined ? undefined : move(note.markedAtSec),
          how: hit && Math.abs(atSec - note.atSec) >= 0.05 ? "quote" : "time" };
      }
    }
    // A mark can lead speech by a couple of frames or fall anywhere inside the phrase.
    const inside = opts.keepWithinQuote && note.atSec <= opts.durationSec && hits.some(hit => containsMark(hit, opts));
    if (hits.length && !inside) {
      const best = hits.map(hit => opts.toOutput(hit.start)).sort((a, b) => Math.abs(a - note.atSec) - Math.abs(b - note.atSec))[0];
      return {
        atSec: best,
        endSec: span !== undefined ? Math.min(opts.durationSec, best + span) : undefined,
        how: Math.abs(best - note.atSec) < 0.05 ? "time" : "quote",
      };
    }
  }
  if (note.atSec > opts.durationSec + 0.05) {
    const at = Math.max(0, opts.durationSec - 0.05);
    return { atSec: at, how: "out_of_range" };
  }
  return {
    atSec: Math.min(note.atSec, opts.durationSec),
    endSec: note.endSec !== undefined ? Math.min(note.endSec, opts.durationSec) : undefined,
    how: "time",
  };
}

/** One sentence for the import result. */
export function importSummary(counts: { added: number; byQuote: number; outOfRange: number; skipped: number; resolved: number; duplicates?: number }, mismatch?: string): string {
  const parts = [`Imported ${counts.added} note${counts.added === 1 ? "" : "s"}`];
  if (counts.duplicates) parts.push(`${counts.duplicates} already imported, left unchanged`);
  if (counts.byQuote) parts.push(`${counts.byQuote} moved to where the words are spoken`);
  if (counts.outOfRange) parts.push(`${counts.outOfRange} past the end, placed at the end`);
  if (counts.resolved) parts.push(`${counts.resolved} already resolved, left out`);
  if (counts.skipped) parts.push(`${counts.skipped} without text or time, left out`);
  return parts.join(". ") + "." + (mismatch ? " " + mismatch : "");
}
