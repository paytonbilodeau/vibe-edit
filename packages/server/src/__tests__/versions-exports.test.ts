import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { AudioMetrics, MotionBeat } from "@vibe-edit/shared";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { exportNotes, importFeedback } from "../feedback.js";
import { exportDeliverable, graphicFilename, renderMotion } from "../workflows.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-version-test-"));
const paths = resolvePaths({ home: tmp, userHome: path.join(tmp, "home") });
const ctx = createContext(paths);
const app = createApp(ctx);
const { store, jobs } = ctx;
const a = path.join(tmp, "a.mp4");
const b = path.join(tmp, "b.mp4");
const cut = {
  words: [{ word: "Keep", start: 0.1, end: 0.4 }, { word: "Omit", start: 0.7, end: 0.9 }],
  cutRanges: [
    { id: "r1", srcStart: 0, srcEnd: 0.5, duration: 0.5, recStart: 0, kept: true },
    { id: "r2", srcStart: 0.5, srcEnd: 1, duration: 0.5, recStart: 0.5, kept: false },
  ],
};
const beat: MotionBeat = {
  id: "b001", startSec: 0.1, endSec: 0.45, spokenText: "Keep", templateSlug: "test",
  shotType: "full_graphic", props: { text: "Keep" }, status: "planned",
};
const audio: AudioMetrics = {
  profile: "off", denoiser: "bypass", integratedLufs: -16, truePeakDbtp: -2, sampleRate: 48000, channels: 1,
};

before(() => {
  for (const [file, source] of [[a, "testsrc2"], [b, "color=c=black"]]) {
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
      source + (file === a ? "=" : ":") + "s=320x180:r=30:d=1", "-f", "lavfi", "-i",
      "sine=f=440:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
  }
});
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

test("graphic files use a safe label or HTML name followed by the render time", () => {
  assert.match(graphicFilename("cards/Trail map.html", undefined, true), /^graphic-Trail-map-\d{4}-.*Z\.mov$/);
  assert.match(graphicFilename("index.html", "../Badge: 2", false), /^graphic-Badge-2-\d{4}-.*Z\.mp4$/);
});

async function project(filePath = a) {
  const { id } = await store.create({ name: "Example", sourceVideoPath: filePath });
  await store.addVersion(id, { filePath, stage: "first_cut", title: "First cut", cut });
  return id;
}

const deliver = (id: string, format: Parameters<typeof exportDeliverable>[3]) =>
  jobs.wait(jobs.start(id, "export_nle", async (j) => { await exportDeliverable(ctx, id, j, format); }).id);

test("mix exports use the full portrait final even after another preview", async () => {
  const id = await project();
  const post = (route: string, body: object) => app.request(`/api/projects/${id}/${route}`, { method: "POST", body: JSON.stringify(body) });
  const run = async (route: string, body: object) => {
    const res = await post(route, body);
    assert.equal(res.status, 202, await res.clone().text());
    const { job } = await res.json() as { job: { id: string } };
    return jobs.wait(job.id);
  };
  const mixId = "portrait";
  assert.equal((await post("mixes", { name: "Portrait", aspect: "9:16", reframe: "center" })).status, 201);
  assert.equal((await post("export", { format: "srt", mixId })).status, 400);
  assert.equal((await post("export", { format: "mp4", mixId, source: "active" })).status, 400);
  const copy = (preset?: string) => run("export", { format: "mp4", mixId, preset });
  const render = (mode: string, range?: string) => run("plan/render", { mixId, mode, range });
  const missing = async () => {
    const job = await copy();
    assert.equal(job.status, "failed");
    assert.ok(job.error?.includes(`vibe_render_plan { projectId: "${id}", mixId: "portrait", mode: "final" }`), job.error);
  };
  await missing();
  const partial = await render("final", "0-0.3");
  assert.equal(partial.status, "succeeded", partial.error);
  await missing();
  const final = await render("final");
  assert.equal(final.status, "succeeded", final.error);
  const file = (final.result as { path: string }).path;
  const preview = await render("preview");
  assert.equal(preview.status, "succeeded", preview.error);
  for (const preset of [undefined, "review", "phone"]) {
    const job = await copy(preset);
    assert.equal(job.status, "succeeded", job.error);
    const result = job.result as { outputPath: string; mixId: string; qa: unknown };
    assert.equal(result.mixId, mixId);
    assert.ok(result.outputPath.endsWith("-" + path.basename(file)));
    assert.ok(result.qa);
    if (!preset) {
      assert.deepEqual(readFileSync(result.outputPath), readFileSync(file));
      assert.match(job.logs.join("\n"), /Reused QA/);
      assert.deepEqual(result.qa, (final.result as { qa: unknown }).qa);
    }
    const size = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
      "-of", "csv=p=0", result.outputPath], { encoding: "utf8" }).trim().split(",").map(Number);
    assert.ok(size[1] > size[0], size.join("x"));
  }
  await store.update(id, p => { p.mixes!.find(m => m.id === mixId)!.reframe = "fit"; });
  await missing();
  await store.update(id, p => { p.mixes!.find(m => m.id === mixId)!.reframe = "center"; });
  writeFileSync(file, readFileSync(a));
  assert.match((await copy()).error ?? "", /checksum mismatch/i);
  rmSync(file);
  await missing();
});

