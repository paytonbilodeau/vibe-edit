import assert from "node:assert/strict";
import { test } from "node:test";
import type { CutRange, ProjectState } from "@vibe-edit/shared";
import { applyJoinDismissals, applyRepeatDismissals, cutJoins, pruneJoinDismissals, updateDismissals } from "../review-dismiss.js";

const r = (s: number, e: number, kept: boolean): CutRange => ({ id: `r${s}`, srcStart: s, srcEnd: e, recStart: 0, duration: e - s, kept });
const cut = [r(0, 2, true), r(2, 2.5, true), r(2.5, 4, false), r(4, 6, true)];
const state = (extra: Partial<ProjectState> = {}) => ({ cutRanges: cut, reviewDismissals: [], ...extra }) as Pick<ProjectState, "cutRanges" | "reviewDismissals">;

test("joins are where the cut leaves and re-enters the source; touching ranges make none", () => {
  assert.deepEqual(cutJoins(cut), [{ srcOutSec: 2.5, srcInSec: 4 }]);
});

test("a join is dismissed by its source time with a reason and listed apart in the review", () => {
  const { dismissals, message } = updateDismissals(state(), { kind: "join", atSec: 4, reason: "No quiet frame; sounds clean." }, "t");
  assert.deepEqual(dismissals, [{ kind: "join", srcOutSec: 2.5, srcInSec: 4, reason: "No quiet frame; sounds clean.", at: "t" }]);
  assert.match(message, /new cut at this join clears it/);
  const review = applyJoinDismissals({ items: [
    { atSec: 2.5, kind: "tail_contact", severity: "fix", message: "A word may still be sounding at this cut." },
    { atSec: 2.5, kind: "repeat_across_join", severity: "fix", message: "'so' is said on both sides of this cut." },
    { atSec: 5, kind: "long_pause_kept", severity: "info", message: "0.9 s pause kept." },
  ] }, { reviewDismissals: dismissals }, cut);
  assert.deepEqual(review.items.map((i) => i.kind), ["repeat_across_join", "long_pause_kept"]);
  assert.deepEqual(review.dismissed.map((i) => [i.kind, i.reason]), [["tail_contact", "No quiet frame; sounds clean."]]);
  assert.deepEqual(review.counts, { fix: 1, info: 1 });
});

test("a new cut at the join clears its dismissal; undo checks it again", () => {
  const { dismissals } = updateDismissals(state(), { kind: "join", atSec: 2.5, reason: "Heard it." }, "t");
  const recut = [r(0, 2, true), r(2, 4.2, false), r(4.2, 6, true)];
  const item = { atSec: 2, kind: "edge_in_sound", severity: "fix", message: "Join inside sound." };
  assert.equal(applyJoinDismissals({ items: [item] }, { reviewDismissals: dismissals }, recut).items.length, 1);
  // The next dismissal on the new cut drops the old entry.
  const next = updateDismissals({ cutRanges: recut, reviewDismissals: dismissals }, { kind: "join", atSec: 2, reason: "Fine." }, "t2");
  assert.deepEqual(next.dismissals.map((d) => d.srcOutSec), [2]);
  assert.deepEqual(updateDismissals(state({ reviewDismissals: dismissals }), { kind: "join", atSec: 2.5, undo: true }, "t").dismissals, []);
});

test("a dismissal needs a reason and a real join", () => {
  assert.throws(() => updateDismissals(state(), { kind: "join", atSec: 4, reason: "  " }, "t"), /reason/);
  assert.throws(() => updateDismissals(state(), { kind: "join", atSec: 1, reason: "x" }, "t"), /No join at 1\.000 s/);
});

test("a dismissed repeat no longer fails the repeat check", () => {
  const repeats = [{ phrase: "open the door", firstSrcStart: 1.2, secondSrcStart: 4.2 }];
  assert.throws(() => updateDismissals(state(), { kind: "repeat", atSec: 9, reason: "x" }, "t", repeats), /No repeat starts/);
  const { dismissals } = updateDismissals(state(), { kind: "repeat", atSec: 4.2, reason: "Said twice on purpose." }, "t", repeats);
  const check = applyRepeatDismissals({ passed: false, repeats, shortClips: [] }, { reviewDismissals: dismissals });
  assert.equal(check.passed, true);
  assert.deepEqual(check.repeats, []);
  assert.equal(check.dismissed[0].reason, "Said twice on purpose.");
  assert.equal(applyRepeatDismissals({ repeats, shortClips: [{}] }, { reviewDismissals: dismissals }).passed, false);
});

