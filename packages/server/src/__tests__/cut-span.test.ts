import assert from "node:assert/strict";
import { test } from "node:test";
import type { CutRange, ProjectState, WordTiming } from "@vibe-edit/shared";
import { applySpan, applySpanWithBounds, cutChange, cutTimeOf, rejectTakeInState, sameCut, spanEdgeWindow, wordEdgesMiss, wordEdgeWindows, wordEdgeWindowsPastMiddle, wordIndicesFor } from "../cut-span.js";

const ranges: CutRange[] = [
  { id: "r1", srcStart: 0, srcEnd: 4, recStart: 0, duration: 4, kept: true, reason: "speech", text: "one two three four" },
  { id: "r2", srcStart: 4, srcEnd: 5, recStart: 4, duration: 1, kept: false, reason: "silence" },
  { id: "r3", srcStart: 5, srcEnd: 8, recStart: 4, duration: 3, kept: true, reason: "speech", text: "five six seven" },
];
const words: WordTiming[] = ["one", "two", "three", "four"].map((w, i) => ({ word: w, start: i + 0.1, end: i + 0.8 }));

test("a precise restoration retires the pause hint across a breath without erasing another review", () => {
  const checked: CutRange[] = [
    ranges[0],
    { ...ranges[1], srcEnd: 4.4, duration: 0.4, decisionId: "pause", reviewNote: "Inspect the source picture." },
    { ...ranges[1], id: "breath", srcStart: 4.4, duration: 0.6, reason: "breath", decisionId: "pause" },
    ranges[2],
    { ...ranges[1], id: "other", srcStart: 8, srcEnd: 9, decisionId: "other", reviewNote: "Check another pause." },
  ];
  for (const srcStart of [4.1, 4.5]) {
    const out = applySpan(checked, { srcStart, srcEnd: srcStart + 0.25, kept: true });
    assert.deepEqual(out.flatMap(r => r.reviewNote ? [r.reviewNote] : []), ["Check another pause."]);
    assert.equal(checked[1].reviewNote, "Inspect the source picture.");
  }
  const mistake = checked.map(r => r.id === "r2" ? { ...r, reason: "mistake" as const } : r);
  assert.ok(applySpan(mistake, { srcStart: 4.5, srcEnd: 4.9, kept: true })[1].reviewNote);
});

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
  // Without the frame rate the 10 ms piece left between two cuts still goes: it would play as a flash.
  const legacy = applySpanWithBounds(off, { srcStart: 0.46, srcEnd: 2, kept: false });
  assert.deepEqual(spanOf(legacy.ranges)[1], [0.45, 0.46, false]);
  assert.deepEqual(legacy.sliversMerged, [{ srcStart: 0.45, srcEnd: 0.46 }]);
});

test("a kept piece left under a frame between two cuts is cut with the span", () => {
  const off: CutRange[] = [
    { id: "a", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true, reason: "speech" },
    { id: "b", srcStart: 1, srcEnd: 1.02, recStart: 1, duration: 0.02, kept: true, reason: "speech" },
    { id: "c", srcStart: 1.02, srcEnd: 2, recStart: 1.02, duration: 0.98, kept: false, reason: "silence" },
    { id: "d", srcStart: 2, srcEnd: 3, recStart: 1.02, duration: 1, kept: true, reason: "speech" },
  ];
  const out = applySpanWithBounds(off, { srcStart: 0, srcEnd: 1, kept: false }, [], { fps: 30 });
  assert.deepEqual(out.ranges.map((r) => [r.srcStart, r.srcEnd, r.kept]), [[0, 1, false], [1, 1.02, false], [1.02, 2, false], [2, 3, true]]);
  assert.deepEqual(out.sliversMerged, [{ srcStart: 1, srcEnd: 1.02 }]);
});

test("a kept piece under 80 ms left between two word cuts goes too, unless a word is in it", () => {
  const cut: CutRange[] = [
    { id: "a", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: false, reason: "trim" },
    { id: "b", srcStart: 1, srcEnd: 4, recStart: 0, duration: 3, kept: true, reason: "speech" },
  ];
  const ws: WordTiming[] = [{ word: "so", start: 1.2, end: 1.5 }, { word: "then", start: 2.2, end: 2.6 }];
  const out = applySpanWithBounds(cut, { srcStart: 1.0667, srcEnd: 2, kept: false }, ws, { fps: 30 });
  assert.deepEqual(out.sliversMerged, [{ srcStart: 1, srcEnd: 1.066667 }]);
  assert.ok(out.ranges.every((r) => r.srcEnd <= 2 + 1e-6 ? !r.kept : r.kept));
  // A short word is never taken: a 60 ms kept piece holding the middle of "a" stays.
  const withWord: WordTiming[] = [{ word: "a", start: 1.0, end: 1.06 }, ...ws];
  const kept = applySpanWithBounds(cut, { srcStart: 1.0667, srcEnd: 2, kept: false }, withWord, { fps: 30 });
  assert.deepEqual(kept.sliversMerged, []);
  assert.equal(kept.ranges.find((r) => r.srcStart === 1)?.kept, true);
});

