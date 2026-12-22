import { NotFoundError } from "./errors.js";
import { keptRangeForWord, type CutRange, type ProjectState, type TakeGroup, type WordTiming } from "@vibe-edit/shared";

/** The shortest span when the frame rate is unknown: a little under one frame at 60 fps. */
export const MIN_SPAN_SEC = 0.015;

/** A kept piece shorter than this between two cuts plays as a flash. */
export const SLIVER_SEC = 0.08;

/**
 * Times given back to the tools may be rounded to the millisecond (38.967 for frame 1169 at 30 fps).
 * A time this close to a frame edge counts as that edge, so feeding a reported time back never moves
 * a frame. 0.6 ms covers millisecond rounding at any frame rate up to 120 fps.
 */
const FRAME_TOLERANCE_SEC = 0.0006;

export function edgeFrame(time: number, fps: number, down: boolean): number {
  const tolerance = fps * FRAME_TOLERANCE_SEC + 1e-9;
  return down ? Math.floor(time * fps + tolerance) : Math.ceil(time * fps - tolerance);
}

/** True when two cuts keep and remove exactly the same source time. */
export function sameCut(a: CutRange[], b: CutRange[]): boolean {
  const key = (rs: CutRange[]) => {
    const runs: Array<[number, number, boolean]> = [];
    for (const r of [...rs].sort((x, y) => x.srcStart - y.srcStart)) {
      const last = runs[runs.length - 1];
      if (last && last[2] === r.kept && Math.abs(last[1] - r.srcStart) <= 1e-6) last[1] = r.srcEnd;
      else runs.push([r.srcStart, r.srcEnd, r.kept]);
    }
    return runs.map(([s, e, k]) => `${s.toFixed(6)}-${e.toFixed(6)}-${k}`).join("|");
  };
  return key(a) === key(b);
}

/** Removed ranges that carry a decision of their own: a take, a marker, a filler or a hand trim. */
const DECISION_REASONS = new Set(["retake", "mistake", "command", "filler", "trim"]);

/**
 * Group removed ranges into decisions, as the engine does: a run of removed ranges between two kept
 * ones is one decision, and a take, marker, filler or trim in the run takes the pauses and breaths
 * next to it. Two different ones in the same run stay two decisions. Each removed range gets
 * decisionId and decisionReason; kept ranges carry neither.
 */
