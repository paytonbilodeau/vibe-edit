import test from "node:test";
import assert from "node:assert/strict";
import { exportCopiesActive, exportRemaining, trackProgress, type ProgressSample } from "../src/finish.ts";

/** Feed progress readings as [seconds, percent] pairs and return what is kept. */
function readings(...points: [number, number][]): ProgressSample[] {
  return points.reduce<ProgressSample[]>((kept, [at, percent]) => trackProgress(kept, at, percent), []);
}

test("no time left is shown while a copy sits on one stage", () => {
  // A large file: 10% while it copies for 30 s, then 60% while it is checked.
  let kept = readings([0, 0], [1, 10]);
  for (const now of [2, 10, 31]) assert.equal(exportRemaining(kept, now), "");
  kept = trackProgress(kept, 31, 60);
  for (const now of [32, 50]) assert.equal(exportRemaining(kept, now), "");
});

test("time left comes from progress that moves with the work", () => {
  // Two points every three seconds: 80 points to go from 20% takes about two minutes.
  const kept = readings([0, 0], [3, 2], [6, 4], [9, 6], [12, 8], [15, 10], [18, 12], [21, 14], [24, 16], [27, 18], [30, 20]);
  assert.equal(exportRemaining(kept, 30), "About 2 min left");
  const late = readings([0, 90], [2, 93], [4, 96], [6, 98]);
  assert.equal(exportRemaining(late, 6), "Less than a minute left");
});

test("time left needs a few readings and goes away when progress stops", () => {
  assert.equal(exportRemaining([], 5), "");
  assert.equal(exportRemaining(readings([0, 0], [3, 2]), 4), "");
  const kept = readings([0, 0], [3, 2], [6, 4], [9, 6]);
  assert.notEqual(exportRemaining(kept, 10), "");
  assert.equal(exportRemaining(kept, 40), "");
  assert.equal(exportRemaining(readings([0, 96], [1, 98], [2, 100]), 2), "");
});

test("a jump to a new stage starts the readings again", () => {
  const kept = readings([0, 0], [3, 2], [6, 4], [9, 6], [10, 60]);
  assert.deepEqual(kept, [{ at: 10, percent: 60 }]);
  assert.equal(exportRemaining(kept, 11), "");
  // A reading that repeats the last one adds nothing.
  assert.equal(trackProgress(kept, 12, 60), kept);
});

test("the file size is shown only when Export MP4 copies the active version", () => {
  const edit = (status: string) => ({ status });
  const mix = (id: string, ...statuses: string[]) => ({ id, plan: { edits: statuses.map(edit) } });
  // No edit plan yet, or nothing kept in it: the export is a copy of the active file.
  assert.equal(exportCopiesActive({}, {}), true);
  assert.equal(exportCopiesActive({ mixes: [mix("main", "proposed", "rejected")] }, {}), true);
  // A kept edit on the main mix may be rendered again, so the size is not known.
  assert.equal(exportCopiesActive({ mixes: [mix("main", "kept")] }, {}), false);
  // Kept edits on another mix do not change the main export.
  assert.equal(exportCopiesActive({ mixes: [mix("main"), mix("short", "kept")] }, {}), true);
  // The active version came from the main plan and its last kept edit was removed: it renders again.
  assert.equal(exportCopiesActive({ mixes: [mix("main")] }, { renderedPlan: { mixId: "main" } }), false);
  assert.equal(exportCopiesActive({ mixes: [mix("main")] }, { renderedPlan: { mixId: "short" } }), true);
});