test("a one-frame cut given in millisecond times is accepted and lands on that frame", () => {
  const long: CutRange[] = [{ id: "r", srcStart: 0, srcEnd: 90, recStart: 0, duration: 90, kept: true, reason: "speech" }];
  const out = applySpanWithBounds(long, { srcStart: 38.967, srcEnd: 39.0, kept: false }, [], { fps: 30 });
  assert.deepEqual([out.srcStart, out.srcEnd], [38.966667, 39]);
  for (const fps of [24, 25, 30, 30000 / 1001, 50, 60]) {
    for (const i of [1, 7, 100, 1169, 1500]) {
      const a = Number((i / fps).toFixed(3));
      const b = Number(((i + 1) / fps).toFixed(3));
      for (const kept of [false, true]) {
        const base = kept ? [{ ...long[0], kept: false }, { ...long[0], id: "k", srcStart: 90, srcEnd: 91, kept: true }] : long;
        const got = applySpanWithBounds(base, { srcStart: a, srcEnd: b, kept }, [], { fps });
        assert.deepEqual([Math.round(got.srcStart * fps), Math.round(got.srcEnd * fps)], [i, i + 1], `${fps} fps frame ${i} kept ${kept}`);
      }
    }
  }
});

test("a cut reports only the spans that changed, with frames, and the new length", () => {
  const out = applySpan(ranges, { srcStart: 1, srcEnd: 2, kept: false }, words, { fps: 30 });
  assert.deepEqual(cutChange(ranges, out, 30), {
    changed: [{ srcStart: 1, srcEnd: 2, startFrame: 30, endFrame: 60, now: "cut" }],
    durationSec: { before: 7, after: 6 },
  });
  assert.deepEqual(cutChange(ranges, ranges, 30).changed, []);
});

test("cut edges are looked for in the gap between words, never past a word's middle", () => {
  const ws: WordTiming[] = [
    { word: "of", start: 95.2, end: 95.4 },
    { word: "course,", start: 96.3, end: 96.833 },
    { word: "the", start: 97.1, end: 97.3 },
  ];
  const [, end] = wordEdgeWindows(ws, 1, 1, false, { lo: 0, hi: 120 });
  assert.equal(end.mode, "min");
  assert.ok(end.lo >= (96.3 + 96.833) / 2 && end.lo <= 96.833 - 0.05, `lo ${end.lo}`);
  assert.ok(end.hi <= (97.1 + 97.3) / 2 && end.hi >= 97.1, `hi ${end.hi}`);
  // An edge given inside a word moves to the gap on its nearer side; one in a gap stays if quiet.
  const inside = spanEdgeWindow(ws, 96.8, "end", false, { lo: 0, hi: 120 });
  assert.equal(inside.mode, "min");
  assert.ok(inside.lo > 96.5 && inside.hi < 97.25);
  const between = spanEdgeWindow(ws, 96.95, "end", false, { lo: 0, hi: 120 });
  assert.equal(between.mode, "keep");
  assert.equal(between.t, 96.95);
});

