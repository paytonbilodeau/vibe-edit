import assert from "node:assert/strict";
import { test } from "node:test";
import type { CutRange, WordTiming } from "@vibe-edit/shared";
import { applySpan, applySpanWithBounds, sameCut } from "../cut-span.js";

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

const spanOf = (rs: CutRange[]) => rs.map((r) => [+r.srcStart.toFixed(4), +r.srcEnd.toFixed(4), r.kept]);
const onFrame = (t: number, fps: number) => Math.abs(t * fps - Math.round(t * fps)) < 1e-4;

test("with the frame rate, span edges land on frames and a keep grows outward", () => {
  const out = applySpan(ranges, { srcStart: 4.31, srcEnd: 4.355, kept: true }, [], { fps: 30 });
  assert.deepEqual(spanOf(out), [[0, 4, true], [4, 4.3, false], [4.3, 4.3667, true], [4.3667, 5, false], [5, 8, true]]);
  // A keep thinner than a frame grows to a whole frame instead of vanishing at render.
  const thin = applySpan(ranges, { srcStart: 4.5, srcEnd: 4.51, kept: true }, [], { fps: 24 });
  const piece = thin.find((r) => r.kept && r.srcStart > 4 && r.srcEnd < 5)!;
  assert.ok(onFrame(piece.srcStart, 24) && onFrame(piece.srcEnd, 24), JSON.stringify(spanOf(thin)));
  assert.ok(piece.srcEnd - piece.srcStart >= 1 / 24 - 1e-6);
});

test("a cut shrinks inward to whole frames, and one under a frame is refused", () => {
  const out = applySpan(ranges, { srcStart: 1.01, srcEnd: 1.99, kept: false }, [], { fps: 30 });
  assert.deepEqual(spanOf(out).slice(0, 3), [[0, 1.0333, true], [1.0333, 1.9667, false], [1.9667, 4, true]]);
  assert.throws(() => applySpan(ranges, { srcStart: 1.01, srcEnd: 1.03, kept: false }, [], { fps: 24 }),
    /at least one frame \(42 ms at 24 fps\)/);
});

test("a span next to a kept range joins it, so the two play as one piece", () => {
  const thin: CutRange[] = [
    { id: "a", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true, reason: "speech" },
    { id: "b", srcStart: 1, srcEnd: 2, recStart: 1, duration: 1, kept: false, reason: "silence" },
    { id: "c", srcStart: 2, srcEnd: 3, recStart: 1, duration: 1, kept: true, reason: "speech" },
  ];
  const joined = applySpan(thin, { srcStart: 1, srcEnd: 1.02, kept: true }, [], { fps: 30 });
  assert.deepEqual(spanOf(joined).slice(0, 3), [[0, 1, true], [1, 1.0333, true], [1.0333, 2, false]]);
});

test("a span edge that would leave a sliver of a range under a frame takes the sliver too", () => {
  // Engine ranges need not start on a frame: 0.45 s is between frames at 30 fps.
  const off: CutRange[] = [
    { id: "a", srcStart: 0, srcEnd: 0.45, recStart: 0, duration: 0.45, kept: false, reason: "silence" },
    { id: "b", srcStart: 0.45, srcEnd: 4, recStart: 0, duration: 3.55, kept: true, reason: "speech" },
  ];
  const out = applySpan(off, { srcStart: 0.46, srcEnd: 2, kept: false }, [], { fps: 30 });
  assert.deepEqual(spanOf(out), [[0, 0.45, false], [0.45, 2, false], [2, 4, true]]);
  const legacy = applySpan(off, { srcStart: 0.46, srcEnd: 2, kept: false });
  assert.deepEqual(spanOf(legacy)[1], [0.45, 0.46, true]);
});

test("a kept piece left under a frame between two cuts is refused", () => {
  const off: CutRange[] = [
    { id: "a", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true, reason: "speech" },
    { id: "b", srcStart: 1, srcEnd: 1.02, recStart: 1, duration: 0.02, kept: true, reason: "speech" },
    { id: "c", srcStart: 1.02, srcEnd: 2, recStart: 1.02, duration: 0.98, kept: false, reason: "silence" },
    { id: "d", srcStart: 2, srcEnd: 3, recStart: 1.02, duration: 1, kept: true, reason: "speech" },
  ];
  assert.throws(() => applySpan(off, { srcStart: 0, srcEnd: 1, kept: false }, [], { fps: 30 }), /kept piece shorter than one frame/);
});

test("the same cut in different pieces counts as unchanged", () => {
  const again = applySpan(ranges, { srcStart: 4, srcEnd: 5, kept: false }, [], { fps: 30 });
  assert.ok(sameCut(again, ranges));
  assert.ok(sameCut(applySpan(ranges, { srcStart: 1, srcEnd: 2, kept: true }, [], { fps: 30 }), ranges));
  assert.ok(!sameCut(applySpan(ranges, { srcStart: 4, srcEnd: 4.5, kept: true }, [], { fps: 30 }), ranges));
});

test("single-frame cuts and keeps round-trip through six-decimal seconds", () => {
  for (const fps of [24, 30, 30000 / 1001, 60]) {
    for (let i = 0; i < 3 * fps; i++) {
      for (const kept of [false, true]) {
        const original = [{ ...ranges[0], kept: !kept }, ranges[1], ranges[2]];
        const first = applySpanWithBounds(original, { srcStart: i / fps, srcEnd: (i + 1) / fps, kept }, [], { fps });
        const again = applySpanWithBounds(original, { srcStart: first.srcStart, srcEnd: first.srcEnd, kept }, [], { fps });
        assert.deepEqual(again, first);
      }
    }
  }
});
