import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { CutRange, QAReport } from "@vibe-edit/shared";
import { createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { exportDeliverable, foldJoinContacts, joinContacts } from "../workflows.js";

// Tone 0-1 s, digital silence 1-2 s, tone 2-3 s.
const home = mkdtempSync(path.join(os.tmpdir(), "vibe-edge-contact-"));
const ctx = createContext(resolvePaths({ home, userHome: home }), 4322);
const { store, jobs } = ctx;
const file = path.join(home, "talk.mp4");
before(() => {
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=3",
    "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*220*t)*(lt(t,1)+gte(t,2))':s=48000:d=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
});
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

const r = (id: string, s: number, e: number, kept: boolean, recStart = 0): CutRange =>
  ({ id, srcStart: s, srcEnd: e, recStart, duration: e - s, kept, reason: kept ? "speech" : "silence" });
const report = (): QAReport => ({ passed: true, checkedAt: "", flashFrames: [], lipSyncMaxDriftFrames: 0,
  safeZoneViolations: [], blankFirstFrames: [], failures: [], notes: [] });

async function project(cutRanges: CutRange[], cutLevel: "balanced" | "conservative" | "tight" = "balanced") {
  const { id } = await store.create({ name: "Edges", sourceVideoPath: file, config: { cutLevel } });
  await store.addVersion(id, { filePath: file, stage: "first_cut", title: "Cut", cut: {
    words: [], cutRanges,
    joinMetrics: { joins: 1, medianSec: 0.6, p90Sec: 0.6, maxSec: 0.6, over010Count: 1, roomToneMedianDbfs: -90,
      roomToneP99Dbfs: -90, soundLineDbfs: -74, tailContactsToFix: 0, breathsFlagged: 0 },
  } });
  return (await store.get(id))!;
}

test("air left at a join is not a contact, whatever the pacing level", async () => {
  // Each side keeps 0.3 s of quiet: a pause over 0.10 s at the join, on purpose.
  for (const level of ["balanced", "conservative"] as const) {
    const p = await project([r("a", 0, 1.3, true), r("b", 1.3, 1.7, false, 1.3), r("c", 1.7, 3, true, 1.3)], level);
    const contacts = await joinContacts(ctx, p);
    assert.deepEqual(contacts, []);
    const qa = foldJoinContacts(report(), contacts);
    assert.equal(qa.passed, true);
    assert.deepEqual(qa.failures, []);
  }
});

test("a cut inside sound fails the final check with the join time", async () => {
  const p = await project([r("a", 0, 0.5, true), r("b", 0.5, 2.5, false, 0.5), r("c", 2.5, 3, true, 0.5)]);
  const contacts = await joinContacts(ctx, p);
  assert.ok(Array.isArray(contacts) && contacts.length === 1, JSON.stringify(contacts));
  const qa = foldJoinContacts(report(), contacts);
  assert.equal(qa.passed, false);
  assert.match(qa.failures![0], /^1 join start or end inside sound \(at 0\.50 s\)/);
  assert.match(qa.notes.join("\n"), /edge (ends|starts) in sound/);
});

test("a join checked by ear and dismissed passes QA until a new cut lands there", async () => {
  const ranges = [r("a", 0, 0.5, true), r("b", 0.5, 2.5, false, 0.5), r("c", 2.5, 3, true, 0.5)];
  const p = await project(ranges);
  p.reviewDismissals = [{ kind: "join", srcOutSec: 0.5, srcInSec: 2.5, reason: "The tone runs on; it sounds right.", at: "" }];
  const contacts = await joinContacts(ctx, p);
  assert.ok(Array.isArray(contacts) && contacts.length === 1 && contacts[0].dismissed, JSON.stringify(contacts));
  const qa = foldJoinContacts(report(), contacts);
  assert.equal(qa.passed, true);
  assert.deepEqual(qa.failures, []);
  assert.match(qa.notes.join("\n"), /checked by ear and dismissed: The tone runs on/);
  // Moving the edge makes a new join, so the old dismissal no longer applies.
  p.cutRanges = [r("a", 0, 0.6, true), r("b", 0.6, 2.5, false, 0.6), r("c", 2.5, 3, true, 0.6)];
  const moved = foldJoinContacts(report(), await joinContacts(ctx, p));
  assert.equal(moved.passed, false);
});

test("a join check that cannot run is a note, not a pass or a block", () => {
  const qa = foldJoinContacts(report(), "the source file is missing");
  assert.equal(qa.passed, true);
  assert.match(qa.notes[0], /join edge check could not run: the source file is missing/);
});

test("an MP4 export of a cut that ends inside sound is saved but flagged", async () => {
  const p = await project([r("a", 0, 0.5, true), r("b", 0.5, 2.5, false, 0.5), r("c", 2.5, 3, true, 0.5)]);
  const done = await jobs.wait(jobs.start(p.id, "export_nle", async (j) => { await exportDeliverable(ctx, p.id, j, "mp4"); }).id);
  assert.equal(done.status, "succeeded", done.error);
  assert.match(done.stageLabel, /needs a fix/i);
  assert.match(done.exportWarning ?? "", /inside sound/);
});

test("re-export checks joins after transcript and range changes", async () => {
  const { id } = await project([r("a", 0, 1.3, true), r("b", 1.3, 1.7, false, 1.3), r("c", 1.7, 3, true, 1.3)]);
  const check = async () => {
    const done = await jobs.wait(jobs.start(id, "export_nle", async j => { await exportDeliverable(ctx, id, j, "mp4"); }).id);
    assert.equal(done.status, "succeeded", done.error);
    return { qa: (done.result as { qa: QAReport }).qa, reused: done.logs.some(l => /Reused QA/.test(l)) };
  };
  const exported = await check();
  assert.equal(exported.qa.passed, true);
  assert.match(exported.qa.skipped?.join(" ") ?? "", /loudness.*safe zones/);
  assert.ok(exported.qa.checked?.includes("join edges in sound"));
  const cached = await check();
  assert.equal(cached.reused, true);
  assert.deepEqual(cached.qa.notes, exported.qa.notes);
  // A word label that runs past a cut in silence is checked again, and passes: the edge is measured, not the label.
  await store.update(id, p => { p.words = [{ word: "hold", start: 1.18, end: 1.41 }]; });
  const words = await check();
  assert.equal(words.reused, false);
  assert.equal(words.qa.passed, true, words.qa.notes.join(" "));
  // A cut moved into the tone is in sound.
  await store.update(id, p => {
    p.cutRanges = [r("a", 0, 0.5, true), r("b", 0.5, 2.5, false, 0.5), r("c", 2.5, 3, true, 0.5)];
  });
  const ranges = await check();
  assert.equal(ranges.reused, false);
  assert.match(ranges.qa.notes.join(" "), /inside sound/);
});

test("an identical MP4 export checks again after a join is dismissed, given a new reason or undone", async () => {
  const { id } = await project([r("a", 0, 0.5, true), r("b", 0.5, 2.5, false, 0.5), r("c", 2.5, 3, true, 0.5)]);
  const exportQa = async () => {
    const done = await jobs.wait(jobs.start(id, "export_nle", async j => { await exportDeliverable(ctx, id, j, "mp4"); }).id);
    assert.equal(done.status, "succeeded", done.error);
    return { qa: (done.result as { qa: QAReport }).qa, reused: done.logs.some(l => /Reused QA/.test(l)) };
  };
  const mark = (reason?: string) => store.update(id, p => {
    p.reviewDismissals = reason ? [{ kind: "join", srcOutSec: 0.5, srcInSec: 2.5, reason, at: "" }] : [];
  });
  assert.equal((await exportQa()).qa.passed, false);
  await mark("The tone runs on; it sounds right.");
  const dismissed = await exportQa();
  assert.equal(dismissed.reused, false);
  assert.equal(dismissed.qa.passed, true, dismissed.qa.notes.join(" "));
  assert.match(dismissed.qa.notes.join(" "), /dismissed: The tone runs on/);
  await mark("Played it twice; clean.");
  const reason = await exportQa();
  assert.match(reason.qa.notes.join(" "), /dismissed: Played it twice/);
  assert.doesNotMatch(reason.qa.notes.join(" "), /The tone runs on/);
  await mark();
  const undone = await exportQa();
  assert.equal(undone.reused, false);
  assert.equal(undone.qa.passed, false);
  assert.match(undone.qa.failures?.join(" ") ?? "", /inside sound/);
});

test("a dismissed join that a recut removes is checked again when a later cut makes it again", async () => {
  const ranges = [r("a", 0, 0.5, true), r("b", 0.5, 2.5, false, 0.5), r("c", 2.5, 3, true, 0.5)];
  const { id } = await project(ranges);
  const mark = { kind: "join" as const, srcOutSec: 0.5, srcInSec: 2.5, reason: "Clean.", at: "" };
  await store.update(id, p => { p.reviewDismissals = [mark]; });
  // A pending edit that removes the join keeps the mark while the rendered cut still has the join.
  await store.writeSide(id, "pending-base.json", { version: "v1", ranges, locked: false });
  await store.update(id, p => { p.cutRanges = [r("a", 0, 3, true)]; p.cutsPending = true; });
  assert.equal((await store.get(id))!.reviewDismissals?.length, 1);
  // Rendered without the join: the mark goes.
  await store.update(id, p => { p.cutRanges = [r("a", 0, 3, true)]; p.cutsPending = false; });
  assert.deepEqual((await store.get(id))!.reviewDismissals, []);
  await store.update(id, p => { p.cutRanges = ranges; });
  const contacts = await joinContacts(ctx, (await store.get(id))!);
  assert.ok(Array.isArray(contacts) && contacts.length === 1 && !contacts[0].dismissed, JSON.stringify(contacts));
});

test("an MP4 export stops before saving if a join dismissal changes while it runs", async () => {
  const { id } = await project([r("a", 0, 0.5, true), r("b", 0.5, 2.5, false, 0.5), r("c", 2.5, 3, true, 0.5)]);
  let mutated: Promise<unknown> | undefined;
  const done = await jobs.wait(jobs.start(id, "export_nle", async j => {
    const origProgress = j.progress;
    j.progress = (pct, label) => {
      origProgress(pct, label);
      if (pct >= 10 && !mutated) {
        mutated = store.update(id, p => {
          p.reviewDismissals = [{ kind: "join", srcOutSec: 0.5, srcInSec: 2.5, reason: "Changed mid-export.", at: "" }];
        });
      }
    };
    await exportDeliverable(ctx, id, j, "mp4");
    await mutated;
  }).id);
  await mutated;
  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /Review dismissals changed/);
});
