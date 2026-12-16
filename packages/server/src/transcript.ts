/**
 * Transcript edits that keep word timings whole: replace, delete, insert, merge and split.
 *
 * Every index refers to the transcript as it was before the call, so a list of edits can be
 * read straight from one vibe_get_transcript result. Hidden characters (zero-width spaces,
 * control characters) are removed from every saved word, and the text shown on cut ranges is
 * rebuilt from the new words.
 */

import type { CutRange, WordTiming } from "@vibe-edit/shared";

export type TranscriptOp = "replace" | "delete" | "insert" | "merge" | "split";

export interface TranscriptEdit {
  op?: TranscriptOp;
  index?: number;
  find?: string;
  replace?: string;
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
    const out: WordTiming = { word: p, start: round(start), end: round(end) };
    if (w.confidence !== undefined) out.confidence = w.confidence;
    return out;
  });
}

/**
 * Apply edits in one pass. Edits are resolved against the original indexes, then applied from
 * the end of the transcript backwards so an earlier edit never shifts a later one.
 */
export function applyTranscriptEdits(input: WordTiming[], edits: TranscriptEdit[]): TranscriptEditResult {
  const words = input.map((w) => ({ ...w }));
  const applied: string[] = [];
  const skipped: string[] = [];
  type Step = { index: number; order: number; run: () => number; note: string };
  const steps: Step[] = [];

  edits.forEach((e, order) => {
    const op: TranscriptOp = e.op ?? "replace";
    const at = e.index;
    const valid = (i: number | undefined): i is number => i !== undefined && i >= 0 && i < words.length;

    if (op === "replace" && at === undefined && e.find) {
      const target = stripPunct(e.find);
      const hits: number[] = [];
      words.forEach((w, i) => {
        if (e.startSec !== undefined && w.end < e.startSec) return;
        if (e.endSec !== undefined && w.start > e.endSec) return;
        if (w.word.toLowerCase() === e.find!.toLowerCase() || stripPunct(cleanWord(w.word)) === target) hits.push(i);
      });
      if (!hits.length) skipped.push(`"${e.find}" was not found.`);
      for (const i of hits) steps.push(replaceStep(i, order, e.replace ?? ""));
      return;
    }
    if (!valid(at)) {
      skipped.push(`${op} needs an index from 0 to ${Math.max(0, words.length - 1)}.`);
      return;
    }
    switch (op) {
      case "replace":
      case "split":
        if (e.replace === undefined) {
          skipped.push(`${op} at ${at} needs replace text.`);
          return;
        }
        steps.push(replaceStep(at, order, e.replace));
        return;
      case "delete": {
        const n = Math.max(1, Math.min(e.count ?? 1, words.length - at));
        steps.push({
          index: at, order, note: `Deleted ${n === 1 ? `word ${at}` : `words ${at} to ${at + n - 1}`}.`,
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
        steps.push({
          index: at, order, note: `Inserted "${text}" ${before ? "before" : "after"} word ${at}.`,
          run: () => {
            const ref = words[at];
            const prev = before ? words[at - 1] : ref;
            const next = before ? ref : words[at + 1];
            // Default timing: the gap between the neighbours, or a short slice of the reference word.
            let start = e.startSec ?? (before ? (prev ? prev.end : Math.max(0, ref.start - 0.2)) : ref.end);
            let end = e.endSec ?? (next ? next.start : ref.end + 0.2);
            if (end - start < 0.05) {
              // No gap: share the reference word's time.
              const mid = (ref.start + ref.end) / 2;
              if (before) {
                start = ref.start;
                end = mid;
                ref.start = round(mid);
              } else {
                start = mid;
                end = ref.end;
                ref.end = round(mid);
              }
            }
            const parts = text.split(" ");
            const fresh = splitTimed({ word: text, start: round(start), end: round(Math.max(end, start + 0.05)) }, parts);
            words.splice(before ? at : at + 1, 0, ...fresh);
            return fresh.length;
          },
        });
        return;
      }
      case "merge": {
        const n = Math.max(2, Math.min(e.count ?? 2, words.length - at));
        if (at + n > words.length || n < 2) {
          skipped.push(`merge at ${at} needs a following word.`);
          return;
        }
        steps.push({
          index: at, order, note: `Merged words ${at} to ${at + n - 1}.`,
          run: () => {
            const group = words.slice(at, at + n);
            const text = cleanWord(e.replace ?? group.map((w) => cleanWord(w.word)).join(""));
            const merged: WordTiming = { word: text, start: group[0].start, end: group[group.length - 1].end };
            const confs = group.map((w) => w.confidence).filter((c): c is number => typeof c === "number");
            if (confs.length) merged.confidence = Math.min(...confs);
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

  function replaceStep(i: number, order: number, replace: string): Step {
    const text = cleanWord(replace);
    if (!text) {
      return { index: i, order, note: `Deleted word ${i}.`, run: () => (words.splice(i, 1), 1) };
    }
    const parts = text.split(" ");
    return {
      index: i, order,
      note: parts.length > 1 ? `Split word ${i} into ${parts.length} words.` : `Word ${i} is now "${text}".`,
      run: () => {
        const w = words[i];
        if (parts.length === 1) {
          w.word = text;
          return 1;
        }
        words.splice(i, 1, ...splitTimed(w, parts));
        return parts.length;
      },
    };
  }

  // Later indexes first; for the same index keep the given order reversed so inserts stack in order.
  steps.sort((a, b) => b.index - a.index || b.order - a.order);
  let changed = 0;
  const notes = new Map<number, string>();
  for (const s of steps) {
    changed += s.run();
    notes.set(s.order * 100000 + s.index, s.note);
  }
  for (const key of [...notes.keys()].sort((a, b) => a - b)) applied.push(notes.get(key)!);

  // Clean every word on save, drop words left empty, keep times in order.
  const out: WordTiming[] = [];
  for (const w of words) {
    const text = cleanWord(w.word);
    if (text !== w.word) changed++;
    if (!text) continue;
    out.push({ ...w, word: text });
  }
  return { words: out, changed, applied, skipped };
}

/** Rebuild the text shown around each cut range from the current words (same rule as the cut engine). */
export function refreshRangeTexts(ranges: CutRange[], words: WordTiming[]): CutRange[] {
  const mid = (w: WordTiming) => (w.start + w.end) / 2;
  const join = (ws: WordTiming[]) => ws.map((w) => w.word).join(" ").trim();
  return ranges.map((r) => {
    const inside = words.filter((w) => mid(w) >= r.srcStart && mid(w) < r.srcEnd);
    const before = words.filter((w) => mid(w) < r.srcStart).slice(-6);
    const after = words.filter((w) => mid(w) >= r.srcEnd).slice(0, 6);
    return { ...r, beforeText: join(before), text: join(inside), afterText: join(after) };
  });
}
