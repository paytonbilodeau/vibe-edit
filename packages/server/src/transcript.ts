/**
 * Transcript edits that keep word timings whole: replace, delete, insert, merge and split.
 *
 * Every index refers to the transcript as it was before the call, so a list of edits can be
 * read straight from one vibe_get_transcript result. Hidden characters (zero-width spaces,
 * control characters) are removed from every saved word, and the text shown on cut ranges is
 * rebuilt from the new words.
 */

import type { CutRange, WordTiming } from "@vibe-edit/shared";

export type TranscriptOp = "replace" | "delete" | "insert" | "merge" | "split" | "dismiss";

export interface TranscriptEdit {
  op?: TranscriptOp;
  kind?: string;
  reason?: string;
  index?: number;
  find?: string;
  replace?: string;
  replacement?: string;
  /** For insert: the new word(s); "before" or "after" the index (default after). */
  text?: string;
  position?: "before" | "after";
  /** For delete and merge: how many words from index (delete 1, merge 2 by default). */
  count?: number;
  startSec?: number;
  endSec?: number;
}

export interface TranscriptEditResult {
  words: WordTiming[];
  changed: number;
  /** One plain line per applied edit, in the order given. */
  applied: string[];
  /** Edits that could not be applied, with the reason. */
  skipped: string[];
}

