import test from "node:test";
import assert from "node:assert/strict";
import { cutRequest, moveHistory, rememberEdit } from "../src/cutHistory.ts";

const base = {
  activeVersionId: "v1", cutsPending: false, takeGroups: [],
  cutRanges: [{ id: "a", kept: false, srcStart: 1, srcEnd: 2, duration: 1, recStart: 0 }],
};
const pending = { ...base, cutsPending: true };
const change = { edits: [{ rangeId: "a", kept: true }] };
const kept = { ...pending, cutRanges: [{ ...base.cutRanges[0], kept: true }] };

test("first undo restores the saved lock and redo replays the edit", () => {
  const history = rememberEdit(undefined, base, kept, change);
  assert.equal(cutRequest(history.past[0].undo).route, "reset-cuts");
  const undone = moveHistory(history, base, false);
  assert.deepEqual(undone.future[0].redo, change);
  assert.deepEqual(moveHistory(undone, kept, true), history);
  assert.deepEqual(rememberEdit(undone, base, kept, change).future, []);
});
test("undo never resets edits already pending, and nudges invert only the moved edge", () => {
  const h = rememberEdit(undefined, pending, kept, change);
  assert.deepEqual(h.past[0].undo, { edits: [{ rangeId: "a", kept: false }] });
  const next = rememberEdit(h, kept, pending, { edits: [{ rangeId: "a", srcStart: .9 }] });
  assert.deepEqual(next.past[1].undo, { edits: [{ rangeId: "a", srcStart: 1 }] });
  assert.equal(rememberEdit(h, pending, kept, change).past.length, 1);
});
test("undo a span split by absorbing both new pieces in source order", () => {
  const r = kept.cutRanges[0];
  const split = { ...kept, cutRanges: [{ ...r, srcEnd: 1.2 },
    { ...r, id: "b", srcStart: 1.2, srcEnd: 1.7, kept: false }, { ...r, id: "c", srcStart: 1.7 }] };
  const h = rememberEdit(undefined, kept, split, { srcStart: 1.2, srcEnd: 1.7, kept: false });
  assert.deepEqual(h.past[0].undo, { edits: [{ rangeId: "a", srcEnd: 1.7 }, { rangeId: "a", srcEnd: 2 }] });
});
