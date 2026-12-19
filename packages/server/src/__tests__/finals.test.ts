import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, promises as fs, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { JobStatus, QAReport } from "@vibe-edit/shared";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { mixesOf, planDoc } from "../wf-plan.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-finals-"));
// One test below holds a preview in mid-encode while other mixes render: that needs two heavy jobs at once.
process.env.VIBE_EDIT_MAX_HEAVY_JOBS = "2";
const ctx = createContext(resolvePaths({ home, userHome: home }), 4321);
const { store, jobs } = ctx;
const app = createApp(ctx);
const file = path.join(home, "input.mp4");
before(() => {
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=2",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2", "-c:v", "libx264", "-c:a", "aac", file]);
});
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

async function project(locked = true) {
  const { id } = await store.create({ name: "Final", sourceVideoPath: file, config: { targetLufs: -22 } });
  await store.addVersion(id, { filePath: file, stage: "first_cut", title: "Cut",
    cut: { words: [{ word: "Hello.", start: 0.2, end: 1.1 }],
      cutRanges: [{ id: "r", srcStart: 0, srcEnd: 2, recStart: 0, duration: 2, kept: true }] } });
  if (locked) await store.addVersion(id, { filePath: file, stage: "locked_master", title: "Master",
    master: { audioMetrics: { integratedLufs: -21.8, truePeakDbtp: -18, channels: 1, sampleRate: 48000,
      profile: "off", denoiser: "bypass" } } });
  return id;
}