test("restoring motion from branch A after locking B re-renders A's picture, sound and graphics", async t => {
  const id = await project();
  const master = await store.addVersion(id, {
    filePath: a, stage: "locked_master", title: "A", master: { audioMetrics: audio, colorMetrics: { level: "off", detectedLog: null } },
  });
  assert.equal(master.project.cutLocked, true);
  const motion = await store.addVersion(id, { filePath: a, stage: "motion_draft", title: "A motion", beats: [beat] });
  const recut = await store.addVersion(id, {
    filePath: b, stage: "first_cut", title: "B", cut: { ...cut, words: [], cutRanges: cut.cutRanges.slice(0, 1) },
  });
  assert.deepEqual(recut.project.beats, []);
  assert.equal(recut.project.audioMetrics, undefined);
  assert.equal(recut.project.colorMetrics, undefined);
  const rerender = () => jobs.wait(jobs.start(id, "render_motion", (j) => renderMotion(ctx, id, j, { engine: "canvas" })).id);
  assert.match((await rerender()).error ?? "", /lock the current cut/i);
  const other = await store.addVersion(id, {
    filePath: b, stage: "locked_master", title: "B", master: { colorMetrics: { level: "heavy", detectedLog: null } },
  });
  await store.update(id, (p) => { p.beats = [{ ...beat, spokenText: "Other" }]; });
  const restored = await store.restore(id, motion.version.id);
  assert.equal(restored.versions.at(-1)?.parentId, other.version.id);
  assert.equal(restored.versions.at(-1)?.baseMasterId, master.version.id);
  assert.deepEqual(restored.beats, [beat]);
  assert.deepEqual(restored.cutRanges, cut.cutRanges);
  assert.deepEqual(restored.words, cut.words);
  assert.deepEqual(restored.audioMetrics, audio);
  assert.equal(restored.colorMetrics?.level, "off");
  const work = path.join(store.dir(id), "work");
  const save = store.addVersion.bind(store);
  let checkedScene = false;
  t.mock.method(store, "addVersion", async (...args: Parameters<typeof save>) => {
    // Inspect the render inputs while they still exist, before publication releases the work folder.
    const scene = JSON.parse(readFileSync(path.join(path.dirname(args[1].filePath), "scenes.json"), "utf8"));
    assert.equal(scene.base, master.version.videoPath);
    assert.equal(scene.audio, master.version.videoPath);
    assert.equal(scene.scenes[0].text, "Keep");
    checkedScene = true;
    return save(...args);
  });
  const done = await rerender();
  assert.equal(done.status, "succeeded", done.error);
  assert.ok(checkedScene);
  assert.deepEqual(readdirSync(work), []);
  const draft = (await store.get(id))!;
  assert.equal(draft.beats[0].status, "rendered");
  const preview = draft.beats[0].previewStillUrl!;
  assert.equal((await app.request(preview)).status, 200);
  await store.restore(id, other.version.id);
  const restoredAgain = await store.restore(id, draft.activeVersionId!);
  assert.deepEqual(restoredAgain.beats, draft.beats);
  assert.equal(restoredAgain.versions.at(-1)?.baseMasterId, master.version.id);
});

