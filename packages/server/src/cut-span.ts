import type { CutRange, WordTiming } from "@vibe-edit/shared";

/** The shortest span the Studio can mark: a little under one frame at 60 fps. */
export const MIN_SPAN_SEC = 0.015;

const mid = (w: WordTiming) => (w.start + w.end) / 2;
const join = (ws: WordTiming[]) => ws.map((w) => w.word).join(" ").trim();
/** The words of a piece and a few on each side, as the cut list shows them. */
function textsFor(words: WordTiming[], start: number, end: number) {
  return {
    beforeText: join(words.filter((w) => mid(w) < start).slice(-6)),
    text: join(words.filter((w) => mid(w) >= start && mid(w) < end)),
    afterText: join(words.filter((w) => mid(w) >= end).slice(0, 6)),
  };
}

/**
 * Cut or keep any span of the source, even one inside a single range. Ranges that cross the
 * span edges are split, so the rest of each range keeps its state. Ranges stay contiguous and
 * in source order; durations and output starts are recomputed.
 */
export function applySpan(
  ranges: CutRange[],
  span: { srcStart: number; srcEnd: number; kept: boolean },
  words: WordTiming[] = [],
): CutRange[] {
  if (!ranges.length) throw new Error("This project has no cut yet. Make the first cut first.");
  const list = [...ranges].sort((a, b) => a.srcStart - b.srcStart);
  const lo = list[0].srcStart;
  const hi = list[list.length - 1].srcEnd;
  const start = Math.max(lo, Math.min(span.srcStart, span.srcEnd));
  const end = Math.min(hi, Math.max(span.srcStart, span.srcEnd));
  if (end - start < MIN_SPAN_SEC) throw new Error("Select a longer span. It must be at least one frame.");
  const used = new Set(list.map((r) => r.id));
  const fresh = (base: string) => {
    let n = 1;
    while (used.has(`${base}-${n}`)) n++;
    used.add(`${base}-${n}`);
    return `${base}-${n}`;
  };
  const out: CutRange[] = [];
  for (const r of list) {
    // Ranges outside the span, or already in the wanted state, stay whole.
    if (r.srcEnd <= start || r.srcStart >= end || r.kept === span.kept) {
      out.push({ ...r });
      continue;
    }
    const pieces: Array<{ a: number; b: number; inside: boolean }> = [];
    if (r.srcStart < start) pieces.push({ a: r.srcStart, b: start, inside: false });
    pieces.push({ a: Math.max(r.srcStart, start), b: Math.min(r.srcEnd, end), inside: true });
    if (r.srcEnd > end) pieces.push({ a: end, b: r.srcEnd, inside: false });
    const split = pieces.length > 1;
    pieces.forEach((piece, i) => {
      const changes = piece.inside && r.kept !== span.kept;
      const next: CutRange = {
        ...r,
        id: i === 0 ? r.id : fresh(r.id),
        srcStart: piece.a,
        srcEnd: piece.b,
      };
      if (piece.inside) {
        next.kept = span.kept;
        if (changes) {
          next.reason = span.kept ? "speech" : "trim";
          delete next.takeGroupId;
          delete next.takeIndex;
          delete next.takeCount;
          delete next.takeScore;
          delete next.takeReason;
          delete next.commandInstruction;
        }
      }
      if (split && words.length) Object.assign(next, textsFor(words, piece.a, piece.b));
      out.push(next);
    });
  }
  const cleaned = out.filter((x) => x.srcEnd - x.srcStart > 1e-4);
  if (!cleaned.some((r) => r.kept)) throw new Error("Keep at least one range.");
  let rec = 0;
  for (const x of cleaned) {
    x.srcStart = Number(x.srcStart.toFixed(6));
    x.srcEnd = Number(x.srcEnd.toFixed(6));
    x.duration = Number((x.srcEnd - x.srcStart).toFixed(6));
    x.recStart = Number(rec.toFixed(6));
    if (x.kept) rec += x.duration;
  }
  return cleaned;
}
