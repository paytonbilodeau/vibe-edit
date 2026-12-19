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
    /** The start of the removed span the playhead is in, or the next one ahead of it. */
    next(t: number): number | undefined {
      let lo = 0, hi = cuts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cuts[mid].end <= t + EPS) lo = mid + 1;
        else hi = mid;
      }
      return cuts[lo]?.start;
    },
  };
}
export type PreviewClock = ReturnType<typeof previewClock>;

/**
 * Where preview playback goes from `t`: past the removed span it is in, never past the last moment
 * the browser can play. The measured length of a file can be longer than that, and a seek beyond
 * it is clamped back, so the same seek would repeat without end. `atEnd` says the span runs to the
 * end, so playback stops there. `parked` is the `atEnd` of the previous call: that seek is not sent twice.
 */
export function previewSkip(clock: PreviewClock, t: number, lead: number, mediaEnd: number, parked = false) {
  const end = mediaEnd > 0 ? mediaEnd : Infinity;
  const resume = clock.resume(t, lead);
  const next = Math.min(resume, end);
  const atEnd = resume > t + EPS && resume >= end - EPS;
  return { to: next > t + EPS && !(atEnd && parked) ? next : undefined, atEnd };
}

/**
 * How long until playback at `rate` reaches the next removed span. Animation frames stop in a
 * hidden tab, so the skip is put on a timer for that moment. Undefined when no span is ahead.
 */
export function skipDelayMs(clock: PreviewClock, t: number, rate: number, lead = 0) {
  const start = clock.next(t);
  if (start === undefined) return undefined;
  return Math.max(0, ((start - lead - t) / (rate > 0 ? rate : 1)) * 1000);
}