test("legacy restore reconstructs provenance from its original, never the newer parent or its stale edits", async () => {
  const id = await project();
  const master = await store.addVersion(id, { filePath: a, stage: "locked_master", title: "A" });
  const original = await store.addVersion(id, { filePath: a, stage: "motion_draft", title: "Draft" });
  await store.addVersion(id, { filePath: b, stage: "locked_master", title: "B" });
  const p = structuredClone(await store.restore(id, original.version.id));
  for (const version of p.versions) delete version.baseMasterId;
  await store.writeSide(id, "project.json", p);
  await store.writeSide(id, `versions/${p.activeVersionId}.cuts.json`, cut);
  const reopened = createContext(paths).store;
  assert.equal((await reopened.get(id))?.versions.at(-1)?.baseMasterId, master.version.id);
  await reopened.update(id, (x) => { x.beats = [beat]; x.audioMetrics = audio; });
  const restored = await reopened.restore(id, p.activeVersionId!);
  assert.deepEqual(restored.beats, []);
  assert.equal(restored.audioMetrics, undefined);
  assert.equal(restored.cutLocked, true);
  assert.deepEqual(restored.cutRanges, cut.cutRanges);
  p.versions.at(-1)!.title = "Restore of v999: missing";
  await store.writeSide(id, "project.json", p);
  assert.equal((await createContext(paths).store.get(id))?.cutLocked, false);
});

test("stale render cannot overwrite a newer cut", async () => {
  const id = await project();
  const source = (await store.get(id))!;
  await store.update(id, (p) => { p.cutsPending = true; p.cutRanges[0].kept = false; });
  await assert.rejects(store.addVersion(id, { filePath: a, stage: "locked_master", title: "Late", source }), /edit changed/i);
  assert.equal((await store.get(id))!.activeVersionId, source.activeVersionId);
  assert.equal((await store.get(id))!.cutsPending, true);
  assert.match((await deliver(id, "mp4")).error ?? "", /pending cut/i);
});

test("empty transcripts and transcripts wholly outside kept ranges cannot publish empty caption files", async () => {
  const id = await project();
  for (const words of [[], [cut.words[1]]]) {
    await store.update(id, (p) => { p.words = words; });
    for (const format of ["srt", "vtt"] as const) {
      assert.match((await deliver(id, format)).error ?? "", /no timed words/i);
    }
  }
  assert.match((await deliver(id, "prores_alpha_plates")).error ?? "", /graphic beat/i);
  assert.deepEqual(readdirSync(path.join(store.dir(id), "exports")), []);
  assert.equal(readdirSync(tmp).some((f) => f.startsWith(".export-")), false);
});

test("real caption, NLE, audio and plate exports expose only nonempty deliverables, including on older projects", async () => {
  const id = await project();
  await store.update(id, (p) => { p.beats = [beat]; });
  const root = path.join(store.dir(id), "exports");
  for (const format of ["srt", "vtt", "fcpxml", "otio", "wav_stem", "prores_alpha_plates"] as const) {
    const done = await deliver(id, format);
    assert.equal(done.status, "succeeded", done.error);
  }
  assert.equal(readdirSync(root).length, 6);
  assert.equal(readdirSync(tmp).some((f) => f.startsWith(".export-")), false);
  const url = `/api/projects/${id}/exports`;
  for (const name of ["old-cut.json", "old-scenes.json", "old.srt", "old.vtt", "empty.mp4", ".pending.mov"]) {
    writeFileSync(path.join(root, name), name.endsWith(".json") ? "private" : name.endsWith(".vtt") ? "WEBVTT\n\n" : "");
    assert.equal((await app.request(`${url}/${name}`)).status, 403);
  }
  const { exports } = await (await app.request(url)).json() as { exports: { url: string; format: string }[] };
  assert.deepEqual(exports.map((e) => e.format).sort(), ["fcpxml", "mov", "otio", "srt", "vtt", "wav"]);
  for (const item of exports.filter((e) => ["srt", "vtt"].includes(e.format))) {
    const text = await (await app.request(item.url)).text();
    assert.match(text, /Keep/);
    assert.doesNotMatch(text, /Omit/);
  }
});

