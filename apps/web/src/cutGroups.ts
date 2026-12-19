import type { CutRange, WordTiming } from "@vibe-edit/shared";

/** One review decision: a run of removed ranges that sit next to each other, or one kept range. */
export interface CutGroup {
  id: string;
  rangeIds: string[];
  srcStart: number;
  srcEnd: number;
  duration: number;
  kept: boolean;
  /** Plain description of what the row removes, such as "pause + 4 breaths". */
  label: string;
  reasons: Record<string, number>;
  beforeText?: string;
  text: string;
  afterText?: string;
}

const NAMES: Record<string, [string, string]> = {
  silence: ["pause", "pauses"],
  breath: ["breath", "breaths"],
  mistake: ["mistake", "mistakes"],
  command: ["spoken cue", "spoken cues"],
  retake: ["retake", "retakes"],
  filler: ["filler", "fillers"],
  protected_media: ["kept media", "kept media"],
  trim: ["trim", "trims"],
  speech: ["speech", "speech"],
  cut: ["cut", "cuts"],
};

export function reasonLabel(reasons: Record<string, number>, order: string[] = Object.keys(reasons)): string {
  return order
    .filter((r) => reasons[r])
    .map((r) => {
      const [one, many] = NAMES[r] ?? [r.replaceAll("_", " "), r.replaceAll("_", " ")];
      return reasons[r] === 1 ? one : `${reasons[r]} ${many}`;
    })
    .join(" + ");
}

/** A decision key from the server, when it groups ranges itself. */
function decisionKey(r: CutRange): string | undefined {
  const x = r as CutRange & { decisionId?: string; groupId?: string };
  return x.decisionId ?? x.groupId;
}

type Texts = (start: number, end: number) => Pick<CutGroup, "beforeText" | "text" | "afterText">;

/**
 * The words a span holds and a few on each side, by where each word's middle falls: the rule the
 * engine and the server use. The text stored on a range can be older than the range's edges.
 */
export function textsByTime(words: WordTiming[]): Texts {
  const sorted = words.map((w) => ({ at: (w.start + w.end) / 2, word: w.word })).sort((a, b) => a.at - b.at);
  const firstAt = (t: number) => {
    let lo = 0, hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid].at < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const join = (from: number, to: number) => sorted.slice(Math.max(0, from), to).map((w) => w.word).join(" ").trim();
  return (start, end) => {
    const a = firstAt(start), b = firstAt(end);
    return { beforeText: join(a - 6, a), text: join(a, b), afterText: join(b, b + 6) };
  };
}

function build(run: CutRange[], texts?: Texts): CutGroup {
  const reasons: Record<string, number> = {};
  const seconds: Record<string, number> = {};
  for (const r of run) {
    const why = r.kept ? "speech" : r.reason || "cut";
    reasons[why] = (reasons[why] ?? 0) + 1;
    seconds[why] = (seconds[why] ?? 0) + (r.srcEnd - r.srcStart);
  }
  const order = Object.keys(reasons).sort((a, b) => seconds[b] - seconds[a]);
  const first = run[0];
  const last = run[run.length - 1];
  return {
    id: first.id,
    rangeIds: run.map((r) => r.id),
    srcStart: first.srcStart,
    srcEnd: last.srcEnd,
    duration: run.reduce((n, r) => n + (r.srcEnd - r.srcStart), 0),
    kept: first.kept,
    label: reasonLabel(reasons, order),
    reasons,
    ...(texts
      ? texts(first.srcStart, last.srcEnd)
      : {
          beforeText: first.beforeText,
          text: run
            .map((r) => r.text?.trim())
            .filter(Boolean)
            .join(" "),
          afterText: last.afterText,
        }),
  };
}

/**
 * Merge removed ranges that touch into one row. When the server marks ranges with a
 * decision id, only ranges that share it merge. Kept ranges stay one row each. With the
 * transcript's words, each row reads from the words inside its times.
 */
export function groupCuts(ranges: CutRange[], opts: { showKept?: boolean; words?: WordTiming[] } = {}): CutGroup[] {
  const sorted = [...ranges].sort((a, b) => a.srcStart - b.srcStart);
  const texts = opts.words?.length ? textsByTime(opts.words) : undefined;
  const groups: CutGroup[] = [];
  let run: CutRange[] = [];
  const flush = () => {
    if (run.length) groups.push(build(run, texts));
    run = [];
  };
  for (const r of sorted) {
    if (r.kept) {
      flush();
      if (opts.showKept || r.reason !== "speech") groups.push(build([r], texts));
      continue;
    }
    const prev = run[run.length - 1];
    const touches = prev && r.srcStart - prev.srcEnd < 0.002;
    const sameDecision = !prev || decisionKey(prev) === decisionKey(r);
    if (prev && (!touches || !sameDecision)) flush();
    run.push(r);
  }
  flush();
  return groups;
}

/** The row that holds a source time, if any. */
export function groupAt(groups: CutGroup[], srcSec: number): CutGroup | undefined {
  return groups.find((g) => g.srcStart <= srcSec && srcSec < g.srcEnd);
}
