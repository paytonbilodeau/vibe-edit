import { test } from "node:test";
import assert from "node:assert/strict";
import type { CutRange } from "@vibe-edit/shared";
import { groupAt, groupCuts, reasonLabel } from "../src/cutGroups.ts";

let rec = 0;
function r(id: string, srcStart: number, srcEnd: number, kept: boolean, reason: CutRange["reason"], extra: Partial<CutRange> = {}): CutRange {
  const x: CutRange = { id, srcStart, srcEnd, recStart: rec, duration: srcEnd - srcStart, kept, reason, ...extra };
  if (kept) rec += srcEnd - srcStart;
  return x;
}

const ranges = [
  r("r1", 0, 0.4, false, "silence"),
  r("r2", 0.4, 0.6, false, "breath"),
  r("r3", 0.6, 1.0, false, "silence"),
  r("r4", 1.0, 1.1, false, "breath"),
  r("r5", 1.1, 4.0, true, "speech", { text: "Hello there" }),
  r("r6", 4.0, 4.3, false, "silence"),
  r("r7", 4.3, 7.0, true, "speech"),
  r("r8", 7.0, 9.0, false, "retake", { text: "take one" }),
  r("r9", 9.0, 9.2, false, "breath"),
];

test("adjacent removed ranges merge into one decision row", () => {
  const g = groupCuts(ranges);
  assert.equal(g.length, 3);
  assert.deepEqual(g[0].rangeIds, ["r1", "r2", "r3", "r4"]);
  assert.equal(g[0].label, "2 pauses + 2 breaths");
  assert.ok(Math.abs(g[0].duration - 1.1) < 1e-9);
  assert.deepEqual(g[2].rangeIds, ["r8", "r9"]);
  assert.equal(g[2].label, "retake + breath");
  assert.equal(g[2].text, "take one");
});

test("kept rows appear only when asked", () => {
  const g = groupCuts(ranges, { showKept: true });
  assert.equal(g.length, 5);
  assert.equal(g[1].kept, true);
  assert.equal(g[1].label, "speech");
});

test("a server decision id splits a run", () => {
  const split = ranges.map((x) => ({ ...x, decisionId: x.id === "r3" || x.id === "r4" ? "d2" : "d1" }));
  const g = groupCuts(split as CutRange[]);
  assert.deepEqual(g[0].rangeIds, ["r1", "r2"]);
  assert.deepEqual(g[1].rangeIds, ["r3", "r4"]);
});

test("groupAt finds the row under the playhead", () => {
  const g = groupCuts(ranges);
  assert.equal(groupAt(g, 0.5)?.id, "r1");
  assert.equal(groupAt(g, 2), undefined);
  assert.equal(reasonLabel({ filler: 3 }), "3 fillers");
});

test("with the transcript, a row reads from the words inside its times, not the text stored on the range", () => {
  const words = "one two three four five six seven eight nine".split(" ").map((word, i) => ({ word, start: i, end: i + 0.6 }));
  // The stored text is from before the range grew to cover "four" and "five".
  const stale = [r("a", 0, 2.9, true, "speech", { text: "one two three" }), r("b", 2.9, 5, false, "retake", { text: "four", afterText: "five six" }), r("c", 5, 9, true, "speech")];
  const [row] = groupCuts(stale, { words });
  assert.deepEqual([row.beforeText, row.text, row.afterText], ["one two three", "four five", "six seven eight nine"]);
  // Without a transcript the stored text is all there is.
  assert.equal(groupCuts(stale)[0].text, "four");
  // A word belongs to the row that holds its middle, as on the server.
  const edge = groupCuts([r("a", 0, 3.3, true, "speech"), r("b", 3.3, 4.2, false, "trim"), r("c", 4.2, 9, true, "speech")], { words });
  assert.equal(edge[0].text, "four");
});
