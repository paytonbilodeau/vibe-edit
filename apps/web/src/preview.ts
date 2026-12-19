import type { CutRange } from "@vibe-edit/shared";

type Range = Pick<CutRange, "srcStart" | "srcEnd" | "kept">;
const EPS = 1e-6;

/** Index both clocks once per cut change. A join always seeks to the next kept frame. */
export function previewClock(ranges: Range[], duration: number) {
  const cuts: { start: number; end: number; join: number }[] = [];
  let removed = 0;
  for (const r of ranges.filter(r => !r.kept).sort((a, b) => a.srcStart - b.srcStart)) {
    const start = Math.max(0, r.srcStart), end = Math.min(duration, r.srcEnd);
    if (end <= start + EPS) continue;
    const prev = cuts.at(-1);
    if (prev && start <= prev.end + EPS) {
      removed += Math.max(0, end - prev.end);
      prev.end = Math.max(prev.end, end);
    } else {
      cuts.push({ start, end, join: start - removed });
      removed += end - start;
    }
  }
  function preceding(t: number, key: "join" | "start") {
    let lo = 0, hi = cuts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cuts[mid][key] <= t + EPS) lo = mid + 1;
      else hi = mid;
    }
    return cuts[lo - 1];
  }
  return {
    duration: duration - removed,
    toSource(t: number) {
      const cut = preceding(t, "join");
      return cut ? Math.min(duration, cut.end + Math.max(0, t - cut.join)) : t;
    },
    toEdit(t: number) {
      const cut = preceding(t, "start");
      return cut ? cut.join + Math.max(0, t - cut.end) : t;
    },
    resume(t: number, lead = 0) {
      const cut = preceding(t + lead, "start");
      return cut && t < cut.end - EPS ? cut.end : t;
    },
  };
}
export type PreviewClock = ReturnType<typeof previewClock>;