test("cancelling after QA leaves no MP4, and an intentional blank opener gets an explicit advisory", async () => {
  const id = await project(b);
  const root = path.join(store.dir(id), "exports");
  await assert.rejects(new Promise<void>((resolve, reject) => {
    jobs.start(id, "export_nle", async (j) => {
      try {
        await exportDeliverable(ctx, id, { ...j, log(line) {
          if (line.startsWith("QA ")) jobs.cancel(j.job.id);
        } }, "mp4");
        resolve();
      } catch (error) { reject(error); }
    });
  }), /abort|cancel/i);
  assert.deepEqual(readdirSync(root), []);
  assert.equal(readdirSync(tmp).some((f) => f.startsWith(".export-")), false);
  const done = await deliver(id, "mp4");
  assert.equal(done.status, "succeeded", done.error);
  assert.match(done.stageLabel, /needs a fix/i);
  assert.match(done.logs.join("\n"), /first frame is blank/);
  assert.match(done.exportWarning ?? "", /^first frame is blank/);
  assert.deepEqual(readFileSync(path.join(root, readdirSync(root)[0])), readFileSync(b));
  // The finished job names the file, so an agent never has to search the exports folder.
  const result = done.result as { outputPath: string; sizeBytes: number; format: string; nextStep: string; needsFix: string[] | null };
  assert.equal(result.outputPath, path.join(root, readdirSync(root)[0]));
  assert.equal(result.format, "mp4");
  assert.ok(result.sizeBytes > 0);
  assert.ok(result.needsFix?.length);
  assert.match(result.nextStep, /Edits/);
});

test("a failed QA process cannot leave an MP4 in the download list", async () => {
  const id = await project();
  const projectState = (await store.get(id))!;
  writeFileSync(projectState.versions[0].videoPath, "damaged test render");
  const done = await deliver(id, "mp4");
  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /qa_checks/);
  assert.deepEqual(readdirSync(path.join(store.dir(id), "exports")), []);
  assert.equal(readdirSync(tmp).some((f) => f.startsWith(".export-")), false);
});

test("re-export checks the staged bytes, keeps warnings and rejects a changed object", async () => {
  const id = await project(b);
  const first = await deliver(id, "mp4");
  assert.equal(first.status, "succeeded");
  const second = await deliver(id, "mp4");
  assert.equal(second.status, "succeeded");
  assert.equal(second.exportWarning, first.exportWarning);
  assert.match(second.exportWarning ?? "", /first frame is blank/);
  assert.match(second.logs.join("\n"), /Reused QA/);
  await store.update(id, p => { p.audioMetrics = audio; });
  const changed = await deliver(id, "mp4");
  assert.equal(changed.status, "succeeded");
  assert.doesNotMatch(changed.logs.join("\n"), /Reused QA/);
  const file = (await store.get(id))!.versions[0].videoPath;
  writeFileSync(file, readFileSync(a));
  const invalid = await deliver(id, "mp4");
  assert.equal(invalid.status, "failed");
  assert.match(invalid.error ?? "", /checksum mismatch/);
  assert.equal(readdirSync(path.join(store.dir(id), "exports")).length, 3);
});

test("a comparison note returns on the exported primary timeline", async () => {
  const id = await project();
  await store.addVersion(id, { filePath: a, stage: "locked_master", title: "Master" });
  const imported = await importFeedback(store, id, {
    format: "vibe-note", version: 1, media: { name: "old.mp4" }, compare: { name: "Master", durationSec: 1 },
    notes: [{ text: "Check this", sourceCut: "Master", atSec: 0.55, markedAtSec: 0.57 }],
  });
  assert.equal(imported.added, 1);
  const doc = await exportNotes(store, imported.project);
  const reimported = await importFeedback(store, id, doc);
  assert.equal(reimported.added, 1);
  assert.equal(reimported.otherCut.length, 0);
  assert.equal(doc.compare, undefined);
  assert.ok(!("sourceCut" in doc.notes[0]));
  assert.equal(reimported.project.notes.at(-1)?.markedAtSec, 0.57);
});