export function assignDecisions(ranges: CutRange[]): CutRange[] {
  type Run = { key: string | null; why: string | null; members: CutRange[] };
  const runs: Run[] = [];
  let current: Run | null = null;
  for (const r of ranges) {
    delete r.decisionId;
    delete r.decisionReason;
    if (r.kept) {
      current = null;
      continue;
    }
    const reason = r.reason ?? "silence";
    const key = DECISION_REASONS.has(reason) ? `${reason}|${r.takeGroupId ?? ""}|${r.takeIndex ?? ""}` : null;
    if (!current || (key && current.key && key !== current.key)) {
      current = { key, why: key ? reason : null, members: [] };
      runs.push(current);
    } else if (key && !current.key) {
      current.key = key;
      current.why = reason;
    }
    current.members.push(r);
  }
  for (const run of runs) {
    let why = run.why;
    if (!why) {
      const seconds = new Map<string, number>();
      for (const r of run.members) {
        const k = r.reason ?? "silence";
        seconds.set(k, (seconds.get(k) ?? 0) + (r.srcEnd - r.srcStart));
      }
      why = [...seconds.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    const id = `d-${run.members[0].id}`;
    for (const r of run.members) {
      r.decisionId = id;
      r.decisionReason = why;
    }
  }
  return ranges;
}

const norm = (w: string) => w.toLowerCase().replace(/[‘’]/g, "'").replace(/[^\p{L}\p{N}']+/gu, "");

function quietEdge(left: WordTiming, right: WordTiming): number {
  // Alignment permits 50 ms of label overlap. Share its midpoint for both edits.
  if (left.end - right.start > 0.05 + 1e-9) {
    throw new Error(
      `Word times overlap ("${left.word}" ${left.start.toFixed(3)}-${left.end.toFixed(3)} s and ` +
      `"${right.word}" ${right.start.toFixed(3)}-${right.end.toFixed(3)} s). Review the cut and set the boundary by time.`,
    );
  }
  return (left.end + right.start) / 2;
}

/** The quiet between word i-1 and word i: where a cut before word i belongs. */
export function edgeBefore(words: WordTiming[], i: number): number {
  const w = words[i];
  const prev = words[i - 1];
  if (!prev) return Math.max(0, w.start - 0.1);
  return quietEdge(prev, w);
}

/** The quiet between word j and word j+1: where a cut after word j belongs. */
export function edgeAfter(words: WordTiming[], j: number): number {
  const w = words[j];
  const next = words[j + 1];
  if (!next) return w.end + 0.1;
  return quietEdge(w, next);
}

/** Move a span edge that falls inside a word to the quiet beside that word, so no word is clipped. */
export function snapSpanToWords(span: { srcStart: number; srcEnd: number }, words: WordTiming[]): { srcStart: number; srcEnd: number } {
  const snap = (t: number) => {
    const i = words.findIndex((w) => w.start + 0.02 < t && t < w.end - 0.02);
    if (i < 0) return t;
    const w = words[i];
    return t - w.start < w.end - t ? edgeBefore(words, i) : edgeAfter(words, i);
  };
  return { srcStart: snap(span.srcStart), srcEnd: snap(span.srcEnd) };
}

/** How a tool names words: by their numbers, or by a phrase and which copy of it. */
export interface WordQuery {
  phrase?: string;
  occurrence?: number;
  nearSec?: number;
  startWord?: number;
  endWord?: number;
  /** Which copies of a phrase count: every one in the recording (default) or only those still in the cut. */
  occurrenceIn?: "recording" | "kept";
}

/**
 * Resolve word indices (startWord, endWord, text) by word numbers or phrase without computing
 * cut boundaries, so plan anchors do not fail on adjacent overlapping Whisper labels.
 *
 * A phrase is looked up in the whole recording, so occurrence 2 is the second time it was said even
 * when the first is already cut. With occurrenceIn "kept" and the cut ranges, it is looked up in
 * the words still in the cut, in the order the kept transcript reads.
 */
export function wordIndicesFor(
  words: WordTiming[],
  q: WordQuery,
  ranges: CutRange[] = [],
): { startWord: number; endWord: number; text: string } {
  if (!words.length) throw new Error("This project has no transcript yet. Make the first cut first.");
  let a: number;
  let b: number;
  if (q.startWord !== undefined) {
    a = q.startWord;
    b = q.endWord ?? q.startWord;
    if (a > b) [a, b] = [b, a];
    if (b >= words.length) throw new Error(`The transcript has ${words.length} words, numbered 0 to ${words.length - 1}.`);
  } else {
    const want = (q.phrase ?? "").split(/\s+/).map(norm).filter(Boolean);
    if (!want.length) throw new Error("Give the words to cut.");
    const inCut = q.occurrenceIn === "kept";
    const kept = ranges.filter((r) => r.kept);
    // The word numbers the phrase is matched in: all of them, or only the words the cut still plays.
    const pool = words.map((_, i) => i).filter((i) => !inCut || keptRangeForWord(kept, words[i]));
    const toks = pool.map((i) => norm(words[i].word));
    const hits: number[] = [];
    for (let i = 0; i + want.length <= toks.length; i++) {
      if (want.every((t, k) => toks[i + k] === t)) hits.push(i);
    }
    const where = inCut ? " in the current cut" : "";
    if (!hits.length) {
      throw new Error(inCut
        ? "That phrase is not in the current cut. Check the kept words with vibe_get_transcript, or leave out occurrenceIn to count the whole recording."
        : "That phrase is not in the transcript. Check the exact words with vibe_get_transcript.");
    }
    const start = (hit: number) => words[pool[hit]].start;
    let pick: number;
    if (q.occurrence !== undefined) {
      if (q.occurrence > hits.length) throw new Error(`That phrase is said ${hits.length} time(s)${where}. Pick an occurrence from 1 to ${hits.length}.`);
      pick = hits[q.occurrence - 1];
    } else if (q.nearSec !== undefined) {
      pick = hits.reduce((best, i) => (Math.abs(start(i) - q.nearSec!) < Math.abs(start(best) - q.nearSec!) ? i : best), hits[0]);
    } else if (hits.length > 1) {
      const at = hits.slice(0, 5).map((i) => `${start(i).toFixed(1)} s`).join(", ");
      throw new Error(`That phrase is said ${hits.length} times${where} (at ${at}). Pass occurrence or nearSec to pick one.`);
    } else {
      pick = hits[0];
    }
    a = pool[pick];
    b = pool[pick + want.length - 1];
    if (inCut) return { startWord: a, endWord: b, text: pool.slice(pick, pick + want.length).map((i) => words[i].word).join(" ").trim() };
  }
  return {
    startWord: a,
    endWord: b,
    text: words.slice(a, b + 1).map((w) => w.word).join(" ").trim(),
  };
}

/**
 * Find the words a cut or keep should cover: by word numbers (as vibe_get_transcript lists them) or
 * by a phrase. A phrase said more than once needs occurrence (1 = first) or nearSec.
 */
export function wordSpanFor(
  words: WordTiming[],
  q: WordQuery,
  ranges: CutRange[] = [],
): { startWord: number; endWord: number; srcStart: number; srcEnd: number; text: string } {
  const { startWord: a, endWord: b, text } = wordIndicesFor(words, q, ranges);
  return {
    startWord: a,
    endWord: b,
    srcStart: Number(edgeBefore(words, a).toFixed(6)),
    srcEnd: Number(edgeAfter(words, b).toFixed(6)),
    text,
  };
}

/**
 * Where a source span begins in a cut: the cut time of its first kept moment, on the clock the kept
 * transcript uses. Null when none of the span is in that cut.
 */
export function cutTimeOf(ranges: CutRange[], span: { srcStart: number; srcEnd: number }): number | null {
  let played = 0;
  for (const r of [...ranges].sort((x, y) => x.srcStart - y.srcStart)) {
    if (!r.kept) continue;
    if (r.srcEnd > span.srcStart + 1e-6 && r.srcStart < span.srcEnd - 1e-6) {
      return Number((played + Math.max(0, span.srcStart - r.srcStart)).toFixed(6));
    }
    played += r.srcEnd - r.srcStart;
  }
  return null;
}

/** A decision on a suggested range keeps the reason but retires the suggestion. */
export function decideRange(r: CutRange, kept: boolean): void {
  r.kept = kept;
  delete r.proposed;
  delete r.proposal;
}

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
 *
 * With the source frame rate, the span edges move onto whole frames in the direction that keeps
 * more picture (a keep grows outward, a cut shrinks inward), a piece of a split range shorter than
 * one frame joins the span instead of being left behind, and a kept piece that would still be
 * shorter than one frame after touching kept pieces merge is refused: the render would drop it.
 */
export function applySpan(
  ranges: CutRange[],
  span: { srcStart: number; srcEnd: number; kept: boolean },
  words: WordTiming[] = [],
  opts: { fps?: number } = {},
): CutRange[] {
  return applySpanWithBounds(ranges, span, words, opts).ranges;
}

/** Include the actual frame edges so a caller can report the exact span it applied. */
export function applySpanWithBounds(
  ranges: CutRange[],
  span: { srcStart: number; srcEnd: number; kept: boolean },
  words: WordTiming[] = [],
  opts: { fps?: number } = {},
) {
  if (!ranges.length) throw new Error("This project has no cut yet. Make the first cut first.");
  const list = [...ranges].sort((a, b) => a.srcStart - b.srcStart);
  const lo = list[0].srcStart;
  const hi = list[list.length - 1].srcEnd;
  const fps = opts.fps && Number.isFinite(opts.fps) && opts.fps > 1 ? opts.fps : 0;
  const frame = fps ? 1 / fps : MIN_SPAN_SEC;
  const frameText = fps ? `one frame (${Math.round(frame * 1000)} ms at ${Number(fps.toFixed(3))} fps)` : "one frame";
  let start = Math.max(lo, Math.min(span.srcStart, span.srcEnd));
  let end = Math.min(hi, Math.max(span.srcStart, span.srcEnd));
  if (fps) {
    // Recover frame indices from rounded seconds before rounding inward or outward.
    const first = edgeFrame(start, fps, span.kept);
    const stop = edgeFrame(end, fps, !span.kept);
    if (stop <= first) throw new Error(`Select a longer span. It must be at least ${frameText}.`);
    start = Math.max(lo, first / fps);
    end = Math.min(hi, stop / fps);
    // A split that would leave less than a frame of a changing range joins that sliver to the span.
    for (const r of list) {
      if (r.kept === span.kept) continue;
      if (r.srcStart < start && start < r.srcEnd && start - r.srcStart < frame - 1e-6) start = r.srcStart;
      if (r.srcStart < end && end < r.srcEnd && r.srcEnd - end < frame - 1e-6) end = r.srcEnd;
    }
  }
  if (end - start < frame - 1e-6) throw new Error(`Select a longer span. It must be at least ${frameText}.`);
  const used = new Set(list.map((r) => r.id));
  const fresh = (base: string) => {
    let n = 1;
    while (used.has(`${base}-${n}`)) n++;
    used.add(`${base}-${n}`);
    return `${base}-${n}`;
  };
  const out: CutRange[] = [];
  const restored = new Set<string>();
  for (const r of list) {
    // Ranges outside the span, or already in the wanted state, stay whole.
    if (r.srcEnd <= start || r.srcStart >= end || r.kept === span.kept) {
      out.push({ ...r });
      continue;
    }
    if (span.kept && r.decisionId) restored.add(r.decisionId);
    const pieces: Array<{ a: number; b: number; inside: boolean }> = [];
    if (r.srcStart < start) pieces.push({ a: r.srcStart, b: start, inside: false });
    pieces.push({ a: Math.max(r.srcStart, start), b: Math.min(r.srcEnd, end), inside: true });
    if (r.srcEnd > end) pieces.push({ a: end, b: r.srcEnd, inside: false });
    const split = pieces.length > 1;
    pieces.forEach((piece, i) => {
      const next: CutRange = {
        ...r,
        id: i === 0 ? r.id : fresh(r.id),
        srcStart: piece.a,
        srcEnd: piece.b,
      };
      if (piece.inside) {
        decideRange(next, span.kept);
        if (!r.proposed || span.kept) {
          next.reason = span.kept ? "speech" : "trim";
          delete next.takeGroupId;
          delete next.takeIndex;
          delete next.takeCount;
          delete next.takeScore;
          delete next.takeReason;
          delete next.commandInstruction;
          delete next.reviewNote;
        }
      }
      if (split && words.length) Object.assign(next, textsFor(words, piece.a, piece.b));
      out.push(next);
    });
  }
  const cleaned = out.filter((x) => x.srcEnd - x.srcStart > 1e-4);
  const sliversMerged = span.kept ? [] : cutSlivers(cleaned, start, end, words);
  if (!cleaned.some((r) => r.kept)) throw new Error("Keep at least one range.");
  if (fps) {
    // Touching kept pieces play as one; a kept run shorter than a frame would vanish at render.
    let runStart: number | null = null;
    let runEnd = 0;
    const check = () => {
      if (runStart !== null && runEnd - runStart < frame - 1e-6) {
        throw new Error(`That leaves a kept piece shorter than ${frameText}, which the render drops. Select a span that reaches the kept footage next to it.`);
      }
    };
    for (const x of cleaned) {
      if (x.kept && runStart !== null && Math.abs(x.srcStart - runEnd) <= 1e-4) {
        runEnd = x.srcEnd;
      } else if (x.kept) {
        check();
        runStart = x.srcStart;
        runEnd = x.srcEnd;
      } else {
        check();
        runStart = null;
      }
    }
    check();
  }
  let rec = 0;
  for (const x of cleaned) {
    // An explicit restoration chooses how much of this pause to keep. Retire its hint on both fragments.
    if (x.decisionId && restored.has(x.decisionId) && (x.reason === "silence" || x.reason === "breath")) {
      delete x.reviewNote;
    }
    x.srcStart = Number(x.srcStart.toFixed(6));
    x.srcEnd = Number(x.srcEnd.toFixed(6));
    x.duration = Number((x.srcEnd - x.srcStart).toFixed(6));
    x.recStart = Number(rec.toFixed(6));
    if (x.kept) rec += x.duration;
  }
  return {
    ranges: assignDecisions(cleaned),
    srcStart: Number(start.toFixed(6)),
    srcEnd: Number(end.toFixed(6)),
    sliversMerged,
  };
}

/**
 * A cut that leaves a kept piece shorter than SLIVER_SEC between itself and another cut takes that
 * piece too, unless the piece holds the middle of a word: a flash of picture with no word in it is
 * never wanted. Returns the source spans it removed.
 */
function cutSlivers(list: CutRange[], start: number, end: number, words: WordTiming[]): Array<{ srcStart: number; srcEnd: number }> {
  const merged: Array<{ srcStart: number; srcEnd: number }> = [];
  let i = 0;
  while (i < list.length) {
    if (!list[i].kept) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < list.length && list[j + 1].kept && Math.abs(list[j + 1].srcStart - list[j].srcEnd) <= 1e-4) j++;
    const a = list[i].srcStart;
    const b = list[j].srcEnd;
    const between = i > 0 && j < list.length - 1 && !list[i - 1].kept && !list[j + 1].kept;
    const touches = Math.abs(a - end) <= 1e-4 || Math.abs(b - start) <= 1e-4;
    const hasWord = words.some((w) => {
      const m = (w.start + w.end) / 2;
      return m > a && m < b;
    });
    if (between && touches && b - a < SLIVER_SEC - 1e-6 && !hasWord) {
      for (let k = i; k <= j; k++) {
        decideRange(list[k], false);
        list[k].reason = "trim";
        delete list[k].takeGroupId;
        delete list[k].takeIndex;
        delete list[k].takeCount;
        delete list[k].takeScore;
        delete list[k].takeReason;
      }
      merged.push({ srcStart: Number(a.toFixed(6)), srcEnd: Number(b.toFixed(6)) });
    }
    i = j + 1;
  }
  return merged;
}

/** A source time on its frame grid: the frame number and the time to six decimals. */
export function frameTime(t: number, fps?: number): { sec: number; frame?: number } {
  if (!fps || !Number.isFinite(fps) || fps <= 1) return { sec: Number(t.toFixed(6)) };
  const frame = Math.round(t * fps);
  return Math.abs(frame / fps - t) <= FRAME_TOLERANCE_SEC ? { sec: Number((frame / fps).toFixed(6)), frame } : { sec: Number(t.toFixed(6)) };
}

/** Kept seconds of a cut. */
export function keptSeconds(ranges: CutRange[]): number {
  return Number(ranges.reduce((s, r) => s + (r.kept ? r.srcEnd - r.srcStart : 0), 0).toFixed(3));
}

/**
 * What a cut edit changed, without the whole project: the source spans that flipped between kept and
 * cut (frame numbers too when the frame rate is known) and the output length before and after.
 */
export function cutChange(before: CutRange[], after: CutRange[], fps?: number) {
  const edges = [...new Set([...before, ...after].flatMap((r) => [r.srcStart, r.srcEnd]))].sort((x, y) => x - y);
  const keptAt = (rs: CutRange[], t: number) => rs.some((r) => r.kept && r.srcStart <= t && t < r.srcEnd);
  const runs: Array<{ a: number; b: number; kept: boolean }> = [];
  for (let k = 0; k + 1 < edges.length; k++) {
    const a = edges[k];
    const b = edges[k + 1];
    if (b - a <= 1e-6) continue;
    const m = (a + b) / 2;
    const now = keptAt(after, m);
    if (now === keptAt(before, m)) continue;
    const last = runs[runs.length - 1];
    if (last && last.kept === now && Math.abs(last.b - a) <= 1e-6) last.b = b;
    else runs.push({ a, b, kept: now });
  }
  const changed = runs.map(({ a, b, kept }) => {
    const s = frameTime(a, fps);
    const e = frameTime(b, fps);
    return {
      srcStart: s.sec,
      srcEnd: e.sec,
      ...(s.frame !== undefined && e.frame !== undefined ? { startFrame: s.frame, endFrame: e.frame } : {}),
      now: kept ? ("kept" as const) : ("cut" as const),
    };
  });
  return { changed, durationSec: { before: keptSeconds(before), after: keptSeconds(after) } };
}

/** Kept pieces shorter than SLIVER_SEC near a source span, as review items. */
export function sliversNear(ranges: CutRange[], start: number, end: number, reach = 1.5) {
  const items: Array<{ srcSec: number; kind: "sliver"; severity: "fix"; message: string }> = [];
  const list = [...ranges].sort((x, y) => x.srcStart - y.srcStart);
  let i = 0;
  while (i < list.length) {
    if (!list[i].kept) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < list.length && list[j + 1].kept && Math.abs(list[j + 1].srcStart - list[j].srcEnd) <= 1e-4) j++;
    const a = list[i].srcStart;
    const b = list[j].srcEnd;
    if (b - a < SLIVER_SEC - 1e-6 && b >= start - reach && a <= end + reach) {
      items.push({
        srcSec: Number(a.toFixed(3)),
        kind: "sliver",
        severity: "fix",
        message: `Only ${(b - a).toFixed(3)} s kept here, which plays as a flash. Cut it (vibe_cut_span ${a.toFixed(6)} to ${b.toFixed(6)}) or keep the footage next to it.`,
      });
    }
    i = j + 1;
  }
  return items;
}

/** One edge of a cut: where it may go, for the engine to put it on the quietest frame. */
export interface EdgeWindow {
  t: number;
  lo: number;
  hi: number;
  center: number;
  round: "up" | "down" | "nearest";
  mode: "min" | "keep";
  /** When no frame between lo and hi is quiet, the edge may look this far outside (labels off). */
  reach?: number;
  /** The time a person gave: the edge never moves to a louder frame than this one. */
  from?: number;
  /** A move outside the window never puts the edge before minT or after maxT. */
  minT?: number;
  maxT?: number;
}

/** How far outside the label gap a word-cut edge may look for the quiet the sound shows. */
export const LABEL_REACH_SEC = 0.15;

/**
 * The window for a cut edge between two words: from just before the first word's labelled end to
 * just after the next word's labelled start, never past either word's middle. Word labels are
 * often short of the sound, so the quiet is measured in this window instead of trusted to the
 * labels. A long pause looks only near its middle.
 */
export function gapWindow(
  left: WordTiming | undefined,
  right: WordTiming | undefined,
  bounds: { lo: number; hi: number },
  t?: number,
): Omit<EdgeWindow, "round" | "mode"> {
  const SLACK = 0.08;
  const LONG = 0.6;
  let lo: number;
  let hi: number;
  let center: number;
  if (left && right) {
    const g0 = Math.min(left.end, right.start);
    const g1 = Math.max(left.end, right.start);
    center = (left.end + right.start) / 2;
    lo = Math.max(mid(left), g0 - SLACK);
    hi = Math.min(mid(right), g1 + SLACK);
    if (hi - lo > LONG) {
      lo = Math.max(lo, center - LONG / 2);
      hi = Math.min(hi, center + LONG / 2);
    }
  } else if (right) {
    center = Math.max(bounds.lo, right.start - 0.1);
    lo = Math.max(bounds.lo, right.start - 0.4);
    hi = Math.min(mid(right), right.start + SLACK);
  } else if (left) {
    center = Math.min(bounds.hi, left.end + 0.1);
    lo = Math.max(mid(left), left.end - SLACK);
    hi = Math.min(bounds.hi, left.end + 0.4);
  } else {
    center = t ?? bounds.lo;
    lo = center;
    hi = center;
  }
  lo = Math.max(bounds.lo, lo);
  hi = Math.min(bounds.hi, Math.max(hi, lo));
  return { t: t ?? Math.min(hi, Math.max(lo, center)), lo, hi, center: Math.min(hi, Math.max(lo, center)) };
}

/**
 * The two edge windows for cutting (or keeping) words a to b, as vibe_cut_words picks them. When
 * the labels are off, an edge may look outside its window, but never past the middle of the words
 * it must cover: quiet found there belongs to another gap.
 */
export function wordEdgeWindows(words: WordTiming[], a: number, b: number, kept: boolean, bounds: { lo: number; hi: number }): [EdgeWindow, EdgeWindow] {
  const first = gapWindow(words[a - 1], words[a], bounds);
  const last = gapWindow(words[b], words[b + 1], bounds);
  return [
    { ...first, round: kept ? "down" : "up", mode: "min", reach: LABEL_REACH_SEC, maxT: mid(words[a]) },
    { ...last, round: kept ? "up" : "down", mode: "min", reach: LABEL_REACH_SEC, minT: mid(words[b]) },
  ];
}

/**
 * The edge windows of a word cut narrowed so that, on whole frames, the start edge falls at or
 * before the first word's middle and the end edge after the last word's middle: a cut ending on a
 * word's middle keeps that word, because the kept footage starts there. Null when a window has no
 * room for that.
 */
export function wordEdgeWindowsPastMiddle(words: WordTiming[], a: number, b: number, bounds: { lo: number; hi: number }): [EdgeWindow, EdgeWindow] | null {
  const [first, last] = wordEdgeWindows(words, a, b, false, bounds);
  // Frame edges within FRAME_TOLERANCE_SEC of a limit count as on it, so stay twice that far away.
  const before = mid(words[a]) - 2 * FRAME_TOLERANCE_SEC;
  const after = mid(words[b]) + 2 * FRAME_TOLERANCE_SEC;
  const hi = Math.min(first.hi, before);
  const lo = Math.max(last.lo, after);
  if (hi < first.lo || lo > last.hi) return null;
  const clamp = (t: number, x: number, y: number) => Math.min(y, Math.max(x, t));
  return [
    { ...first, hi, t: clamp(first.t, first.lo, hi), center: clamp(first.center, first.lo, hi), maxT: before },
    { ...last, lo, t: clamp(last.t, lo, last.hi), center: clamp(last.center, lo, last.hi), minT: after },
  ];
}

/**
 * Both measured edges of a word cut, checked together: the span runs forward and reaches the
 * middle of the first and the last word it must cover. Returns why not, or null when it does.
 */
export function wordEdgesMiss(words: WordTiming[], a: number, b: number, edges: [number, number], fps?: number): string | null {
  const frame = fps && Number.isFinite(fps) && fps > 1 ? 1 / fps : MIN_SPAN_SEC;
  const [s, e] = edges;
  if (e - s < frame - 1e-6) return "the two edges cross or meet";
  if (s > mid(words[a]) + FRAME_TOLERANCE_SEC) return `the start edge at ${s.toFixed(3)} s is past the middle of "${words[a].word}"`;
  if (e < mid(words[b]) - FRAME_TOLERANCE_SEC) return `the end edge at ${e.toFixed(3)} s is before the middle of "${words[b].word}"`;
  return null;
}

/**
 * The window for a span edge given by time, as vibe_cut_span with snap "words" moves it. An edge
 * inside a word moves to the quietest frame in the gap on its nearer side; an edge between words
 * stays where it is when that is quiet, and otherwise moves to the quietest frame in that gap.
 */
export function spanEdgeWindow(words: WordTiming[], t: number, side: "start" | "end", kept: boolean, bounds: { lo: number; hi: number }): EdgeWindow {
  const round = side === "start" ? (kept ? "down" : "up") : kept ? "up" : "down";
  const i = words.findIndex((w) => w.start + 0.02 < t && t < w.end - 0.02);
  if (i >= 0) {
    const w = words[i];
    const g = t - w.start < w.end - t ? gapWindow(words[i - 1], w, bounds) : gapWindow(w, words[i + 1], bounds);
    return { ...g, round, mode: "min", from: t };
  }
  let k = -1;
  words.forEach((w, n) => {
    if (mid(w) <= t) k = n;
  });
  const g = gapWindow(words[k], words[k + 1], bounds, t);
  return { ...g, lo: Math.min(g.lo, t), hi: Math.max(g.hi, t), t, round, mode: "keep", from: t };
}

/**
 * Keep both takes of a proposed (or decided) take group: every take goes back in the cut, the
 * proposal is retired and the group is marked rejected so it is not offered again.
 */
export function rejectTakeInState(p: ProjectState, groupId: string): { cutRanges: CutRange[]; takeGroups: TakeGroup[]; restored: number } {
  const groups = (p.takeGroups ?? []).map((g) => ({ ...g, takes: g.takes.map((t) => ({ ...t })) }));
  const group = groups.find((g) => g.id === groupId);
  if (!group) throw new NotFoundError(`take group ${groupId} not found. List groups with vibe_get_project { include: ["takeGroups"] }.`);
  if (group.rejected) throw new Error(`take group ${groupId} is already rejected: every take is in the cut.`);
  let restored = 0;
  const ranges = p.cutRanges.map((r) => ({ ...r }));
  for (const r of ranges) {
    if (r.takeGroupId !== groupId) continue;
    if (!r.kept && (r.reason === "retake" || r.reason === "mistake")) {
      restored++;
      decideRange(r, true);
      r.reason = "speech";
    } else {
      decideRange(r, r.kept);
    }
    delete r.reviewNote;
  }
  delete group.proposed;
  delete group.selectedIndex;
  delete group.selectedTake;
  group.rejected = true;
  for (const t of group.takes) t.selected = true;
  let rec = 0;
  for (const r of ranges) {
    r.duration = Number((r.srcEnd - r.srcStart).toFixed(6));
    r.recStart = Number(rec.toFixed(6));
    if (r.kept) rec += r.duration;
  }
  return { cutRanges: assignDecisions(ranges), takeGroups: groups, restored };
}

/**
 * Split ranges at the given source times without changing what is kept, so a span gets ranges of
 * its own. Pieces keep the labels of the range they came from.
 */
export function splitAt(ranges: CutRange[], times: number[], words: WordTiming[] = []): CutRange[] {
  const used = new Set(ranges.map((r) => r.id));
  const fresh = (base: string) => {
    let n = 1;
    while (used.has(`${base}-${n}`)) n++;
    used.add(`${base}-${n}`);
    return `${base}-${n}`;
  };
  const out: CutRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.srcStart - b.srcStart)) {
    const cuts = times.filter((t) => t > r.srcStart + 1e-4 && t < r.srcEnd - 1e-4).sort((a, b) => a - b);
    const edges = [r.srcStart, ...cuts, r.srcEnd];
    edges.slice(0, -1).forEach((a, k) => {
      const b = edges[k + 1];
      const piece: CutRange = { ...r, id: k === 0 ? r.id : fresh(r.id), srcStart: a, srcEnd: b, duration: Number((b - a).toFixed(6)) };
      if (cuts.length && words.length) Object.assign(piece, textsFor(words, a, b));
      out.push(piece);
    });
  }
  return out;
}