async function post(id: string, route: string, input: unknown, status = 202) {
  const response = await app.request(`/api/projects/${id}/${route}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  const body = await response.json() as { job: JobStatus };
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

async function run(id: string, route: string, input: unknown) {
  return jobs.wait((await post(id, route, input)).job.id);
}

async function finish(id: string, route: string, input: unknown) {
  const done = await run(id, route, input);
  assert.equal(done.status, "succeeded", done.error);
  return done.result as { qa: QAReport; needsFix: string[] | null; outputPath: string; exportPath: string;
    versionId: string | null; channelCount: number; loudness: { targetLufs: number } };
}

test("editing a download leaves the saved version restorable", async () => {
  const id = await project();
  const result = await finish(id, "plan/render", { mode: "final" });
  appendFileSync(result.exportPath, "metadata");
  const restored = await store.restore(id, result.versionId!);
  assert.equal(restored.versions.at(-1)?.sha256, restored.versions.at(-2)?.sha256);
});

test("even levels refuses pending cuts", async () => {
  const id = await project(false);
  const pending = await store.update(id, p => { p.cutsPending = true; p.cutRanges[0].srcEnd = 1; });
  const done = await run(id, "audio/even-levels", {});
  assert.match(done.error ?? "", /render.*pending cut/i);
  assert.deepEqual(await store.get(id), pending);
});

test("resetting pending cuts cannot leave a shorter final on the same version", async () => {
  const id = await project(false);
  const version = (await store.get(id))!.activeVersionId;
  await post(id, "mixes", { name: "Portrait", aspect: "9:16", reframe: "center" }, 201);
  await post(id, "cuts/span", { srcStart: 1.2, srcEnd: 1.6, kept: false, snap: "none" }, 200);
  const mixId = "portrait";
  await finish(id, "plan/render", { mixId, mode: "preview" });
  const blocked = await post(id, "plan/render", { mixId, mode: "final" }, 409);
  assert.match(JSON.stringify(blocked), /vibe_apply_cut_feedback.*vibe_reset_cuts/);
  await post(id, "reset-cuts", {}, 200);
  assert.equal((await store.get(id))!.activeVersionId, version);
  const copy = await run(id, "export", { format: "mp4", mixId });
  assert.match(copy.error ?? "", /vibe_render_plan/);
  await finish(id, "plan/render", { mixId, mode: "final" });
  await finish(id, "export", { format: "mp4", mixId });
});

test("a range saved by an older version never counts as a full final", async () => {
  const id = await project(false);
  const mixId = "main";
  await finish(id, "plan/render", { mixId, mode: "final", range: "0.2-0.8" });
  const { url, path, renderedAt, mode, edits } = (await store.get(id))!.mixes![0].lastRender!;
  const legacy = { url, path, renderedAt, mode, edits };
  await store.update(id, p => { p.mixes![0].lastRender = legacy; });
  const copy = (preset?: string) => run(id, "export", { format: "mp4", mixId, preset });
  const first = await copy();
  await finish(id, "plan/render", { mixId, mode: "preview" });
  assert.equal((await store.get(id))!.mixes![0].lastFinal, undefined);
  const command = `vibe_render_plan { projectId: "${id}", mixId: "main", mode: "final" }`;
  assert.ok(first.error?.includes(command), first.error);
  await finish(id, "plan/render", { mixId, mode: "final" });
  const full = (await store.get(id))!.mixes![0].lastRender!;
  await finish(id, "plan/render", { mixId, mode: "preview" });
  for (const [preset, missing] of [["review", "partial"], ["phone", "revision"], ["phone", "sha256"]]) {
    await store.update(id, p => { p.mixes![0].lastFinal = { ...full, [missing]: undefined }; });
    const result = await copy(preset);
    assert.ok(result.error?.includes(command), result.error);
  }
});

for (const route of ["ops/punch-in", "ops/captions", "audio/even-levels"]) {
  test(`${route} saves final QA on the job and version`, async () => {
    const id = await project();
    const result = await finish(id, route, route === "ops/punch-in" ? { autoFace: false } : {});
    const version = (await store.get(id))!.versions.at(-1)!;
    assert.equal(version.stage, "final");
    assert.ok(result.qa?.audioMetrics?.channels);
    assert.deepEqual(result.qa, version.qa);
    assert.deepEqual(result.needsFix, version.needsFix ?? null);
  });
}

test("a source punch-in leaves the locked cut active", async () => {
  const id = await project();
  const result = await finish(id, "ops/punch-in", { versionId: "source", autoFace: false });
  assert.equal(result.versionId, null);
  assert.ok(existsSync(result.outputPath));
  assert.equal((await store.get(id))!.activeVersionId, "v2");
});

test("channel conversion rejects a changed version", async () => {
  const id = await project();
  appendFileSync((await store.get(id))!.versions.at(-1)!.videoPath, "changed");
  const done = await run(id, "export", { format: "mp4", channels: "mono" });
  assert.match(done.error ?? "", /checksum mismatch/);
  assert.deepEqual(readdirSync(path.join(store.dir(id), "exports")), []);
});

test("a target change invalidates cached QA", async () => {
  const id = await project();
  const first = await finish(id, "export", { format: "mp4" });
  assert.equal(first.qa.passed, true);
  await store.update(id, p => { p.config.targetLufs = -10; });
  const second = await finish(id, "export", { format: "mp4" });
  assert.equal(second.qa.passed, false);
  assert.match(second.needsFix!.join(" "), /-10 LUFS/);
});

test("a changed plan cannot publish a stale final", async () => {
  const id = await project();
  await post(id, "plan/edits", { kind: "speed", srcStart: 0, srcEnd: 2, status: "kept", params: { speed: 0.5 } }, 201);
  const objects = path.join(store.dir(id), "versions", "objects");
  const saved = readdirSync(objects);
  let change;
  const duringRender = (job: JobStatus) => {
    if (job.projectId !== id || !job.stageLabel.startsWith("Rendering")) return;
    jobs.off("job", duringRender);
    change = store.update(id, p => { p.mixes![0].plan.edits[0].params.speed = 1; });
  };
  jobs.on("job", duringRender);
  const done = await run(id, "plan/render", { mode: "final" });
  assert.ok(change);
  await change;
  assert.match(done.error ?? "", /stale|changed/i);
  const current = (await store.get(id))!;
  assert.equal(current.activeVersionId, "v2");
  assert.equal(current.mixes![0].lastRender, undefined);
  assert.deepEqual(readdirSync(objects), saved);
  const downloads = path.join(store.dir(id), "exports");
  assert.deepEqual(existsSync(downloads) ? readdirSync(downloads) : [], []);
});

test("plan MP4 export measures the requested channels and target", async () => {
  const id = await project();
  await post(id, "plan/edits", { kind: "zoom", srcStart: 0, srcEnd: 1, status: "kept", params: { scale: 1.1 } }, 201);
  const result = await finish(id, "export", { format: "mp4", channels: "stereo" });
  const channels = execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels",
    "-of", "csv=p=0", result.outputPath], { encoding: "utf8" });
  assert.equal(Number(channels), 2);
  assert.equal(result.channelCount, 2);
  assert.equal(result.qa.audioMetrics?.channels, 2);
  assert.equal(result.qa.safeZonesChecked, true);
  assert.equal(result.loudness.targetLufs, -22);
  assert.ok(Math.abs(result.qa.audioMetrics!.integratedLufs! + 22) <= 1);
  assert.deepEqual(result.needsFix, result.qa.passed ? null : result.qa.failures);
});

test("skipped kept edits flag both the version and job", async () => {
  const id = await project();
  await post(id, "plan/edits", { kind: "overlay", id: "missing", srcStart: 0, srcEnd: 1, status: "kept",
    params: { path: path.join(home, "missing.png") } }, 201);
  const result = await finish(id, "plan/render", { mode: "final" });
  const version = (await store.get(id))!.versions.at(-1)!;
  assert.equal(result.qa.passed, false);
  assert.match(result.needsFix!.join(" "), /missing/);
  assert.deepEqual(version.needsFix, result.needsFix);
  assert.deepEqual(version.qa, result.qa);
  const exported = await finish(id, "export", { format: "mp4" });
  assert.match(exported.needsFix?.join(" ") ?? "", /missing/);
  assert.equal(exported.qa.safeZonesChecked, true);
});

test("a locked plan carries measured voice and target loudness", async () => {
  const p = (await store.get(await project()))!;
  const { doc } = planDoc(p, mixesOf(p)[0]);
  assert.deepEqual(doc.audio, { voiceLufs: -21.8, targetLufs: -22 });
});

test("a required caption check flags the saved final", async () => {
  const id = await project();
  await store.update(id, p => { p.words[0].word = "two words"; });
  await post(id, "plan/edits", { kind: "captions", srcStart: 0, status: "kept", params: {} }, 201);
  const result = await finish(id, "plan/render", { mode: "final" });
  assert.match(result.needsFix!.join(" "), /transcript.*caption/);
  assert.deepEqual((await store.get(id))!.versions.at(-1)!.needsFix, result.needsFix);
});

test("proposed captions trigger transcript checks only when included in the final", async () => {
  const id = await project(false);
  await store.update(id, p => { p.words[0].word = "two words"; });
  await post(id, "plan/edits", { kind: "captions", srcStart: 0, status: "proposed", params: {} }, 201);
  const without = await finish(id, "plan/render", { mode: "final" });
  assert.doesNotMatch(without.needsFix?.join(" ") ?? "", /transcript/i);
  const final = await finish(id, "plan/render", { mode: "final", includeProposed: true });
  const copy = await finish(id, "export", { format: "mp4", mixId: "main" });
  for (const result of [final, copy]) {
    assert.match(result.needsFix?.join(" ") ?? "", /transcript.*caption/);
    assert.equal(result.qa.passed, false);
  }
});

test("silent and short plan finals return JSON with a measurement reason", async () => {
  for (const sound of [false, true]) {
    const sourceVideoPath = path.join(home, sound ? "short.mp4" : "silent.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=0.2",
      ...(sound ? ["-f", "lavfi", "-i", "sine=d=0.2", "-c:a", "aac"] : []), "-c:v", "libx264", sourceVideoPath]);
    const { id } = await store.create({ name: "Clip", sourceVideoPath });
    const result = await finish(id, "plan/render", { mode: "final" });
    assert.equal(result.qa.audioMetrics!.integratedLufs, null);
    assert.match(result.qa.audioMetrics!.unavailableReason ?? "", sound ? /short/ : /silent/);
  }
});

const videoInfo = (file: string) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0",
  "-show_entries", "stream=width,height,duration", "-of", "json", file], { encoding: "utf8" })).streams[0];

async function overlayProject(large = false) {
  const id = await project();
  const png = path.join(home, `${id}.png`);
  function paint(color: string) {
    // With compression off, changing the bottom stripe only affects the last MiB of the large PNG.
    const source = large ? `color=c=black:s=1280x720,drawbox=y=680:h=40:c=${color}:t=fill` : `color=c=${color}:s=320x180`;
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", source,
      "-frames:v", "1", "-compression_level", "0", png]);
    utimesSync(png, 1700000000, 1700000000);
  }
  paint("red");
  await post(id, "plan/edits", { kind: "overlay", srcStart: 0, srcEnd: 2, status: "kept",
    params: { path: png, mode: "full" } }, 201);
  return { id, png, paint };
}

test("MP4 uses a replaced overlay even when its size and modification time match", async () => {
  const { id, png, paint } = await overlayProject();
  const rgb = (video: string) => execFileSync("ffmpeg", ["-loglevel", "error", "-ss", "0.5", "-i", video,
    "-vf", "scale=1:1:flags=area,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"]);
  const saved = await finish(id, "plan/render", { mode: "final" });
  const before = rgb(saved.exportPath);
  assert.ok(before[0] > 240 && before[2] < 15, before.join(","));
  const original = statSync(png);
  paint("blue");
  assert.equal(statSync(png).size, original.size);
  assert.equal(statSync(png).mtimeMs, original.mtimeMs);
  const after = rgb((await finish(id, "export", { format: "mp4" })).outputPath);
  assert.ok(after[2] > 240 && after[0] < 15, after.join(","));
  await finish(id, "ops/punch-in", { autoFace: false });
  assert.match((await run(id, "export", { format: "mp4" })).error ?? "", /active.*plan/i);
});

test("MP4 picks up a changed middle stripe in a same-size BMP", async () => {
  const id = await project();
  const bmp = path.join(home, `${id}.bmp`);
  function stripe(color: string) {
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i",
      `color=black:s=1920x1080,drawbox=y=480:h=120:c=${color}:t=fill`, "-frames:v", "1", bmp]);
    utimesSync(bmp, 1700000000, 1700000000);
    return readFileSync(bmp);
  }
  const center = (video: string) => execFileSync("ffmpeg", ["-loglevel", "error", "-ss", "0.5", "-i", video,
    "-vf", "crop=4:4,scale=1:1:flags=area,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"]);
  const red = stripe("red");
  await post(id, "plan/edits", { kind: "overlay", srcStart: 0, srcEnd: 2, status: "kept",
    params: { path: bmp, mode: "full" } }, 201);
  const before = center((await finish(id, "plan/render", { mode: "final" })).exportPath);
  assert.ok(before[0] > 240 && before[2] < 15, before.join(","));
  const blue = stripe("blue");
  assert.equal(red.length, 6220854);
  assert.equal(blue.length, red.length);
  assert.ok(blue.subarray(0, 1 << 20).equals(red.subarray(0, 1 << 20)));
  assert.ok(blue.subarray(-(1 << 20)).equals(red.subarray(-(1 << 20))));
  const after = center((await finish(id, "export", { format: "mp4" })).outputPath);
  assert.ok(after[2] > 240 && after[0] < 15, after.join(","));
});

for (const stage of ["Saving version", "Rendering Main (final)", "Staging MP4"]) {
  test(`an overlay replaced during ${stage} stops publication`, async t => {
    const { id, paint } = await overlayProject(stage === "Staging MP4");
    if (stage === "Staging MP4") await finish(id, "plan/render", { mode: "final" });
    const exports = path.join(store.dir(id), "exports");
    const downloads = () => existsSync(exports) ? readdirSync(exports) : [];
    const before = downloads();
    const active = (await store.get(id))!.activeVersionId;
    const replace = (job: JobStatus) => {
      if (job.projectId !== id || job.stageLabel !== stage) return;
      jobs.off("job", replace);
      paint("blue");
    };
    jobs.on("job", replace);
    t.after(() => { jobs.off("job", replace); });
    const result = stage === "Saving version" ? await run(id, "plan/render", { mode: "final" })
      : await run(id, "export", { format: "mp4" });
    assert.match(result.error ?? "", /stale|changed/i);
    assert.equal((await store.get(id))!.activeVersionId, active);
    assert.deepEqual(downloads(), before);
  });
}

test("an unreadable overlay only blocks exports that need it", async t => {
  const { id, png } = await overlayProject();
  const saved = await finish(id, "plan/render", { mode: "final" });
  const active = (await store.get(id))!.versions.at(-1)!.videoPath;
  const open = fs.open;
  const reads: string[] = [];
  let denied = png;
  t.mock.method(fs, "open", async (file: string, flags: string | number, mode?: number) => {
    if (file === active || file === png) reads.push(file);
    if (file === denied) throw Object.assign(new Error("denied"), { code: file === png ? "EACCES" : "EPERM" });
    return open(file, flags, mode);
  });
  const copy = await finish(id, "export", { format: "mp4", source: "active" });
  assert.ok(readFileSync(copy.outputPath).equals(readFileSync(saved.exportPath)));
  await finish(id, "export", { format: "wav_stem" });
  assert.ok(!reads.includes(png));
  reads.length = 0;
  for (const format of ["srt", "vtt"]) {
    const captions = await finish(id, "export", { format });
    assert.match(readFileSync(captions.outputPath, "utf8"), /hello/i);
  }
  assert.deepEqual(reads, []);
  const plan = await run(id, "export", { format: "mp4", source: "plan" });
  assert.ok(plan.error?.includes(png), plan.error);
  assert.match(plan.error ?? "", /permission/i);
  denied = active;
  for (const input of [{ format: "wav_stem" }, { format: "mp4", source: "active" }]) {
    const done = await run(id, "export", input);
    assert.ok(done.error?.includes(active), done.error);
    assert.match(done.error ?? "", /permission/i);
  }
});

test("four other mixes cannot evict a card while a preview is using it", { skip: process.platform === "win32" }, async () => {
  const id = await project();
  await post(id, "plan/edits", { kind: "graphic", srcStart: 0, srcEnd: 1, status: "kept", params: { text: "Hello" } }, 201);
  const gate = path.join(home, "wait-for-card");
  // Hold the encode just before FFmpeg opens the generated card as an input.
  await fs.writeFile(gate, `#!/bin/sh
for arg do
  case "$arg" in
    */card-*.mov) if [ -f "$arg" ]; then
      printf '%s' "$arg" > "$0.tmp" && mv "$0.tmp" "$0.waiting"
      n=0
      while [ ! -f "$0.resume" ] && [ "$n" -lt 600 ]; do sleep 0.05; n=$((n+1)); done
    fi ;;
  esac
done
exec ffmpeg "$@"
`, { mode: 0o755 });
  const previous = process.env.VIBE_FFMPEG;
  process.env.VIBE_FFMPEG = gate;
  const preview = run(id, "plan/render", { mode: "preview" });
  let card: string;
  let owner;
  let done: JobStatus;
  try {
    for (let i = 0; i < 400 && !existsSync(gate + ".waiting"); i++) await delay(25);
    card = readFileSync(gate + ".waiting", "utf8");
    const marker = readdirSync(path.dirname(card)).find(file => file.startsWith("in-use-"));
    if (marker) owner = JSON.parse(readFileSync(path.join(path.dirname(card), marker), "utf8"));
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(path.dirname(card), old, old);
    for (let i = 0; i < 4; i++) {
      const mixId = `other-${i}`;
      const png = path.join(home, `${mixId}.png`);
      execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=320x180", "-frames:v", "1", png]);
      await post(id, "mixes", { name: mixId, aspect: "16:9", copyEdits: false }, 201);
      await post(id, "plan/edits", { mixId, kind: "overlay", srcStart: 0, srcEnd: 1, status: "kept", params: { path: png } }, 201);
      await finish(id, "plan/render", { mixId, mode: "preview" });
    }
  } finally {
    if (previous === undefined) delete process.env.VIBE_FFMPEG;
    else process.env.VIBE_FFMPEG = previous;
    await fs.writeFile(gate + ".resume", "");
    done = await preview;
  }
  assert.equal(done.status, "succeeded", done.error);
  assert.equal(owner?.pid, process.pid);
  assert.ok(owner.startedAt > 0);
  assert.ok(existsSync(card));
  assert.ok(!readdirSync(path.dirname(card)).some(file => file.startsWith("in-use")));
});

test("MP4 defaults to the saved portrait mix until the main mix has kept edits", async () => {
  const id = await project();
  await post(id, "mixes", { name: "Portrait", aspect: "9:16", reframe: "center" }, 201);
  const saved = await finish(id, "plan/render", { mixId: "portrait", mode: "final", saveVersion: true });
  assert.equal((await store.get(id))!.activeVersionId, saved.versionId);
  const exported = await finish(id, "export", { format: "mp4" });
  const { width, height } = videoInfo(exported.outputPath);
  assert.deepEqual([width, height], [180, 320]);
  await post(id, "plan/edits", { kind: "zoom", srcStart: 0, srcEnd: 1, status: "kept", params: { scale: 1.1 } }, 201);
  assert.match((await run(id, "export", { format: "mp4" })).error ?? "", /active.*plan/i);
});

test("MP4 retains effects after the plan and asks when the plan also changes", async () => {
  const id = await project();
  await post(id, "plan/edits", { kind: "speed", srcStart: 0, srcEnd: 2, status: "kept", params: { speed: 0.5 } }, 201);
  await finish(id, "plan/render", { mode: "final" });
  const portrait = await finish(id, "ops/punch-in", { autoFace: false, aspect: "9:16" });
  const exportVideo = async (source?: string) => videoInfo((await finish(id, "export", { format: "mp4", source })).outputPath);
  const info = await exportVideo();
  assert.ok(info.width < info.height, JSON.stringify(info));
  assert.ok(Math.abs(Number(info.duration) - 4) < 0.1);
  await store.restore(id, portrait.versionId!);
  assert.deepEqual(await exportVideo(), info);
  await store.update(id, p => { p.mixes![0].plan.edits[0].params.speed = 1; });
  const conflict = await run(id, "export", { format: "mp4" });
  assert.match(conflict.error ?? "", /active.*plan/i);
  assert.deepEqual(await exportVideo("active"), info);
  const plan = await exportVideo("plan");
  assert.ok(plan.width > plan.height && Math.abs(Number(plan.duration) - 2) < 0.1, JSON.stringify(plan));
});

test("the first kept edit invalidates an MP4 already staging", async () => {
  const id = await project();
  let change;
  const duringCopy = (job: JobStatus) => {
    if (job.projectId !== id || job.stageLabel !== "Staging MP4") return;
    jobs.off("job", duringCopy);
    change = post(id, "plan/edits", { kind: "speed", srcStart: 0, srcEnd: 2, status: "kept", params: { speed: 0.5 } }, 201);
  };
  jobs.on("job", duringCopy);
  const done = await run(id, "export", { format: "mp4" });
  assert.ok(change);
  await change;
  assert.match(done.error ?? "", /stale|changed/i);
  assert.deepEqual(readdirSync(path.join(store.dir(id), "exports")), []);
});

test("only a changed plan renders again when no effect follows it", async () => {
  const id = await project();
  await post(id, "plan/edits", { kind: "speed", srcStart: 0, srcEnd: 2, status: "kept", params: { speed: 0.5 } }, 201);
  await finish(id, "plan/render", { mode: "final" });
  await post(id, "plan/edits", { kind: "zoom", srcStart: 0, srcEnd: 1, status: "proposed", params: { scale: 1.1 } }, 201);
  const unchanged = await run(id, "export", { format: "mp4" });
  assert.equal(unchanged.status, "succeeded", unchanged.error);
  assert.equal(unchanged.stageLabel, "MP4 saved");
  await store.update(id, p => { p.mixes![0].plan.edits[0].status = "rejected"; });
  const fresh = await finish(id, "export", { format: "mp4" });
  assert.ok(Math.abs(Number(videoInfo(fresh.outputPath).duration) - 2) < 0.1);
});
