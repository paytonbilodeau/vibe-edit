import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CutRange, WordTiming } from "@vibe-edit/shared";
import { applyTranscriptEdits, cleanWord, keptSpansNear, refreshRangeTexts, wordsForCheck } from "../transcript.js";

const words = (texts: string[], step = 0.5): WordTiming[] =>
  texts.map((word, i) => ({ word, start: i * step, end: i * step + 0.4 }));

const text = (ws: WordTiming[]) => ws.map((w) => w.word).join(" ");

describe("transcript edits", () => {
  test("a manual correction clears recognition confidence only on corrected words", () => {
    const input = words(["one", "two", "three", "four", "five"]).map(w => ({ ...w, confidence: 0.2 }));
    const out = applyTranscriptEdits(input, [
      { index: 0, replace: "One" }, { index: 1, op: "merge" }, { index: 3, op: "split", replace: "for a" },
    ]);
    assert.deepEqual(out.words.map(w => w.confidence), [undefined, undefined, undefined, undefined, 0.2]);
    assert.equal(input[0].confidence, 0.2);
  });

  test("an empty replace deletes the word and leaves no double space", () => {
    const r = applyTranscriptEdits(words(["so", "um", "this", "works"]), [{ index: 1, replace: "" }]);
    assert.equal(text(r.words), "so this works");
    assert.ok(!text(r.words).includes("  "));
  });

  test("delete removes a run of words", () => {
    const r = applyTranscriptEdits(words(["a", "b", "c", "d"]), [{ op: "delete", index: 1, count: 2 }]);
    assert.equal(text(r.words), "a d");
  });

  test("insert puts a timed word in the gap after the index", () => {
    const r = applyTranscriptEdits(words(["open", "app"]), [{ op: "insert", index: 0, text: "the" }]);
    assert.equal(text(r.words), "open the app");
    const the = r.words[1];
    assert.ok(the.start >= r.words[0].end - 1e-6 && the.end <= r.words[2].start + 1e-6);
  });

  test("insert before shares time when there is no gap", () => {
    const ws: WordTiming[] = [{ word: "world", start: 1, end: 1.4 }];
    const r = applyTranscriptEdits(ws, [{ op: "insert", index: 0, text: "hello", position: "before" }]);
    assert.equal(text(r.words), "hello world");
    assert.ok(r.words[0].start >= 0.5 && r.words[0].end <= r.words[1].start + 1e-6);
  });

  test("merge joins a split word and keeps its full span", () => {
    const r = applyTranscriptEdits(words(["auto", "mation", "rocks"]), [{ op: "merge", index: 0 }]);
    assert.equal(text(r.words), "automation rocks");
    assert.equal(r.words[0].start, 0);
    assert.equal(r.words[0].end, 0.9);
  });

  test("a replace with spaces splits into timed words so highlights stay aligned", () => {
    const r = applyTranscriptEdits(words(["NewYork", "is", "big"]), [{ index: 0, replace: "New York" }]);
    assert.equal(r.words.length, 4);
    assert.equal(r.words[0].word, "New");
    assert.equal(r.words[1].word, "York");
    assert.equal(r.words[0].start, 0);
    assert.equal(r.words[1].end, 0.4);
    assert.ok(r.words[0].end <= r.words[1].start + 1e-6);
  });

  test("indexes refer to the transcript before the call", () => {
    const r = applyTranscriptEdits(words(["a", "b", "c", "d"]), [
      { op: "delete", index: 0 },
      { index: 2, replace: "C" },
      { op: "insert", index: 3, text: "e" },
    ]);
    assert.equal(text(r.words), "b C d e");
    assert.equal(r.applied.length, 3);
  });

  test("find replaces by spelling and keeps the old call shape working", () => {
    const r = applyTranscriptEdits(words(["cloud", "code", "rocks."]), [{ find: "cloud", replace: "Claude" }, { find: "rocks", replace: "rocks!" }]);
    assert.equal(text(r.words), "Claude code rocks!");
  });

  test("hidden characters are removed on save and empty words dropped", () => {
    const r = applyTranscriptEdits([
      { word: "hi\u200b", start: 0, end: 0.3 },
      { word: "\u200b", start: 0.3, end: 0.4 },
      { word: "there", start: 0.5, end: 0.8 },
    ], [{ index: 2, replace: "there." }]);
    assert.equal(text(r.words), "hi there.");
    assert.equal(cleanWord(" a\u00a0\u200d b "), "a b");
  });

  test("bad edits are skipped with a reason", () => {
    const r = applyTranscriptEdits(words(["a"]), [{ op: "merge", index: 0 }, { op: "delete", index: 9 }, { find: "zzz", replace: "y" }]);
    assert.equal(r.skipped.length, 3);
    assert.equal(text(r.words), "a");
  });

  test("cut-range text follows the new words", () => {
    const ranges = [
      { id: "r1", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true },
      { id: "r2", srcStart: 1, srcEnd: 2, recStart: 1, duration: 1, kept: false },
    ] as CutRange[];
    const r = applyTranscriptEdits(words(["a", "b", "c", "d"]), [{ index: 2, replace: "see" }]);
    const out = refreshRangeTexts(ranges, r.words);
    assert.equal(out[0].text, "a b");
    assert.equal(out[1].text, "see d");
    assert.equal(out[1].beforeText, "a b");
  });
});