// Zero-width and joiner characters, the byte-order mark and soft hyphen, plus C0/C1 control characters.
const HIDDEN = /[\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff\u00ad\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Remove hidden characters and collapse runs of white space. */
export function cleanWord(text: string): string {
  return text.replace(HIDDEN, "").replace(/\s+/g, " ").trim();
}

function stripPunct(text: string): string {
  return text.replace(/[.,!?;:]+$/, "").toLowerCase();
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** Issue kinds about the cut around a word, not its text: their dismissal holds for that cut only. */
export const CUT_SCOPED_ISSUES: ReadonlySet<string> = new Set(["silent_word", "cut_edge_word"]);
/** Word labels can end before the voice does; the check looks this far past each side of a word. */
const NEAR_WORD_SEC = 0.1;

/**
 * The kept source spans next to a word, as text: what a silent_word or cut_edge_word dismissal was
 * checked against. Touching kept ranges count as one span, as they play.
 */
export function keptSpansNear(ranges: readonly CutRange[], w: WordTiming): string {
  if (!ranges.length) return "uncut";
  const a = w.start - NEAR_WORD_SEC;
  const b = w.end + NEAR_WORD_SEC;
  const spans: Array<[number, number]> = [];
  for (const r of [...ranges].sort((x, y) => x.srcStart - y.srcStart)) {
    if (!r.kept) continue;
    const last = spans[spans.length - 1];
    if (last && Math.abs(r.srcStart - last[1]) <= 1e-4) last[1] = Math.max(last[1], r.srcEnd);
    else spans.push([r.srcStart, r.srcEnd]);
  }
  return spans.filter(([s, e]) => s < b && e > a).map(([s, e]) => `${Math.max(s, a).toFixed(3)}-${Math.min(e, b).toFixed(3)}`).join(",");
}

/**
 * Words as the transcript check should read them: a silent_word or cut_edge_word dismissal whose
 * kept spans changed since it was dismissed no longer applies. Text dismissals stay.
 */
export function wordsForCheck(words: readonly WordTiming[], ranges: readonly CutRange[]): WordTiming[] {
  return words.map((w) => {
    const kinds = Object.keys(w.dismissedIssues ?? {}).filter((k) => CUT_SCOPED_ISSUES.has(k));
    const stale = kinds.filter((k) => w.dismissedCut?.[k] !== keptSpansNear(ranges, w));
    if (!stale.length) return w;
    const dismissedIssues = Object.fromEntries(Object.entries(w.dismissedIssues ?? {}).filter(([k]) => !stale.includes(k)));
    return { ...w, dismissedIssues };
  });
}

/** Split one timed word into several, sharing its time by letter count so highlights stay aligned. */
function splitTimed(w: WordTiming, parts: string[]): WordTiming[] {
  const total = parts.reduce((n, p) => n + Math.max(1, p.length), 0);
  const span = Math.max(0, w.end - w.start);
  let t = w.start;
  return parts.map((p, i) => {
    const share = (span * Math.max(1, p.length)) / total;
    const start = t;
    const end = i === parts.length - 1 ? w.end : t + share;
    t = end;
    return { word: p, start: round(start), end: round(end) };
  });
}

/**
 * Apply edits in one pass. Edits are resolved against the original indexes, then applied from
 * the end of the transcript backwards so an earlier edit never shifts a later one.
 */
export function applyTranscriptEdits(input: WordTiming[], edits: TranscriptEdit[], ranges: readonly CutRange[] = []): TranscriptEditResult {
  const words = input.map((w) => ({ ...w }));
  const applied: string[] = [];
  const skipped: string[] = [];
  let changed = 0;
  type Step = { index: number; count?: number; run: () => number };
  const inserts = new Map<number, { text: string; before: boolean; start?: number; end?: number }[]>();
  const steps: Step[] = [];

  edits.forEach((edit) => {
    const e = { ...edit, replace: edit.replace ?? edit.replacement };
    if (e.find !== undefined && e.replace === undefined) {
      throw new Error("Find needs replacement text. Use an empty string to delete matches.");
    }
    const op: TranscriptOp = e.op ?? "replace";
    const at = e.index;
    const valid = (i: number | undefined): i is number => i !== undefined && Number.isInteger(i) && i >= 0 && i < words.length;

    if (op === "replace" && at === undefined && e.find) {
      const target = stripPunct(e.find);
      const hits: number[] = [];
      words.forEach((w, i) => {
        if (e.startSec !== undefined && w.end < e.startSec) return;
        if (e.endSec !== undefined && w.start > e.endSec) return;
        if (w.word.toLowerCase() === e.find!.toLowerCase() || stripPunct(cleanWord(w.word)) === target) hits.push(i);
      });
      if (!hits.length) skipped.push(`"${e.find}" was not found.`);
      for (const i of hits) steps.push(replaceStep(i, e.replace!));
      return;
    }
    if (!valid(at)) {
      skipped.push(`${op} needs an index from 0 to ${Math.max(0, words.length - 1)}.`);
      return;
    }
    switch (op) {
      case "dismiss": {
        const kind = e.kind;
        if (!kind) throw new Error("Give the issue kind from vibe_check_transcript.");
        const reason = cleanWord(e.reason ?? "") || "Reviewed";
        applied.push(`Dismissed ${kind} on word ${at}. ${reason}`);
        const word = words[at];
        // Checked by ear on this cut: a new cut next to the word checks it again.
        const cut = CUT_SCOPED_ISSUES.has(kind) ? keptSpansNear(ranges, word) : undefined;
        // One dismissal is one changed word, whether its reason, its cut or both are new.
        if (word.dismissedIssues?.[kind] !== reason || (cut !== undefined && word.dismissedCut?.[kind] !== cut)) changed++;
        word.dismissedIssues = { ...word.dismissedIssues, [kind]: reason };
        if (cut !== undefined) word.dismissedCut = { ...word.dismissedCut, [kind]: cut };
        return;
      }
      case "replace":
      case "split":
        if (e.replace === undefined) {
          skipped.push(`${op} at ${at} needs replace text.`);
          return;
        }
        steps.push(replaceStep(at, e.replace));
        return;
      case "delete": {
        const n = Math.max(1, Math.min(e.count ?? 1, words.length - at));
        applied.push(`Deleted ${n === 1 ? `word ${at}` : `words ${at} to ${at + n - 1}`}.`);
        steps.push({
          index: at, count: n,
          run: () => {
            words.splice(at, n);
            return n;
          },
        });
        return;
      }
      case "insert": {
        const text = cleanWord(e.text ?? e.replace ?? "");
        if (!text) {
          skipped.push(`insert at ${at} needs text.`);
          return;
        }
        const before = e.position === "before";
        const boundary = before ? at : at + 1;
        const group = inserts.get(boundary) ?? [];
        group.push({ text, before, start: e.startSec, end: e.endSec });
        inserts.set(boundary, group);
        applied.push(`Inserted "${text}" ${before ? "before" : "after"} word ${at}.`);
        return;
      }
      case "merge": {
        const n = Math.max(2, Math.min(e.count ?? 2, words.length - at));
        if (at + n > words.length || n < 2) {
          skipped.push(`merge at ${at} needs a following word.`);
          return;
        }
        applied.push(`Merged words ${at} to ${at + n - 1}.`);
        steps.push({
          index: at, count: n,
          run: () => {
            const group = words.slice(at, at + n);
            const text = cleanWord(e.replace ?? group.map((w) => cleanWord(w.word)).join(""));
            const merged: WordTiming = { word: text, start: group[0].start, end: group[group.length - 1].end };
            words.splice(at, n, merged);
            return n;
          },
        });
        return;
      }
      default:
        skipped.push(`Unknown op "${String(op)}".`);
    }
  });

  function replaceStep(i: number, replace: string): Step {
    const text = cleanWord(replace);
    if (!text) {
      applied.push(`Deleted word ${i}.`);
      return { index: i, run: () => (words.splice(i, 1), 1) };
    }
    const parts = text.split(" ");
    applied.push(parts.length > 1 ? `Split word ${i} into ${parts.length} words.` : `Word ${i} is now "${text}".`);
    return {
      index: i,
      run: () => {
        const w = words[i];
        if (parts.length === 1) {
          words[i] = { word: text, start: w.start, end: w.end };
          return 1;
        }
        words.splice(i, 1, ...splitTimed(w, parts));
        return parts.length;
      },
    };
  }

  // Insertions belong to gaps, so "after i" and "before i + 1" share one ordered group.
  for (const [index, group] of inserts) {
    const prev = input[index - 1];
    const next = input[index];
    const left = prev?.end ?? 0;
    const right = next?.start ?? Infinity;
    const explicit = group.some(item => item.start !== undefined || item.end !== undefined);
    const timed: WordTiming[] = [];
    if (explicit) {
      let cursor = left;
      for (const item of group) {
        const start = item.start ?? cursor;
        const end = item.end ?? (next ? right : start + 0.2);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < cursor || end > right || round(end) <= round(start)) {
          throw new Error("Insert times must fit the gap between the original words, in order.");
        }
        timed.push(...splitTimed({ word: item.text, start, end }, item.text.split(" ")));
        cursor = end;
      }
    }
    steps.push({
      index, count: 0,
      run: () => {
        if (!explicit) {
          let start = prev ? left : Math.max(0, right - 0.2);
          let end = next ? right : left;
          if (end - start < 0.05) {
            // With no gap, borrow time only from a word that survived this batch.
            const borrowNext = (group[0].before || !index) && words[index];
            const ref = borrowNext ? words[index] : words[index - 1];
            if (!ref) throw new Error("No time left for this insert. Give explicit times.");
            const mid = round((ref.start + ref.end) / 2);
            start = borrowNext ? ref.start : mid;
            end = borrowNext ? mid : ref.end;
            if (borrowNext) ref.start = mid;
            else ref.end = mid;
          }
          const text = group.map(item => item.text).join(" ");
          timed.push(...splitTimed({ word: text, start, end }, text.split(" ")));
        }
        if (timed.some(w => w.end <= w.start)) throw new Error("The gap is too short for these words.");
        words.splice(index, 0, ...timed);
        return timed.length;
      },
    });
  }

  // A boundary may touch either end of an edit, but it cannot fall inside a consumed span.
  steps.sort((a, b) => a.index - b.index || (a.count ?? 1) - (b.count ?? 1));
  let end = 0;
  for (const step of steps) {
    if (step.index < end) throw new Error(`Transcript edits overlap at word ${step.index}. Edit that span once.`);
    end = step.index + (step.count ?? 1);
  }
  for (const step of steps.reverse()) changed += step.run();

  // Clean every word on save, drop words left empty, keep times in order.
  const out: WordTiming[] = [];
  for (const w of words) {
    const text = cleanWord(w.word);
    if (text !== w.word) changed++;
    if (!text) continue;
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end) || w.start < 0 || w.end < w.start ||
        (out.length && w.start < out[out.length - 1].start)) {
      throw new Error("Transcript times are out of order. Check the inserted words.");
    }
    out.push({ ...w, word: text });
  }
  return { words: out, changed, applied, skipped };
}

