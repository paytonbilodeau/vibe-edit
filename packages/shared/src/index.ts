export * from "./types.js";
export * from "./notesImport.js";
export * from "./jobNotes.js";

import type { ProjectState, FeedbackNote } from "./types.js";

/** Version restores assign a new ID to the same media. Other edits have their own clock. */
export function notesForVersion(p: ProjectState, id = p.activeVersionId, tab?: FeedbackNote["tab"]): FeedbackNote[] {
  const media = p.versions.find(v => v.id === id)?.sha256;
  const matching = new Set(p.versions.filter(v => v.id === id || (media && v.sha256 === media)).map(v => v.id));
  return p.notes.filter(n => !n.resolvedInVersion && matching.has(n.versionId) && (!tab || tab === n.tab));
}

/**
 * An MP4 export stops with this message when both the edit plan and the active version changed since
 * the plan was last rendered. Export again with source "active" or "plan".
 */
export const EXPORT_SOURCE_CONFLICT =
  'The active version has effects outside the current plan. Choose source "active" to keep them or "plan" to render from the master.';

/** A word whose midpoint a cut removed still plays when at least this much of it is kept (seconds). */
export const MIN_WORD_OVERLAP_SEC = 0.08;

/**
 * The kept range a source word plays in: the range holding its midpoint, else the range that keeps
 * the most of it when that is at least MIN_WORD_OVERLAP_SEC. Transcription starts often absorb the
 * quiet before a word, so a trim can remove a word's midpoint while the word is still heard. The
 * engine, the server, MCP and the Studio all use this one rule.
 */
export function keptRangeForWord<T extends { srcStart: number; srcEnd: number }>(
  kept: T[],
  w: { start: number; end: number },
): T | undefined {
  const mid = (w.start + w.end) / 2;
  const hit = kept.find((x) => x.srcStart <= mid && mid < x.srcEnd);
  if (hit) return hit;
  let best: T | undefined;
  let bestOverlap = MIN_WORD_OVERLAP_SEC - 1e-9;
  for (const x of kept) {
    const overlap = Math.min(w.end, x.srcEnd) - Math.max(w.start, x.srcStart);
    if (overlap >= bestOverlap) {
      best = x;
      bestOverlap = overlap;
    }
  }
  return best;
}
