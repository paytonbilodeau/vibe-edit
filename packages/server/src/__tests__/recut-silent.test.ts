import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { applyCutFeedback } from "../workflows.js";

test("a recut of a source with no sound saves without a stem", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-recut-silent-"));
  try {
    const file = path.join(home, "picture.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
    const ctx = createContext(resolvePaths({ home, userHome: home }), 4323);
    const { id } = await ctx.store.create({ name: "Picture only", sourceVideoPath: file });
    await ctx.store.update(id, (p) => {
      p.cutRanges = [
        { id: "r1", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true },
        { id: "r2", srcStart: 1, srcEnd: 2, recStart: 1, duration: 1, kept: false },
      ];
    });
    const job = ctx.jobs.start(id, "apply_cut_feedback", j => applyCutFeedback(ctx, id, j, {}));
    const done = await ctx.jobs.wait(job.id, 120_000);
    assert.equal(done.status, "succeeded", done.error);
    const project = (await ctx.store.get(id))!;
    assert.equal(project.versions.length, 1);
    assert.ok(existsSync(project.versions[0].videoPath));
    const stems = await ctx.store.readSide<Record<string, string>>(id, "stems.json", {});
    assert.deepEqual(stems, {});
    const first = project.versions[0];
    assert.equal((done.result as { versionId: string }).versionId, first.id);
    const note = await ctx.store.addNote(id, {
      versionId: first.id, tab: "review", timestampSec: 0.4, category: "cut", text: "Hold longer.", marks: [],
    });
    await ctx.store.update(id, p => {
      p.cutRanges.forEach(r => { r.kept = true; });
      p.cutsPending = true;
    });
    const recut = ctx.jobs.start(id, "apply_cut_feedback", j => applyCutFeedback(ctx, id, j, {}));
    const saved = await ctx.jobs.wait(recut.id, 120_000);
    assert.equal(saved.status, "succeeded", saved.error);
    const after = (await ctx.store.get(id))!;
    assert.notEqual(after.activeVersionId, first.id);
    const result = saved.result as { versionId: string; outputPath: string; openNoteIds: string[]; reviewedVersionId: string };
    assert.equal(result.versionId, after.activeVersionId);
    assert.equal(result.outputPath, after.versions.find(v => v.id === result.versionId)?.videoPath);
    assert.equal(result.reviewedVersionId, first.id);
    assert.deepEqual(result.openNoteIds, [note.id]);
    assert.equal(after.notes.find(n => n.id === note.id)?.resolvedInVersion, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
