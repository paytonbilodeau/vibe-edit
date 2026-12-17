import assert from "node:assert/strict";
import { test } from "node:test";
import type { CutRange, ProjectState } from "@vibe-edit/shared";
import { applyJoinDismissals, applyRepeatDismissals, cutJoins, updateDismissals } from "../review-dismiss.js";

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
  const repeats = [{ phrase: "open the door", secondSrcStart: 4.2 }];
  assert.throws(() => updateDismissals(state(), { kind: "repeat", atSec: 9, reason: "x" }, "t", repeats), /No repeat starts/);
  const { dismissals } = updateDismissals(state(), { kind: "repeat", atSec: 4.2, reason: "Said twice on purpose." }, "t", repeats);
  const check = applyRepeatDismissals({ passed: false, repeats, shortClips: [] }, { reviewDismissals: dismissals });
  assert.equal(check.passed, true);
  assert.deepEqual(check.repeats, []);
  assert.equal(check.dismissed[0].reason, "Said twice on purpose.");
  assert.equal(applyRepeatDismissals({ repeats, shortClips: [{}] }, { reviewDismissals: dismissals }).passed, false);
});
