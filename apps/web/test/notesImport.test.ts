import { test } from "node:test";
import assert from "node:assert/strict";
import type { WordTiming } from "@vibe-edit/shared";
import { dropTarget, findQuote, importSummary, levelsLock, markedAt, parseNotesFile, placeNote, previewReason, splitByCut, versionNames } from "../src/notesImport.ts";

const vibeNote = {
  format: "vibe-note",
  version: 1,
  media: { kind: "video", name: "short-v2.mp4", durationSec: 20 },
  notes: [
    { id: "n1", atSec: 12.4, endSec: 13.1, category: "caption", text: "Move the caption up.", quote: "and that is the whole trick",
      marks: [{ kind: "box", points: [{ x: 0.1, y: 0.62 }, { x: 1.4, y: 0.74 }], color: "#FBBF24" }, { tool: "pin", points: [{ x: 0.5, y: 0.5 }] }, { kind: "arrow", points: [{ x: 0.1, y: 0.1 }] }] },
    { id: "n2", atSec: 3, category: "weird", text: "Tighten" },
    { id: "n3", atSec: 4, text: "Done already", resolved: true },
    { id: "n4", atSec: 5, text: "" },
  ],
};

test("reads a vibe-note file, clamps marks and drops broken ones", () => {
  const p = parseNotesFile(vibeNote);
  assert.equal(p.notes.length, 2);
  assert.equal(p.resolved, 1);
  assert.equal(p.skipped, 1);
  assert.equal(p.mediaName, "short-v2.mp4");
  const [n1, n2] = p.notes;
  assert.equal(n1.marks.length, 2);
  assert.equal(n1.marks[0].points[1].x, 1);
  assert.deepEqual(n1.marks[0].box, { x: 0.1, y: 0.62, w: 0.9, h: 0.12 });
  assert.equal(n1.marks[1].kind, "point");
  assert.equal(n2.category, "other");
});

test("reads the older Vibe Feedback export", () => {
  const p = parseNotesFile({ schemaVersion: "1.2.0", notes: [{ timestampSec: 2, endTimestampSec: 3, text: "Cut here", category: "cut", spokenQuote: "so anyway" }] });
  assert.equal(p.notes[0].atSec, 2);
  assert.equal(p.notes[0].endSec, 3);
  assert.equal(p.notes[0].quote, "so anyway");
});

test("refuses other files and newer versions in plain words", () => {
  assert.throws(() => parseNotesFile({ hello: 1 }), /not a notes file/);
  assert.throws(() => parseNotesFile({ format: "vibe-note", version: 2, notes: [] }), /version 2\. Update Vibe Edit/);
});

const words: WordTiming[] = "so we start here and that is the whole trick for today and that is the whole trick".split(" ").map((w, i) => ({ word: w, start: i, end: i + 0.8 }));

test("places a note by its quote, nearest match first", () => {
  assert.deepEqual(findQuote(words, "And that is the whole trick!"), [4, 12]);
  const note = parseNotesFile(vibeNote).notes[0];
  const placed = placeNote(note, { words, durationSec: 20, toOutput: (s) => s - 1, isKept: () => true });
  assert.equal(placed.how, "quote");
  assert.equal(placed.atSec, 11);
  assert.ok(Math.abs((placed.endSec ?? 0) - 11.7) < 1e-9);
  const onlyFirst = placeNote(note, { words, durationSec: 20, toOutput: (s) => s, isKept: (s) => s < 10 });
  assert.equal(onlyFirst.atSec, 4);
});

test("falls back to time and reports notes past the end", () => {
  const late = { id: "x", atSec: 30, text: "late", category: "other" as const, marks: [] };
  assert.deepEqual(placeNote(late, { words: [], durationSec: 20, toOutput: (s) => s, isKept: () => true }), { atSec: 19.95, how: "out_of_range" });
  assert.equal(importSummary({ added: 3, byQuote: 1, outOfRange: 1, skipped: 0, resolved: 2 }),
    "Imported 3 notes. 1 moved to where the words are spoken. 1 past the end, placed at the end. 2 already resolved, left out.");
});

const compareDoc = {
  format: "vibe-note",
  version: 1,
  media: { kind: "video", name: "Talk-v3.mp4", durationSec: 40 },
  compare: { kind: "video", name: "Talk-v2.mp4", durationSec: 42 },
  notes: [
    { id: "a", atSec: 5, text: "Tighten here", sourceCut: "Talk-v3.mp4", markedAtSec: 5.4, marks: [{ kind: "point", points: [{ x: 0.5, y: 0.5 }] }] },
    { id: "b", atSec: 7, text: "This read was better", sourceCut: "Talk-v2.mp4" },
  ],
};

test("notes keep where their marks were drawn and which cut they were written on", () => {
  const parsed = parseNotesFile(compareDoc);
  assert.equal(parsed.notes[0].markedAtSec, 5.4);
  assert.equal(parsed.notes[1].sourceCut, "Talk-v2.mp4");
  // Moved with its note: placed at 3 s, the marks were drawn 0.4 s in.
  assert.ok(Math.abs(markedAt(parsed.notes[0], 3, 40)! - 3.4) < 1e-9);
  assert.equal(markedAt(parsed.notes[0], 39.9, 40), 40);
  assert.equal(markedAt(parsed.notes[1], 7, 40), undefined);
});

test("notes from the other side of a comparison are left out and named, not clamped", () => {
  const parsed = parseNotesFile(compareDoc);
  const v3 = { id: "v3", videoPath: "/x/versions/objects/abc.mp4", title: "Tighter" };
  const open = { names: versionNames({ name: "Talk" }, v3), label: "v3", durationSec: 40 };
  const { mine, otherCut, warnings } = splitByCut(parsed, open);
  assert.deepEqual(mine.map((n) => n.id), ["a"]);
  assert.deepEqual(otherCut.map((n) => n.id), ["b"]);
  assert.deepEqual(warnings, ["1 for the other cut (Talk-v2.mp4), left out."]);
});

test("a file made on a different video warns about its name and length before placing", () => {
  const parsed = parseNotesFile({ ...compareDoc, compare: undefined, notes: [{ id: "a", atSec: 5, text: "Fix" }] });
  const { mine, warnings } = splitByCut(parsed, { names: ["Other-v1.mp4"], label: "v1", durationSec: 20 });
  assert.equal(mine.length, 1);
  assert.deepEqual(warnings, ["These notes name Talk-v3.mp4. The open cut is v1.", "The notes cover 40s. This cut lasts 20s."]);
});

test("Even levels is available only for the active version", () => {
  assert.equal(levelsLock("v3", "v3"), undefined);
  assert.equal(levelsLock("v1", "v3"), "Previewing v1. Even levels uses the active version v3. Go back to v3 first.");
});

test("while an older version is previewed, a dropped notes file is refused with one line", () => {
  const p = { activeVersionId: "v3", versions: [{ id: "v1" }, { id: "v3" }] as never };
  assert.deepEqual(dropTarget(p, null), { versionId: "v3" });
  assert.deepEqual(dropTarget(p, "v3"), { versionId: "v3" });
  const blocked = dropTarget(p, "v1");
  assert.ok("reason" in blocked);
  assert.equal(blocked.reason, "Previewing v1. Dropped notes go to the active version v3. Go back to v3 first.");
  assert.ok(!blocked.reason.includes("\n"));
  assert.equal(previewReason("v1", "v3", "Fix words changes"), "Previewing v1. Fix words changes the active version v3. Go back to v3 first.");
  assert.deepEqual(dropTarget({ activeVersionId: "", versions: [] }, null), { reason: "Make the first cut first. Notes attach to a version." });
});