/** Rebuild the text shown around each cut range from the current words (same rule as the cut engine). */
export function refreshRangeTexts(ranges: CutRange[], words: WordTiming[]): CutRange[] {
  const mid = (w: WordTiming) => (w.start + w.end) / 2;
  const join = (ws: WordTiming[]) => ws.map((w) => w.word).join(" ").trim();
  const times = words.map(mid);
  const ordered = times.every((time, i) => !i || time >= times[i - 1]);
  const lowerBound = (time: number) => {
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const i = (lo + hi) >>> 1;
      if (times[i] < time) lo = i + 1;
      else hi = i;
    }
    return lo;
  };
  return ranges.map((r) => {
    // Overlapping imports can have out-of-order midpoints. Preserve their transcript order.
    if (!ordered) {
      const before = words.filter((_, i) => times[i] < r.srcStart).slice(-6);
      const inside = words.filter((_, i) => times[i] >= r.srcStart && times[i] < r.srcEnd);
      const after = words.filter((_, i) => times[i] >= r.srcEnd).slice(0, 6);
      return { ...r, beforeText: join(before), text: join(inside), afterText: join(after) };
    }
    const start = lowerBound(r.srcStart), end = lowerBound(r.srcEnd);
    return {
      ...r, beforeText: join(words.slice(Math.max(0, start - 6), start)),
      text: join(words.slice(start, end)), afterText: join(words.slice(end, end + 6)),
    };
  });
}