test("find requires replacement text, with empty text reserved for deletion", () => {
  const original = words(["no", "way", "no", "thanks"]);
  assert.throws(() => applyTranscriptEdits(original, [{ index: 3, replace: "yes" }, { find: "no" }]), /replace/);
  assert.equal(text(original), "no way no thanks");
  assert.equal(text(applyTranscriptEdits(original, [{ find: "no", replace: "" }]).words), "way thanks");
});

test("conflicting edits reject the entire batch", () => {
  const original = words(["a", "b", "c", "d"]);
  const remove = { op: "delete", index: 1 } as const;
  const merge = { op: "merge", index: 0 } as const;
  for (const edits of [
    [{ op: "delete", index: 0, count: 2 }, remove],
    [{ index: 3, replace: "end" }, { op: "delete", index: 3 }],
    [merge, { op: "split", index: 1, replace: "a b" }],
    [{ find: "b", replace: "new" }, remove],
    [merge, { op: "insert", index: 0, text: "inside" }],
  ] as Parameters<typeof applyTranscriptEdits>[1][]) {
    assert.throws(() => applyTranscriptEdits(original, edits), /overlap/i);
    assert.equal(text(original), "a b c d");
  }
});

test("inserts at a shared boundary keep their order across splits, deletes and merges", () => {
  const result = applyTranscriptEdits(words(["ab", "c", "d", "e"]), [
    { op: "insert", index: 0, text: "one" },
    { op: "insert", index: 0, text: "two" },
    { op: "insert", index: 1, text: "three", position: "before" },
    { op: "split", index: 0, replace: "a b" },
    { op: "delete", index: 1 },
    { op: "merge", index: 2 },
  ]);
  assert.equal(text(result.words), "a b one two three de");
  assert.ok(result.words.every((w, i) => w.end > w.start && (!i || w.start >= result.words[i - 1].end)));
});

test("explicit insert times must fit the original gap", () => {
  const original = words(["open", "app"]);
  for (const [startSec, endSec] of [[10, 11], [0.45, 0.43], [0.2, 0.46], [0.46, 0.55], [0.45, 0.45]]) {
    assert.throws(() => applyTranscriptEdits(original, [{ op: "insert", index: 0, text: "the", startSec, endSec }]), /gap|time/i);
  }
  const edit = { op: "insert", index: 0, text: "the", startSec: 0.42, endSec: 0.44 } as const;
  assert.deepEqual(applyTranscriptEdits(original, [edit]).words[1], { word: "the", start: 0.42, end: 0.44 });
});

test("silent and cut-edge words from the check can be dismissed with a reason", async () => {
  const { transcriptEdit } = await import("../schemas.js");
  for (const kind of ["silent_word", "cut_edge_word"] as const) {
    const edit = transcriptEdit.parse({ op: "dismiss", index: 1, kind, reason: "Heard it at the join." });
    const out = applyTranscriptEdits(words(["one", "two"]), [edit]);
    assert.equal(out.words[1].dismissedIssues?.[kind], "Heard it at the join.");
  }
});