test("legacy notes without media details keep valid times and use quotes past the cut", async () => {
  const id = await project();
  await store.update(id, p => {
    p.words = [{ word: "hello", start: 0.2, end: 0.3 }, { word: "world", start: 0.3, end: 0.4 }];
  });
  const imported = await importFeedback(store, id, {
    schemaVersion: "1.2.0",
    notes: [
      { text: "Stay", timestampSec: 0.55, markedAtSec: 0.57, spokenQuote: "Hello world" },
      { text: "Follow", timestampSec: 4.8, markedAtSec: 4.82, endTimestampSec: 5, spokenQuote: "Hello world" },
      { text: "Clamp", timestampSec: 4.8, spokenQuote: "Different words" },
    ],
  });
  const [stay, follow, clamp] = imported.project.notes;
  assert.deepEqual([stay.timestampSec, stay.markedAtSec, stay.frame], [0.55, 0.57, 17]);
  assert.equal(follow.timestampSec, 0.2);
  assert.ok(Math.abs(follow.markedAtSec! - 0.22) < 1e-9);
  assert.ok(Math.abs(follow.endTimestampSec! - 0.4) < 1e-9);
  assert.equal(clamp.timestampSec, 0.95);
  assert.deepEqual([imported.byQuote, imported.outOfRange], [1, 1]);
});

test("matching media keeps the marked frame and a recut follows the quote", async () => {
  const id = await project();
  await store.addVersion(id, { filePath: a, stage: "locked_master", title: "Master" });
  await store.update(id, p => {
    p.words = [{ word: "hello", start: 0.25, end: 0.4 }, { word: "world", start: 0.4, end: 0.7 }];
  });
  for (const [durationSec, time] of [[1, 0.55], [1.5, 0.55], [1.5, 1.05]]) {
    const result = await importFeedback(store, id, {
      format: "vibe-note", version: 1, media: { name: "Master", durationSec },
      notes: [{ text: "Move this", quote: "hello world", atSec: time, markedAtSec: time + 0.02, endSec: time + 0.15 }],
    });
    const n = result.project.notes.at(-1)!;
    const same = time === 0.55;
    assert.deepEqual([result.byQuote, n.timestampSec, n.frame], same ? [0, 0.55, 17] : [1, 0.25, 8]);
    assert.ok(Math.abs(n.markedAtSec! - (same ? 0.57 : 0.27)) < 1e-9);
    assert.ok(Math.abs(n.endTimestampSec! - (same ? 0.7 : 0.4)) < 1e-9);
  }
});

test("batch export checks each mix final, keeps successes and lists all failures", async () => {
  const id = await project();
  const post = (route: string, body: object) => app.request(`/api/projects/${id}/${route}`, { method: "POST", body: JSON.stringify(body) });
  const run = async (route: string, body: object) => {
    const res = await post(route, body);
    assert.equal(res.status, 202, await res.clone().text());
    return jobs.wait((await res.json() as { job: { id: string } }).job.id);
  };
  const mixIds = ["square", "tall"];
  for (const options of [{ mixId: "tall" }, { source: "plan" }, { format: "srt" }, { mixIds: [] }, { mixIds: ["tall", "tall"] }]) {
    assert.equal((await post("export", { format: "mp4", mixIds, ...options })).status, 400);
  }
  for (const name of mixIds) {
    const res = await post("mixes", { name, aspect: name === "square" ? "1:1" : "9:16", width: 360, reframe: "center" });
    assert.equal(res.status, 201, await res.clone().text());
  }
  const batch = async () => {
    const job = await run("export", { format: "mp4", mixIds });
    const result = job.result as { files: { mixId: string; outputPath: string; qaLine: string }[]; errors: { mixId: string; error: string }[] };
    return { ...result, status: job.status, error: job.error };
  };
  const none = await batch();
  assert.equal(none.status, "failed");
  assert.deepEqual(none.errors.map(e => e.mixId), mixIds);
  assert.match(none.error!, /square.*tall/s);
  const finals = new Map<string, string>();
  for (const mixId of ["tall", "square"]) {
    const job = await run("plan/render", { mode: "final", mixId });
    assert.equal(job.status, "succeeded", job.error);
    finals.set(mixId, (job.result as { path: string }).path);
    const result = await batch();
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual(result.errors.map(e => e.mixId), mixId === "tall" ? ["square"] : []);
    assert.deepEqual(result.files.map(f => f.mixId), mixId === "tall" ? ["tall"] : mixIds);
    for (const file of result.files) {
      assert.match(file.qaLine, /QA (passed|flagged)/);
      assert.deepEqual(readFileSync(file.outputPath), readFileSync(finals.get(file.mixId)!));
    }
  }
});
