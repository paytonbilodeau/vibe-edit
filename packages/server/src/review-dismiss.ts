import type { CutRange, ProjectState, ReviewDismissal } from "@vibe-edit/shared";

/**
 * Review items a person checked by ear and dismissed with a reason.
 *
 * A join is named by the source times where the cut leaves and re-enters the recording, so a
 * dismissal applies only while that exact join is in the cut: a new cut there clears it. A repeat
 * is named by the source start of its second saying.
 */

/** Review kinds about sound running across a join. Only these can be dismissed for a join. */
export const JOIN_ITEM_KINDS: ReadonlySet<string> = new Set(["edge_in_sound", "tail_contact", "head_contact", "connected_cut"]);
/** A source time this close to a join edge names that join (under a frame at 30 fps). */
const JOIN_TOL_SEC = 0.02;
const REPEAT_TOL_SEC = 0.05;

export interface CutJoin { srcOutSec: number; srcInSec: number }

const near = (a: number | undefined, b: number, tol: number) => a !== undefined && Math.abs(a - b) <= tol;

/** Joins of a cut in play order. Kept ranges that touch play straight through and make no join. */
export function cutJoins(ranges: readonly CutRange[]): CutJoin[] {
  const out: CutJoin[] = [];
  let prev: CutRange | null = null;
  for (const r of ranges) {
    if (!r.kept) continue;
    if (prev && Math.abs(r.srcStart - prev.srcEnd) > 1e-4) out.push({ srcOutSec: prev.srcEnd, srcInSec: r.srcStart });
    prev = r;
  }
  return out;
}

export function sameJoin(d: ReviewDismissal, j: CutJoin): boolean {
  return d.kind === "join" && near(d.srcOutSec, j.srcOutSec, JOIN_TOL_SEC) && near(d.srcInSec, j.srcInSec, JOIN_TOL_SEC);
}

/** Join dismissals that still name a join of these ranges. */
export function liveJoinDismissals(p: Pick<ProjectState, "reviewDismissals">, ranges: readonly CutRange[]): ReviewDismissal[] {
  const joins = cutJoins(ranges);
  return (p.reviewDismissals ?? []).filter((d) => d.kind === "join" && joins.some((j) => sameJoin(d, j)));
}

function joinDismissalAt(live: ReviewDismissal[], atSec: number): ReviewDismissal | undefined {
  return live.find((d) => near(d.srcOutSec, atSec, JOIN_TOL_SEC) || near(d.srcInSec, atSec, JOIN_TOL_SEC));
}

export interface ReviewItem { atSec: number; kind: string; severity: string; message: string }
export interface DismissedItem extends ReviewItem { reason: string; dismissedAt: string }

/** Move the join items a person dismissed out of the review list into `dismissed`, with their reasons. */
export function applyJoinDismissals<T extends { items?: ReviewItem[] }>(
  review: T, p: Pick<ProjectState, "reviewDismissals">, ranges: readonly CutRange[],
): T & { items: ReviewItem[]; counts: Record<string, number>; dismissed: DismissedItem[] } {
  const live = liveJoinDismissals(p, ranges);
  const items: ReviewItem[] = [];
  const dismissed: DismissedItem[] = [];
  for (const it of review.items ?? []) {
    const d = JOIN_ITEM_KINDS.has(it.kind) ? joinDismissalAt(live, it.atSec) : undefined;
    if (d) dismissed.push({ ...it, reason: d.reason, dismissedAt: d.at });
    else items.push(it);
  }
  const counts: Record<string, number> = {};
  for (const it of items) counts[it.severity] = (counts[it.severity] ?? 0) + 1;
  return { ...review, items, counts, dismissed };
}

export interface RepeatItem { phrase: string; secondSrcStart?: number }

/** Move dismissed repeats out of a repeat check; the check passes when nothing else is left. */
export function applyRepeatDismissals<T extends { repeats?: RepeatItem[]; shortClips?: unknown[] }>(
  check: T, p: Pick<ProjectState, "reviewDismissals">,
): T & { repeats: RepeatItem[]; dismissed: (RepeatItem & { reason: string })[]; passed: boolean } {
  const marks = (p.reviewDismissals ?? []).filter((d) => d.kind === "repeat");
  const repeats: RepeatItem[] = [];
  const dismissed: (RepeatItem & { reason: string })[] = [];
  for (const r of check.repeats ?? []) {
    const d = r.secondSrcStart === undefined ? undefined : marks.find((m) => near(m.secondSrcStart, r.secondSrcStart!, REPEAT_TOL_SEC));
    if (d) dismissed.push({ ...r, reason: d.reason });
    else repeats.push(r);
  }
  return { ...check, repeats, dismissed, passed: !repeats.length && !(check.shortClips ?? []).length };
}

export interface DismissRequest { kind: "join" | "repeat"; atSec: number; reason?: string; undo?: boolean }

/**
 * The project's dismissals after one dismiss or undo. Join entries that no longer name a join of
 * the cut are dropped. `repeats` is the current repeat check, used to name a repeat.
 */
export function updateDismissals(p: Pick<ProjectState, "reviewDismissals" | "cutRanges">, req: DismissRequest,
                                 now: string, repeats: RepeatItem[] = []): { dismissals: ReviewDismissal[]; message: string } {
  const joins = cutJoins(p.cutRanges);
  const current = (p.reviewDismissals ?? []).filter((d) => d.kind !== "join" || joins.some((j) => sameJoin(d, j)));
  const reason = (req.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!req.undo && !reason) throw new Error("Give a reason, such as what you heard when you played it.");
  const at = req.atSec.toFixed(3);
  if (req.kind === "join") {
    const join = joins.find((j) => near(j.srcOutSec, req.atSec, JOIN_TOL_SEC) || near(j.srcInSec, req.atSec, JOIN_TOL_SEC));
    if (!join) throw new Error(`No join at ${at} s (source) in the current cut. Use atSec from a join item in vibe_review_cut.`);
    const rest = current.filter((d) => !sameJoin(d, join));
    if (req.undo) return { dismissals: rest, message: `The join at ${at} s is checked again.` };
    return {
      dismissals: [...rest, { kind: "join", srcOutSec: join.srcOutSec, srcInSec: join.srcInSec, reason, at: now }],
      message: `Dismissed the join at ${at} s: ${reason}. A new cut at this join clears it.`,
    };
  }
  const rest = current.filter((d) => !(d.kind === "repeat" && near(d.secondSrcStart, req.atSec, REPEAT_TOL_SEC)));
  if (req.undo) return { dismissals: rest, message: `The repeat at ${at} s is checked again.` };
  const hit = repeats.find((r) => near(r.secondSrcStart, req.atSec, REPEAT_TOL_SEC));
  if (!hit) throw new Error(`No repeat starts at ${at} s (source). Use secondSrcStart from vibe_check_repeats.`);
  return {
    dismissals: [...rest, { kind: "repeat", phrase: hit.phrase, secondSrcStart: hit.secondSrcStart, reason, at: now }],
    message: `Dismissed the repeat "${hit.phrase}" at ${at} s: ${reason}.`,
  };
}