test("rejecting a take group keeps every take and stops the proposal", () => {
  const base = {
    cutRanges: [
      { id: "a", srcStart: 0, srcEnd: 2, recStart: 0, duration: 2, kept: true, reason: "speech", takeGroupId: "tg1", takeIndex: 1, proposed: true, proposal: "keep one" },
      { id: "b", srcStart: 2, srcEnd: 4, recStart: 2, duration: 2, kept: true, reason: "speech", takeGroupId: "tg1", takeIndex: 2, proposed: true, proposal: "keep one" },
    ],
    takeGroups: [{ id: "tg1", proposed: true, takes: [
      { takeIndex: 1, start: 0, end: 2, score: 1, selected: true },
      { takeIndex: 2, start: 2, end: 4, score: 2, selected: true },
    ] }],
  } as unknown as ProjectState;
  const out = rejectTakeInState(base, "tg1");
  assert.equal(out.restored, 0);
  assert.ok(sameCut(out.cutRanges, base.cutRanges));
  assert.ok(out.cutRanges.every((r) => !r.proposed && !r.proposal));
  assert.equal(out.takeGroups[0].rejected, true);
  assert.equal(out.takeGroups[0].proposed, undefined);
  assert.throws(() => rejectTakeInState({ ...base, takeGroups: out.takeGroups } as ProjectState, "tg1"), /already rejected/);
  assert.throws(() => rejectTakeInState(base, "tg9"), /not found/);
  // A take the first cut removed goes back.
  const decided = { ...base, cutRanges: [base.cutRanges[0], { ...base.cutRanges[1], kept: false, reason: "retake", proposed: undefined }] } as ProjectState;
  const back = rejectTakeInState(decided, "tg1");
  assert.equal(back.restored, 1);
  assert.ok(back.cutRanges.every((r) => r.kept));
  assert.deepEqual(back.cutRanges.map((r) => r.recStart), [0, 2]);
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

test("a word cut's edges may look outside their gap but never past the middle of the words it covers", () => {
  const ws: WordTiming[] = [{ word: "Well", start: 0.5, end: 1.0 }, { word: "it", start: 1.0, end: 1.1 }, { word: "works", start: 1.4, end: 1.8 }];
  const [first, last] = wordEdgeWindows(ws, 1, 1, false, { lo: 0, hi: 3 });
  assert.equal(first.maxT, 1.05);
  assert.equal(last.minT, 1.05);
  assert.equal(wordEdgesMiss(ws, 1, 1, [1.0, 1.233333], 30), null);
  // An edge pair that skips the word, or crosses, is never saved.
  assert.match(wordEdgesMiss(ws, 1, 1, [1.133333, 1.233333], 30) ?? "", /start edge at 1\.133 s is past the middle of "it"/);
  assert.match(wordEdgesMiss(ws, 0, 1, [0.6, 1.0], 30) ?? "", /end edge at 1\.000 s is before the middle of "it"/);
  assert.match(wordEdgesMiss(ws, 1, 1, [1.233333, 1.0], 30) ?? "", /cross/);
});

test("a word cut measured again keeps its start at or before the first middle and its end past the last", () => {
  const ws: WordTiming[] = [{ word: "Then", start: 0.5, end: 0.85 }, { word: "it", start: 0.95, end: 1.05 }, { word: "ran", start: 1.05, end: 1.5 }];
  const bounds = { lo: 0, hi: 3 };
  const [first, last] = wordEdgeWindows(ws, 1, 1, false, bounds);
  assert.equal(last.lo, 1);
  const strict = wordEdgeWindowsPastMiddle(ws, 1, 1, bounds);
  assert.ok(strict);
  const [a, b] = strict;
  assert.ok(a.hi < 1 && a.hi > 0.99 && a.lo === first.lo && a.maxT! < 1, JSON.stringify(a));
  assert.ok(b.lo > 1 && b.lo < 1.01 && b.hi === last.hi && b.minT === b.lo, JSON.stringify(b));
  for (const w of strict) assert.ok(w.lo <= w.t && w.t <= w.hi && w.lo <= w.center && w.center <= w.hi, JSON.stringify(w));
  // No room past the middle: the cut ends where the cut list does.
  assert.equal(wordEdgeWindowsPastMiddle(ws, 1, 1, { lo: 0, hi: 1 }), null);
});

test("a phrase is counted in the recording unless the caller counts the copies still in the cut", () => {
  const said: WordTiming[] = ["go", "now", "go", "really", "now", "go", "now"].map((word, i) => ({ word, start: i, end: i + 0.5 }));
  const cut: CutRange[] = [
    { id: "a", srcStart: 0, srcEnd: 2, recStart: 0, duration: 2, kept: false },
    { id: "b", srcStart: 2, srcEnd: 3, recStart: 0, duration: 1, kept: true },
    { id: "c", srcStart: 3, srcEnd: 4, recStart: 1, duration: 1, kept: false },
    { id: "d", srcStart: 4, srcEnd: 7, recStart: 1, duration: 3, kept: true },
  ];
  // In the recording "go now" is said at words 0 and 5; the cut ranges change nothing.
  assert.deepEqual(wordIndicesFor(said, { phrase: "go now", occurrence: 2 }, cut), { startWord: 5, endWord: 6, text: "go now" });
  assert.throws(() => wordIndicesFor(said, { phrase: "go now", occurrence: 3 }, cut), /said 2 time\(s\)\. Pick/);
  // The cut plays "go now go now": the first copy runs across the removed "really".
  const kept = { phrase: "go now", occurrenceIn: "kept" as const };
  assert.deepEqual(wordIndicesFor(said, { ...kept, occurrence: 1 }, cut), { startWord: 2, endWord: 4, text: "go now" });
  assert.deepEqual(wordIndicesFor(said, { ...kept, nearSec: 6 }, cut), { startWord: 5, endWord: 6, text: "go now" });
  assert.throws(() => wordIndicesFor(said, kept, cut), /said 2 times in the current cut \(at 2\.0 s, 5\.0 s\)/);
  assert.throws(() => wordIndicesFor(said, { phrase: "really", occurrenceIn: "kept" }, cut), /not in the current cut/);
  assert.equal(cutTimeOf(cut, { srcStart: 5, srcEnd: 6.5 }), 2);
  assert.equal(cutTimeOf(cut, { srcStart: 3.2, srcEnd: 4.5 }), 1);
  assert.equal(cutTimeOf(cut, { srcStart: 0.5, srcEnd: 1.5 }), null);
});