test("a dismissal of a word at a cut holds only while the cut next to the word stays the same", () => {
  const r = (s: number, e: number, kept: boolean): CutRange => ({ id: `r${s}`, srcStart: s, srcEnd: e, recStart: 0, duration: e - s, kept });
  const at11 = [r(0, 1.1, true), r(1.1, 3.6, false), r(3.6, 9, true)];
  const ws: WordTiming[] = [{ word: "one", start: 0.5, end: 0.95 }, { word: "long", start: 1.0, end: 1.6 }, { word: "next", start: 3.6, end: 4.2 }];
  const out = applyTranscriptEdits(ws, [
    { op: "dismiss", index: 1, kind: "cut_edge_word", reason: "Sounds whole." },
    { op: "dismiss", index: 1, kind: "low_confidence", reason: "Spelled right." },
  ], at11);
  assert.equal(out.words[1].dismissedCut?.cut_edge_word, keptSpansNear(at11, ws[1]));
  assert.equal(out.words[1].dismissedCut?.low_confidence, undefined);
  // The same cut, or a change far from the word: the dismissal holds.
  assert.deepEqual(wordsForCheck(out.words, at11)[1].dismissedIssues, out.words[1].dismissedIssues);
  const far = [r(0, 1.1, true), r(1.1, 3.6, false), r(3.6, 6, true), r(6, 7, false), r(7, 9, true)];
  assert.equal(wordsForCheck(out.words, far)[1].dismissedIssues?.cut_edge_word, "Sounds whole.");
  // Touching kept ranges play as one piece, so splitting a kept range there changes nothing.
  const split = [r(0, 0.6, true), r(0.6, 1.1, true), r(1.1, 3.6, false), r(3.6, 9, true)];
  assert.equal(wordsForCheck(out.words, split)[1].dismissedIssues?.cut_edge_word, "Sounds whole.");
  // The edge moved through the word: checked again. The text dismissal stays.
  const at13 = [r(0, 1.3, true), r(1.3, 3.6, false), r(3.6, 9, true)];
  assert.deepEqual(wordsForCheck(out.words, at13)[1].dismissedIssues, { low_confidence: "Spelled right." });
  // A mark with no recorded cut is checked again.
  const bare = [{ ...ws[1], dismissedIssues: { silent_word: "Heard it." } }];
  assert.deepEqual(wordsForCheck(bare, at11)[0].dismissedIssues, {});
});

test("one dismissal counts as one changed word, and repeating it changes nothing", () => {
  const r = (s: number, e: number, kept: boolean): CutRange => ({ id: `r${s}`, srcStart: s, srcEnd: e, recStart: 0, duration: e - s, kept });
  const cut = [r(0, 1.1, true), r(1.1, 3.6, false), r(3.6, 9, true)];
  const ws: WordTiming[] = [{ word: "one", start: 0.5, end: 0.95 }, { word: "long", start: 1.0, end: 1.6 }];
  const first = applyTranscriptEdits(ws, [{ op: "dismiss", index: 1, kind: "silent_word", reason: "Heard it." }], cut);
  assert.equal(first.changed, 1);
  const again = applyTranscriptEdits(first.words, [{ op: "dismiss", index: 1, kind: "silent_word", reason: "Heard it." }], cut);
  assert.equal(again.changed, 0);
  // The same reason on a new cut next to the word is one change.
  const moved = [r(0, 1.3, true), r(1.3, 3.6, false), r(3.6, 9, true)];
  assert.equal(applyTranscriptEdits(first.words, [{ op: "dismiss", index: 1, kind: "silent_word", reason: "Heard it." }], moved).changed, 1);
});

test("range context uses half-open midpoints, six neighbors and transcript order", () => {
  const range: CutRange = { id: "r", srcStart: 7.2, srcEnd: 9.2, recStart: 0, duration: 2, kept: true, reason: "speech" };
  const ws = words(Array.from({ length: 18 }, (_, i) => String(i)), 1);
  const [r] = refreshRangeTexts([range], ws);
  assert.deepEqual([r.beforeText, r.text, r.afterText], ["1 2 3 4 5 6", "7 8", "9 10 11 12 13 14"]);
  [ws[7], ws[8]] = [ws[8], ws[7]];
  assert.equal(refreshRangeTexts([range], ws)[0].text, "8 7");
});
