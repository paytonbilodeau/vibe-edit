import type { CutRange } from "@vibe-edit/shared";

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

function build(run: CutRange[]): CutGroup {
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
    beforeText: first.beforeText,
    text: run
      .map((r) => r.text?.trim())
      .filter(Boolean)
      .join(" "),
    afterText: last.afterText,
  };
}

/**
 * Merge removed ranges that touch into one row. When the server marks ranges with a
 * decision id, only ranges that share it merge. Kept ranges stay one row each.
 */
export function groupCuts(ranges: CutRange[], opts: { showKept?: boolean } = {}): CutGroup[] {
  const sorted = [...ranges].sort((a, b) => a.srcStart - b.srcStart);
  const groups: CutGroup[] = [];
  let run: CutRange[] = [];
  const flush = () => {
    if (run.length) groups.push(build(run));
    run = [];
  };
  for (const r of sorted) {
    if (r.kept) {
      flush();
      if (opts.showKept || r.reason !== "speech") groups.push(build([r]));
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
