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
/** The words spoken around a source time, straight from the transcript. */
export function spokenAtSource(words: ProjectState["words"], src: number) {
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
export function spokenAt(
  p: ProjectState,
  time: number,
  version?: VersionRecord,
) {
  return spokenAtSource(p.words, sourceTime(time, version));
}
/**
 * A note left while unrendered cut edits are previewed. It quotes the words under the playhead in
 * the recording. On speech that was put back since the last render it is blocked: a note is timed
 * on the rendered version, which has no such moment, so it would land on the words after the join.
 */
export function previewNote(
  p: Pick<ProjectState, "words" | "cutRanges">,
  source: number,
  version?: VersionRecord,
) {
  const missing = (version?.cutMap?.removedSpans || []).some(
    (c) => c.atOriginalSec - 1e-6 <= source && source < c.atOriginalSec + c.removedSec - 1e-6,
  );
  const keptNow = p.cutRanges.some((r) => r.kept && r.srcStart - 1e-6 <= source && source < r.srcEnd - 1e-6);
  return { quote: spokenAtSource(p.words, source), blocked: missing && keptNow };
}