test("a join moved by one frame is a different join, and a one-frame piece never borrows the next join's mark", () => {
  const fps60 = [r(0, 2.5, true), r(2.5, 4, false), r(4, 6, true)];
  const { dismissals } = updateDismissals({ cutRanges: fps60, reviewDismissals: [] }, { kind: "join", atSec: 2.5, reason: "Clean." }, "t");
  const moved = [r(0, 2.516667, true), r(2.516667, 4, false), r(4, 6, true)];
  const item = { atSec: 2.517, kind: "tail_contact", severity: "fix", message: "A word may still be sounding at this cut." };
  assert.equal(applyJoinDismissals({ items: [item] }, { reviewDismissals: dismissals }, moved).items.length, 1);
  // Times reported to the millisecond still name their join.
  assert.equal(applyJoinDismissals({ items: [{ ...item, atSec: 2.5 }] }, { reviewDismissals: dismissals }, fps60).dismissed.length, 1);
  // A one-frame kept piece at 60 fps: the item at the second join's out edge is that join's, even
  // though the first join's in edge is under 20 ms away.
  const island = [r(0, 2, true), r(2, 3, false), r(3, 3.016667, true), r(3.016667, 4, false), r(4, 6, true)];
  const first = updateDismissals({ cutRanges: island, reviewDismissals: [] }, { kind: "join", atSec: 3, reason: "Fine." }, "t").dismissals;
  const at = applyJoinDismissals({ items: [{ ...item, atSec: 3.017 }] }, { reviewDismissals: first }, island);
  assert.deepEqual([at.items.length, at.dismissed.length], [1, 0]);
  const pick = updateDismissals({ cutRanges: island, reviewDismissals: [] }, { kind: "join", atSec: 3.017, reason: "Fine." }, "t").dismissals;
  assert.deepEqual(pick.map((d) => [d.srcOutSec, d.srcInSec]), [[3.016667, 4]]);
});

test("a dismissed join that leaves the cut is dropped, so making it again checks it again", () => {
  const { dismissals } = updateDismissals(state(), { kind: "join", atSec: 2.5, reason: "Heard it." }, "t");
  const other = [r(0, 2, true), r(2, 2.5, true), r(2.5, 4, false), r(4, 5, true), r(5, 5.5, false), r(5.5, 6, true)];
  // A cut elsewhere keeps the mark on the untouched join.
  assert.equal(pruneJoinDismissals(dismissals, other).length, 1);
  // The join is gone from the cut: the mark goes too.
  const gone = [r(0, 6, true)];
  assert.deepEqual(pruneJoinDismissals(dismissals, gone), []);
  // While edits are pending, a join of the rendered cut keeps its mark.
  assert.equal(pruneJoinDismissals(dismissals, gone, cut).length, 1);
  const repeat = { kind: "repeat" as const, phrase: "open the door", secondSrcStart: 4.2, reason: "x", at: "t" };
  assert.deepEqual(pruneJoinDismissals([repeat], gone), [repeat]);
});

test("a repeat dismissal holds only for the same phrase said at the same two places", () => {
  const repeats = [{ phrase: "open the door", firstSrcStart: 1.0, secondSrcStart: 5 }];
  const { dismissals } = updateDismissals(state(), { kind: "repeat", atSec: 5, reason: "Said twice on purpose." }, "t", repeats);
  assert.equal(dismissals[0].firstSrcStart, 1.0);
  assert.equal(applyRepeatDismissals({ repeats }, { reviewDismissals: dismissals }).passed, true);
  // Case and punctuation do not make a new phrase.
  assert.equal(applyRepeatDismissals({ repeats: [{ ...repeats[0], phrase: "Open the door." }] }, { reviewDismissals: dismissals }).passed, true);
  // The words were corrected at the same times: a new phrase is checked again.
  const drawer = applyRepeatDismissals({ repeats: [{ ...repeats[0], phrase: "open the drawer" }] }, { reviewDismissals: dismissals });
  assert.deepEqual([drawer.passed, drawer.repeats.length], [false, 1]);
  // A recut made another saying the first one.
  const moved = applyRepeatDismissals({ repeats: [{ ...repeats[0], firstSrcStart: 2.4 }] }, { reviewDismissals: dismissals });
  assert.equal(moved.passed, false);
});

test("a repeat dismissal compares words as the repeat check does, keeping inside hyphens", () => {
  const repeats = [{ phrase: "re-sign the deal", firstSrcStart: 1, secondSrcStart: 5 }];
  const { dismissals } = updateDismissals(state(), { kind: "repeat", atSec: 5, reason: "Both on purpose." }, "t", repeats);
  // Outer punctuation and case are not part of a word.
  assert.equal(applyRepeatDismissals({ repeats: [{ ...repeats[0], phrase: "\u201cRe-sign the deal.\u201d" }] }, { reviewDismissals: dismissals }).passed, true);
  // "resign" is a different word from "re-sign": the corrected repeat is checked again.
  const resign = applyRepeatDismissals({ repeats: [{ ...repeats[0], phrase: "resign the deal" }] }, { reviewDismissals: dismissals });
  assert.deepEqual([resign.passed, resign.repeats.length], [false, 1]);
});

test("a repeat mark saved without the first saying's start is checked once more", () => {
  const legacy = [{ kind: "repeat" as const, phrase: "open the door", secondSrcStart: 5, reason: "On purpose.", at: "t" }];
  const repeats = [{ phrase: "open the door", firstSrcStart: 2.4, secondSrcStart: 5 }];
  const check = applyRepeatDismissals({ repeats }, { reviewDismissals: legacy });
  assert.deepEqual([check.passed, check.repeats.length], [false, 1]);
  // Dismissing it again records both starts and replaces the old mark.
  const { dismissals } = updateDismissals(state({ reviewDismissals: legacy }), { kind: "repeat", atSec: 5, reason: "On purpose." }, "t2", repeats);
  assert.deepEqual(dismissals.map((d) => [d.firstSrcStart, d.secondSrcStart]), [[2.4, 5]]);
  assert.equal(applyRepeatDismissals({ repeats }, { reviewDismissals: dismissals }).passed, true);
});
