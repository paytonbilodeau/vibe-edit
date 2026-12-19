import test from "node:test";
import assert from "node:assert/strict";
import { previewClock } from "../src/preview.ts";

const cut = (srcStart: number, srcEnd: number, kept = false) => ({ srcStart, srcEnd, kept });

test("preview merges overlapping and adjacent cuts without double counting", () => {
  const clock = previewClock([cut(7, 8), cut(3, 5), cut(1, 4), cut(5, 6), cut(6, 7, true)], 10);
  assert.equal(clock.duration, 4);
  assert.equal(clock.toEdit(4), 1);
  assert.equal(clock.toSource(1), 6);
  assert.equal(clock.toSource(.999), .999);
  assert.equal(clock.toSource(2), 8);
  assert.equal(clock.toEdit(9), 3);
  assert.equal(clock.resume(3.5), 6);
  assert.equal(clock.resume(6), 6);
});
test("preview skips the head and tail, with a rate-scaled lead during playback", () => {
  const clock = previewClock([cut(0, .2), cut(9, 10)], 10);
  assert.equal(clock.toSource(0), .2);
  assert.equal(clock.resume(0), .2);
  assert.equal(clock.resume(8.99, .5 / 30), 10);
  assert.equal(clock.resume(8.99, .25 * .5 / 30), 8.99);
  assert.equal(clock.toSource(clock.duration), 10);
  assert.equal(clock.resume(10), 10);
});
test("putting back every cut restores the source clock", () => {
  const clock = previewClock([cut(0, 10, true)], 10);
  assert.equal(clock.toSource(3), 3);
  assert.equal(clock.toEdit(3), 3);
  assert.equal(clock.duration, 10);
});
