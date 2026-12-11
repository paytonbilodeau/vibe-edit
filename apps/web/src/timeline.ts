import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
export function sourceTime(time: number, version?: VersionRecord) {
  const cuts = version?.cutMap?.removedSpans || [];
  return (
    time +
    cuts.reduce((n, cut) => n + (cut.outputSec <= time ? cut.removedSec : 0), 0)
  );
}
export function recordTime(time: number, version?: VersionRecord) {
  const cuts = version?.cutMap?.removedSpans || [];
  return Math.max(
    0,
    time -
      cuts.reduce(
        (n, c) =>
          n + Math.max(0, Math.min(c.removedSec, time - c.atOriginalSec)),
        0,
      ),
  );
}
export function spokenAt(
  p: ProjectState,
  time: number,
  version?: VersionRecord,
) {
  const src = sourceTime(time, version),
    words = p.words;
  const idx = words.findIndex((w) => w.start <= src && src <= w.end);
  if (idx < 0) return "";
  let l = idx,
    r = idx;
  while (l > 0 && idx - l < 3 && words[l].start - words[l - 1].end < 0.6) l--;
  while (
    r < words.length - 1 &&
    r - idx < 4 &&
    words[r + 1].start - words[r].end < 0.6
  )
    r++;
  return words
    .slice(l, r + 1)
    .map((w) => w.word)
    .join(" ");
}
