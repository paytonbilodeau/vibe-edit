import assert from "node:assert/strict";
import { test } from "node:test";
import type { CutRange, WordTiming } from "@vibe-edit/shared";
import { applySpan } from "../cut-span.js";

const ranges: CutRange[] = [
  { id: "r1", srcStart: 0, srcEnd: 4, recStart: 0, duration: 4, kept: true, reason: "speech", text: "one two three four" },
  { id: "r2", srcStart: 4, srcEnd: 5, recStart: 4, duration: 1, kept: false, reason: "silence" },
  { id: "r3", srcStart: 5, srcEnd: 8, recStart: 4, duration: 3, kept: true, reason: "speech", text: "five six seven" },
];
const words: WordTiming[] = ["one", "two", "three", "four"].map((w, i) => ({ word: w, start: i + 0.1, end: i + 0.8 }));

test("cutting part of one kept range splits it and keeps the rest", () => {
  const out = applySpan(ranges, { srcStart: 1, srcEnd: 2, kept: false }, words);
  assert.deepEqual(out.map((r) => [r.id, r.srcStart, r.srcEnd, r.kept]), [
    ["r1", 0, 1, true],
    ["r1-1", 1, 2, false],
    ["r1-2", 2, 4, true],
    ["r2", 4, 5, false],
    ["r3", 5, 8, true],
  ]);
  assert.equal(out[1].text, "two");
  assert.equal(out[1].reason, "trim");
  assert.equal(out[0].text, "one");
  assert.deepEqual(out.map((r) => r.recStart), [0, 1, 1, 3, 3]);
});

test("keeping a span across a cut puts back only that span", () => {
  const out = applySpan(ranges, { srcStart: 3.5, srcEnd: 4.5, kept: true });
  assert.deepEqual(out.map((r) => [r.srcStart, r.srcEnd, r.kept]), [
    [0, 4, true],
    [4, 4.5, true],
    [4.5, 5, false],
    [5, 8, true],
  ]);
  assert.equal(out[1].reason, "speech");
});

test("a span across several ranges sets them all and leaves edges contiguous", () => {
  const out = applySpan(ranges, { srcStart: 2, srcEnd: 6, kept: false });
  for (let i = 1; i < out.length; i++) assert.equal(out[i].srcStart, out[i - 1].srcEnd);
  assert.deepEqual(out.filter((r) => !r.kept).map((r) => [r.srcStart, r.srcEnd]), [[2, 4], [4, 5], [5, 6]]);
});

test("refuses a span shorter than a frame or one that removes everything", () => {
  assert.throws(() => applySpan(ranges, { srcStart: 1, srcEnd: 1.005, kept: false }), /longer span/);
  assert.throws(() => applySpan(ranges, { srcStart: 0, srcEnd: 8, kept: false }), /Keep at least one/);
});
