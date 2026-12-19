import test from "node:test";
import assert from "node:assert/strict";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { previewNote, recordTime, spokenAt } from "../src/timeline.ts";

const say = (text: string, from: number) => text.split(" ").map((word, i) => ({ word, start: from + i * 0.4, end: from + i * 0.4 + 0.3 }));
// The rendered version removed the retake "um so basically" at 2.5 to 3.8 s.
const version = { id: "v2", cutMap: { removedSpans: [{ atOriginalSec: 2.5, removedSec: 1.3, outputSec: 2.5 }] } } as VersionRecord;
const words = [...say("we start right here", 0.4), ...say("um so basically", 2.6), ...say("and then we go", 4.5)];
const cut = (retakeKept: boolean) => ({
  words,
  cutRanges: [
    { id: "r1", srcStart: 0, srcEnd: 2.5, kept: true },
    { id: "r2", srcStart: 2.5, srcEnd: 3.8, kept: retakeKept },
    { id: "r3", srcStart: 3.8, srcEnd: 7, kept: true },
  ],
}) as unknown as ProjectState;

test("a note on speech that was just put back is held until the render, not pinned to other words", () => {
  const putBack = cut(true);
  // The rendered version has no such moment. Its clock lands on the join, after the put-back words.
  assert.equal(recordTime(3.1, version), 2.5);
  assert.equal(spokenAt(putBack, recordTime(3.1, version), version), "");
  assert.equal(spokenAt(putBack, recordTime(3.1, version) + 0.8, version), "and then we go");
  const note = previewNote(putBack, 3.1, version);
  assert.deepEqual(note, { blocked: true, quote: "um so basically" });
  // The first frame of the put-back span is not in the render either. The frame after the span is.
  assert.equal(previewNote(putBack, 2.5, version).blocked, true);
  assert.equal(previewNote(putBack, 3.8, version).blocked, false);
});

test("during the preview a note quotes the words under the playhead", () => {
  const putBack = cut(true);
  assert.deepEqual(previewNote(putBack, 1.3, version), { blocked: false, quote: "we start right here" });
  const later = previewNote(putBack, 5, version);
  assert.deepEqual(later, { blocked: false, quote: "and then we go" });
  assert.equal(later.quote, spokenAt(putBack, recordTime(5, version), version), "the same words the render plays there");
  // Still removed: the playhead can only rest here in the original, and the note is about the cut.
  assert.deepEqual(previewNote(cut(false), 3.1, version), { blocked: false, quote: "um so basically" });
  assert.deepEqual(previewNote(putBack, 6.9, version), { blocked: false, quote: "" });
});
