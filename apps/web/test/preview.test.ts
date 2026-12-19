import test from "node:test";
import assert from "node:assert/strict";
import { previewClock, previewSkip, skipDelayMs } from "../src/preview.ts";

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

test("a cut that ends after the last frame the browser can play is skipped once, then playback stops", () => {
  // The file measures 3.01 s; the browser plays 3.0 s of it.
  const clock = previewClock([cut(0, 2.5, true), cut(2.5, 3.01)], 3.01);
  assert.deepEqual(previewSkip(clock, 2.6, 0, 3), { to: 3, atEnd: true });
  // The seek was clamped to the end. The removed span still claims more, but there is nowhere to go.
  assert.equal(clock.resume(3), 3.01);
  assert.deepEqual(previewSkip(clock, 3, 0, 3, true), { to: undefined, atEnd: true });
  // A browser that lands a hair before the end is not sent there again.
  assert.deepEqual(previewSkip(clock, 2.9995, 0, 3, true), { to: undefined, atEnd: true });
  assert.deepEqual(previewSkip(clock, 2.9995, 0, 3, false), { to: 3, atEnd: true });
});
test("a skip in the middle goes to the next kept frame and only ever forward", () => {
  const clock = previewClock([cut(1, 2), cut(9, 10)], 10);
  assert.deepEqual(previewSkip(clock, 1.5, 0, 10), { to: 2, atEnd: false });
  assert.deepEqual(previewSkip(clock, 2, 0, 10), { to: undefined, atEnd: false });
  assert.deepEqual(previewSkip(clock, 0.99, 0.02, 10), { to: 2, atEnd: false });
  // The last cut ends with the file: go to the end and stop there.
  assert.deepEqual(previewSkip(clock, 9.2, 0, 10), { to: 10, atEnd: true });
  assert.deepEqual(previewSkip(clock, 10, 0, 10, true), { to: undefined, atEnd: false });
  // Before the browser knows the length there is no end to clamp to.
  assert.deepEqual(previewSkip(clock, 9.2, 0, NaN), { to: 10, atEnd: false });
});
test("with no animation frames, the next skip is timed for the start of the next removed span", () => {
  const clock = previewClock([cut(2, 3), cut(5, 6)], 10);
  assert.equal(clock.next(0.5), 2);
  assert.equal(clock.next(2.4), 2);
  assert.equal(clock.next(3), 5);
  assert.equal(clock.next(6), undefined);
  assert.equal(skipDelayMs(clock, 0.5, 1), 1500);
  assert.equal(skipDelayMs(clock, 0.5, 2), 750);
  assert.equal(Math.round(skipDelayMs(clock, 0.5, 1, 0.016)!), 1484);
  assert.equal(skipDelayMs(clock, 2.4, 1), 0);
  assert.equal(skipDelayMs(clock, 3, 0.5), 4000);
  assert.equal(skipDelayMs(clock, 7, 1), undefined);
});
