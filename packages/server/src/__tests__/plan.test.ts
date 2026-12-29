import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { JobStatus, Mix, PlanEdit, ProjectState } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { resolvePaths, type Paths } from "../paths.js";
import { PARAMS_BY_KIND } from "../schemas-plan.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let clip: string;
let broll: string;
let music: string;
let pid: string;

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, r.stderr?.toString());
}

const send = (method: string, p: string, body?: unknown) =>
  app.request(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

async function call<T>(method: string, p: string, body?: unknown, status = 200): Promise<T> {
  const res = await send(method, p, body);
  const data = (await res.json()) as T & { error?: string };
  assert.equal(res.status, status, `${method} ${p}: ${JSON.stringify(data).slice(0, 400)}`);
  return data;
}

async function finish(job: JobStatus): Promise<JobStatus> {
  const done = await ctx.jobs.wait(job.id, 180_000);
  assert.equal(done.status, "succeeded", `${done.kind}: ${done.error ?? done.logs.slice(-5).join("\n")}`);
  return done;
}

const plan = (mixId = "main") => call<{ mix: Mix; mixes: Array<{ id: string; edits: number }>; history: { undo: number; redo: number }; media: string }>(
  "GET", `/api/projects/${pid}/plan?mixId=${mixId}`);

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-plan-server-test-"));
  paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  ctx = createContext(paths, 0);
  app = createApp(ctx);
  clip = path.join(tmp, "talk.mp4");
  broll = path.join(tmp, "broll.mp4");
  music = path.join(tmp, "bed.wav");
  ffmpeg([
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4",
    "-f", "lavfi", "-i", "aevalsrc='0.22*sin(2*PI*240*t)*(between(t,0.3,1.5)+between(t,2.2,3.4))+0.001*(random(0)-0.5)':s=48000:d=4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip,
  ]);
  ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=160x90:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", broll]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=110:sample_rate=48000:duration=6", "-c:a", "pcm_s16le", music]);
  const created = await call<{ project: ProjectState }>("POST", "/api/projects", { name: "Plan Suite", sourceVideoPath: clip }, 201);
  pid = created.project.id;
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("edit plan routes", () => {
  test("a new project has an empty main mix", async () => {
    const res = await plan();
    assert.equal(res.mix.id, "main");
    assert.equal(res.mix.width, 320);
    assert.equal(res.mix.aspect, "16:9");
    assert.equal(res.mix.plan.edits.length, 0);
    assert.equal(res.media, "source");
    assert.deepEqual(res.history, { undo: 0, redo: 0 });
  });

  test("edits are validated per kind and linked edits review together", async () => {
    const bad = await send("POST", `/api/projects/${pid}/plan/edits`, { kind: "zoom", srcStart: 1, params: { scale: 9 } });
    assert.equal(bad.status, 400);
    const noEnd = await send("POST", `/api/projects/${pid}/plan/edits`, { kind: "speed", srcStart: 1, params: { speed: 2 } });
    assert.equal(noEnd.status, 400);
    assert.match(((await noEnd.json()) as { error: string }).error, /needs srcEnd/);

    const one = await call<{ added: PlanEdit[] }>("POST", `/api/projects/${pid}/plan/edits`,
      { kind: "zoom", srcStart: 0.5, srcEnd: 1.5, params: { scale: 1.3 }, status: "kept", reason: "Hide the jump" }, 201);
    assert.equal(one.added[0].label, "Zoom 1.3x");
    assert.equal(one.added[0].createdBy, "user");

    const pair = await call<{ added: PlanEdit[] }>("POST", `/api/projects/${pid}/plan/edits`, {
      link: true,
      edits: [
        { id: "broll-1", kind: "overlay", srcStart: 2.2, srcEnd: 3.0, params: { path: broll, mode: "pip", position: "corner_tr" }, createdBy: "agent" },
        { id: "push-1", kind: "zoom", srcStart: 2.2, srcEnd: 3.0, params: { from: 1, to: 1.2 }, createdBy: "agent" },
      ],
    }, 201);
    assert.deepEqual(pair.added[0].linkedTo, ["push-1"]);
    assert.equal(pair.added[1].status, "proposed");

    const proposed = await call<{ edits: PlanEdit[] }>("GET", `/api/projects/${pid}/plan/edits?filter=proposed`);
    assert.equal(proposed.edits.length, 2);

    const rejected = await call<{ changed: string[] }>("POST", `/api/projects/${pid}/plan/edits/review`,
      { editIds: ["broll-1"], decision: "reject" });
    assert.deepEqual(rejected.changed.sort(), ["broll-1", "push-1"]);
    await call("POST", `/api/projects/${pid}/plan/edits/review`, { editIds: ["push-1"], decision: "reopen" });
    const kept = await call<{ changed: string[]; edits: PlanEdit[] }>("POST", `/api/projects/${pid}/plan/edits/review`,
      { editIds: ["push-1"], decision: "keep", note: "Looks right" });
    assert.equal(kept.edits.every((e) => e.status === "kept" && e.reviewNote === "Looks right"), true);
    assert.equal(readFileSync(path.join(ctx.store.dir(pid), "review-decisions.md"), "utf8").includes("Plan keep"), true);
  });

  test("freeze, eased speed, split sound and split panels validate their own options", async () => {
    const { freeze, speed, transition, overlay, graphic } = PARAMS_BY_KIND;
    assert.ok(freeze.safeParse({ durationSec: 2, audio: "continue" }).success);
    assert.ok(freeze.safeParse({ durationSec: 0.5, audio: "silence" }).success);
    for (const invalid of [{}, { durationSec: 0 }, { durationSec: 1, audio: "mute" }]) {
      assert.ok(!freeze.safeParse(invalid).success);
    }
    const bad = await send("POST", `/api/projects/${pid}/plan/edits`,
      { kind: "freeze", srcStart: 1, srcEnd: 2, params: { durationSec: 1 } });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /omit srcEnd/);
    assert.ok(speed.safeParse({ speed: 0.5, rampSec: 0.3, audio: "pitch" }).success);
    assert.ok(!speed.safeParse({ speed: 2, rampSec: -1 }).success);
    for (const type of ["j_cut", "l_cut"]) {
      assert.ok(transition.safeParse({ type, offsetSec: 0.5 }).success);
      assert.ok(!transition.safeParse({ type, offsetSec: 0 }).success);
      assert.ok(!transition.safeParse({ type, durationSec: 1 }).success);
    }
    assert.ok(!transition.safeParse({ type: "wipe", offsetSec: 1 }).success);
    for (const mode of ["split_lr", "split_tb"]) {
      assert.ok(overlay.safeParse({ mode, path: broll, fit: "contain" }).success);
      assert.ok(!overlay.safeParse({ mode, path: broll, speakerInset: true }).success);
      assert.ok(!graphic.safeParse({ mode, path: broll }).success);
    }
  });

  test("B-roll can keep the speaker in a corner inset", () => {
    const ok = PARAMS_BY_KIND.overlay.safeParse({ path: "/tmp/b.mp4", mode: "full", speakerInset: { position: "corner_tr", scale: 0.25 } });
    assert.equal(ok.success, true);
    assert.equal(PARAMS_BY_KIND.overlay.safeParse({ path: "/tmp/b.mp4", speakerInset: true }).success, true);
    assert.equal(PARAMS_BY_KIND.overlay.safeParse({ path: "/tmp/b.mp4", speakerInset: { scale: 0.9 } }).success, false);
    assert.equal(PARAMS_BY_KIND.overlay.safeParse({ path: "/tmp/b.mp4", speakerInset: { position: "center" } }).success, false);
  });

  test("music and effects take a level under the voice, as the recipes set it", () => {
    assert.equal(PARAMS_BY_KIND.music.safeParse({ path: "/tmp/m.wav", luUnderVoice: 28, fadeOutSec: 1.5 }).success, true);
    assert.equal(PARAMS_BY_KIND.music.safeParse({ path: "/tmp/m.wav", luUnderVoice: 20, duck: "words", duckDb: -8 }).success, true);
    assert.equal(PARAMS_BY_KIND.sfx.safeParse({ path: "/tmp/s.wav", luUnderVoice: 24 }).success, true);
    assert.equal(PARAMS_BY_KIND.music.safeParse({ path: "/tmp/m.wav", luUnderVoice: 3 }).success, false);
    // Reject conflicting gainDb + luUnderVoice instead of silently ignoring gainDb.
    assert.equal(PARAMS_BY_KIND.music.safeParse({ path: "/tmp/m.wav", luUnderVoice: 24, gainDb: -6 }).success, false);
    assert.equal(PARAMS_BY_KIND.sfx.safeParse({ path: "/tmp/s.wav", luUnderVoice: 20, gainDb: -4 }).success, false);
  });

  test("plan edits can anchor directly on spoken words and refuse removed words", async () => {
    await ctx.store.update(pid, (p) => {
      p.words = [
        { word: "hello", start: 0.2, end: 0.5 },
        { word: "world", start: 0.55, end: 0.9 },
        { word: "mistake", start: 1.2, end: 1.6 },
        { word: "again", start: 2.3, end: 2.7 },
        { word: "world", start: 2.8, end: 3.1 },
      ];
      p.cutRanges = [
        { id: "a", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true },
        { id: "b", srcStart: 1, srcEnd: 2, recStart: 1, duration: 1, kept: false },
        { id: "c", srcStart: 2, srcEnd: 4, recStart: 1, duration: 2, kept: true },
      ];
    });
    const byPhrase = await call<{ added: PlanEdit[] }>("POST", `/api/projects/${pid}/plan/edits`, {
      id: "word-title", kind: "title", atWord: { phrase: "world", occurrence: 2 }, params: { text: "Second world" },
    }, 201);
    assert.equal(byPhrase.added[0].srcStart, 2.8);
    assert.equal(byPhrase.added[0].srcEnd, undefined);

    const bySpan = await call<{ added: PlanEdit[] }>("POST", `/api/projects/${pid}/plan/edits`, {
      id: "word-zoom", kind: "zoom", atWord: { phrase: "hello world", span: true }, params: { scale: 1.15 },
    }, 201);
    assert.equal(bySpan.added[0].srcStart, 0.2);
    assert.equal(bySpan.added[0].srcEnd, 0.9);

    const cutWord = await send("POST", `/api/projects/${pid}/plan/edits`, {
      kind: "title", atWord: { phrase: "mistake" }, params: { text: "Cut away" },
    });
    assert.equal(cutWord.status, 400);
    assert.match(await cutWord.text(), /is cut from the video/);

    const both = await send("POST", `/api/projects/${pid}/plan/edits`, {
      kind: "title", srcStart: 0.2, atWord: { phrase: "hello" }, params: { text: "Conflict" },
    });
    assert.equal(both.status, 400);
    assert.match(await both.text(), /srcStart or atWord/);

    // Leading-silence word before a cut edge clamps into the kept range, and adjacent overlapping words do not break atWord.
    await ctx.store.update(pid, (p) => {
      p.words = [
        { word: "early", start: 1.9, end: 2.35 },
        { word: "overlap", start: 2.3, end: 2.7 },
      ];
    });
    const clamped = await call<{ added: PlanEdit[] }>("POST", `/api/projects/${pid}/plan/edits`, {
      id: "word-clamped", kind: "title", atWord: { phrase: "early" }, params: { text: "Clamped" },
    }, 201);
    assert.equal(clamped.added[0].srcStart, 2);

    await call("POST", `/api/projects/${pid}/plan/edits/review`, { editIds: ["word-title", "word-zoom", "word-clamped"], decision: "reject" });
  });

  test("updates map output time to source time and undo/redo walk the history", async () => {
    // Pretend the cut removed 1.0-2.0: output 1.5 is source 2.5.
    await ctx.store.update(pid, (p) => {
      p.cutRanges = [
        { id: "a", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true },
        { id: "b", srcStart: 1, srcEnd: 2, recStart: 1, duration: 1, kept: false },
        { id: "c", srcStart: 2, srcEnd: 4, recStart: 1, duration: 2, kept: true },
      ];
    });
    const added = await call<{ added: PlanEdit[] }>("POST", `/api/projects/${pid}/plan/edits`,
      { id: "title-1", kind: "title", srcStart: 1.5, timeBase: "output", params: { text: "Hello" }, status: "kept" }, 201);
    assert.equal(added.added[0].srcStart, 2.5);

    const before = (await plan()).history.undo;
    const patched = await call<{ edit: PlanEdit }>("PATCH", `/api/projects/${pid}/plan/edits/title-1`, { params: { subtext: "World" } });
    assert.deepEqual(patched.edit.params, { text: "Hello", subtext: "World" });
    assert.equal((await plan()).history.undo, before + 1);

    await call("POST", `/api/projects/${pid}/plan/undo`);
    let title = (await plan()).mix.plan.edits.find((e) => e.id === "title-1");
    assert.deepEqual(title?.params, { text: "Hello" });
    await call("POST", `/api/projects/${pid}/plan/redo`);
    title = (await plan()).mix.plan.edits.find((e) => e.id === "title-1");
    assert.deepEqual(title?.params, { text: "Hello", subtext: "World" });
    const none = await send("POST", `/api/projects/${pid}/plan/redo`);
    assert.equal(none.status, 400);
    assert.match(((await none.json()) as { error: string }).error, /Nothing to redo/);
  });

  test("validation flags removed anchors, overlaps and missing files", async () => {
    await call("POST", `/api/projects/${pid}/plan/edits`, {
      edits: [
        { id: "gone", kind: "title", srcStart: 1.4, params: { text: "Cut away" } },
        { id: "lost-file", kind: "sfx", srcStart: 0.2, params: { path: path.join(tmp, "missing.wav") } },
        { id: "zoom-2", kind: "zoom", srcStart: 0.8, srcEnd: 1.0, params: { scale: 1.1 } },
      ],
    }, 201);
    const res = await call<{ problems: Array<{ id: string; issues: string[] }>; timeline: { durationSec: number } }>(
      "POST", `/api/projects/${pid}/plan/validate`, {});
    const byId = Object.fromEntries(res.problems.map((p) => [p.id, p.issues.join(" ")]));
    assert.match(byId.gone, /removed by the cut/);
    assert.match(byId["lost-file"], /File not found/);
    assert.match(byId["zoom-2"], /Overlaps/);
    assert.equal(res.timeline.durationSec, 3);
    const flagged = await call<{ edits: PlanEdit[] }>("GET", `/api/projects/${pid}/plan/edits?filter=needs_review`);
    assert.ok(flagged.edits.some((e) => e.id === "gone"));
    await call("POST", `/api/projects/${pid}/plan/edits/review`, { editIds: ["gone", "lost-file", "zoom-2"], decision: "reject" });
  });

  test("a preview render runs as one job and is served", async () => {
    await call("POST", `/api/projects/${pid}/plan/edits`, {
      edits: [
        { id: "bed", kind: "music", srcStart: 0, params: { path: music, gainDb: -18 }, status: "kept" },
        { id: "fade", kind: "transition", srcStart: 1.0, params: { type: "dip_black", durationSec: 0.3 }, status: "kept" },
      ],
    }, 201);
    const { job } = await call<{ job: JobStatus }>("POST", `/api/projects/${pid}/plan/render`, { mode: "preview", previewHeight: 360 }, 202);
    assert.equal(job.kind, "render_plan");
    const done = await finish(job);
    const result = done.result as { url: string; frames: number; rendered: string[]; height: number };
    assert.equal(result.frames, 81); // 3 s of kept material minus a 0.3 s dip
    assert.ok(result.rendered.includes("fade") && result.rendered.includes("title-1"));
    const media = await app.request(result.url);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get("content-type"), "video/mp4");
    const latest = (await plan()).mix.lastRender;
    assert.equal(latest?.url, result.url);
    // Each rendered edit records where it starts in the file, for jump-to in the Studio.
    assert.equal(latest?.editsAt?.bed, 0);
    assert.ok((latest?.editsAt?.fade ?? -1) > 0 && (latest?.editsAt?.fade ?? 9) < 81 / 30);
    assert.equal((await app.request(`/api/projects/${pid}/renders/..%2Fproject.json`)).status, 403);
    assert.equal((await app.request(`/api/projects/${pid}/renders/cache/faces.json`)).status, 403);
  });

  test("before and after clips for one edit", async () => {
    const { job } = await call<{ job: JobStatus }>("POST", `/api/projects/${pid}/plan/edits/title-1/preview`, { padSec: 0.5, previewHeight: 360 }, 202);
    const done = await finish(job);
    const result = done.result as { beforeUrl: string; afterUrl: string };
    assert.equal((await app.request(result.beforeUrl)).status, 200);
    assert.equal((await app.request(result.afterUrl)).status, 200);
    const title = (await plan()).mix.plan.edits.find((e) => e.id === "title-1");
    assert.equal(title?.preview?.afterUrl, result.afterUrl);
  });

  test("a vertical mix copies edits with face reframing and its own safe zone", async () => {
    await ctx.store.update(pid, p => { p.words = [{ word: "hello", start: 0.55, end: 0.8 }]; });
    await call("POST", `/api/projects/${pid}/plan/edits`, { id: "caps", kind: "captions", srcStart: 0, params: { maxChars: 40 }, status: "kept" }, 201);
    const created = await call<{ mix: Mix }>("POST", `/api/projects/${pid}/mixes`, { name: "Short", aspect: "9:16" }, 201);
    assert.equal(created.mix.id, "short");
    assert.deepEqual([created.mix.width, created.mix.height], [180, 320]);
    assert.equal(created.mix.reframe, "face");
    assert.equal(created.mix.platform, "all", "vertical mixes default to the zone that fits every app");
    const caps = created.mix.plan.edits.find((e) => e.id === "caps");
    assert.equal(caps?.params.platform, "all");
    assert.equal(caps?.params.maxChars, undefined);
    assert.ok(!created.mix.plan.edits.some((e) => e.status === "rejected"));

    const { job } = await call<{ job: JobStatus }>("POST", `/api/projects/${pid}/plan/render`,
      { mixId: "short", mode: "preview", range: "0.5-1.5", previewHeight: 360 }, 202);
    const result = (await finish(job)).result as { width: number; height: number; frames: number };
    assert.deepEqual([result.width, result.height, result.frames], [180, 320, 30]);
    const short = await call<{ mix: Mix }>("GET", `/api/projects/${pid}/plan?mixId=short`);
    const timing = short.mix.lastRender?.captionTiming;
    assert.ok(timing && "medianOffsetSec" in timing && "over010Share" in timing);
    assert.deepEqual(timing, (result as { captionTiming?: unknown }).captionTiming);
    const starts = Object.values(short.mix.lastRender?.editsAt ?? {});
    assert.ok(starts.every((t) => t >= 0 && t <= 1), "range render times are relative to the range start");

    const listed = await call<{ mixes: Array<{ id: string }> }>("GET", `/api/projects/${pid}/mixes`);
    assert.deepEqual(listed.mixes.map((m) => m.id), ["main", "short"]);
    const updated = await call<{ mix: { width: number; height: number; aspect: string } }>("PATCH", `/api/projects/${pid}/mixes/short`, { aspect: "1:1" });
    assert.deepEqual([updated.mix.width, updated.mix.height], [180, 180]);
    assert.equal((await send("DELETE", `/api/projects/${pid}/mixes/main`)).status, 400);
    await call("DELETE", `/api/projects/${pid}/mixes/short`);
  });

  test("exports render the plan: MP4, captions and timelines with markers", async () => {
    await ctx.store.update(pid, (p) => {
      p.words = [
        { word: "hello", start: 0.4, end: 0.8 }, { word: "removed", start: 1.2, end: 1.4 },
        { word: "there", start: 2.3, end: 2.7 }, { word: "friend", start: 2.8, end: 3.2 },
      ] as ProjectState["words"];
    });
    const exportJob = async (format: string) => {
      const { job } = await call<{ job: JobStatus }>("POST", `/api/projects/${pid}/export`, { format }, 202);
      const done = await finish(job);
      const out = done.logs.find((l) => l.startsWith("OUTPUT "))?.slice(7) ?? "";
      assert.ok(existsSync(out), `${format} export missing`);
      return { done, out };
    };
    const mp4 = await exportJob("mp4");
    assert.match(mp4.done.stageLabel, /edit plan|QA/);
    const srt = await exportJob("srt");
    const text = readFileSync(srt.out, "utf8");
    assert.doesNotMatch(text, /removed/);
    // "friend" ends at 3.2 s in the source: 1.9 s after the cut and the 0.3 s dip, plus the 0.25 s hold.
    // The cut separates the two cues. The join lands within a few frames of 1 s: the source is one
    // steady tone across the cut, so the quietest point the cut snaps to varies with the FFmpeg build.
    const second = /hello\s+2\s+00:00:(\d\d),(\d{3}) --> [\d:,]+\s+there friend/.exec(text);
    assert.ok(second, `the cut separates "hello" from "there friend":\n${text}`);
    const secondStart = Number(second[1]) + Number(second[2]) / 1000;
    assert.ok(secondStart >= 0.9 && secondStart <= 1.05, `second cue starts at the join near 1 s, got ${secondStart}`);
    assert.match(text, /--> 00:00:02,1\d\d/);
    const otio = await exportJob("otio");
    assert.match(readFileSync(otio.out, "utf8"), /Marker\.2/);
    const fcpxml = await exportJob("fcpxml");
    assert.match(readFileSync(fcpxml.out, "utf8"), /<marker /);
  });
});

describe("edit plan over a locked cut", () => {
  test("renders from the locked master and saves the final render as a version", async () => {
    const created = await call<{ project: ProjectState }>("POST", "/api/projects", { name: "Plan Locked", sourceVideoPath: clip }, 201);
    const id = created.project.id;
    await finish((await call<{ job: JobStatus }>("POST", `/api/projects/${id}/first-cut`, {}, 202)).job);
    await finish((await call<{ job: JobStatus }>("POST", `/api/projects/${id}/lock-cut`, {}, 202)).job);
    const locked = await call<{ project: ProjectState }>("GET", `/api/projects/${id}`);
    assert.equal(locked.project.cutLocked, true);
    const root = ctx.store.dir(id);
    assert.deepEqual(readdirSync(path.join(root, "work")).filter(name => /^(first-cut|lock)-/.test(name)), []);
    const stems = await ctx.store.readSide<Record<string, string>>(id, "stems.json", {});
    assert.equal(path.dirname(stems.v1), path.join(root, "versions", "objects"));
    assert.ok(existsSync(stems.v1));
    const keptSec = locked.project.cutRanges.filter((r) => r.kept).reduce((s, r) => s + r.srcEnd - r.srcStart, 0);
    const first = locked.project.cutRanges.find((r) => r.kept)!;
    await call("POST", `/api/projects/${id}/plan/edits`,
      { kind: "zoom", srcStart: first.srcStart, srcEnd: first.srcEnd, params: { scale: 1.2 }, status: "kept" }, 201);
    const state = await call<{ media: string }>("GET", `/api/projects/${id}/plan`);
    assert.equal(state.media, "master");
    const { job } = await call<{ job: JobStatus }>("POST", `/api/projects/${id}/plan/render`, { mode: "final" }, 202);
    const result = (await finish(job)).result as { versionId?: string; durationSec: number; wavUrl: string | null; media: string };
    assert.equal(result.media, "master");
    assert.ok(result.versionId, "final render should be saved as a version");
    assert.ok(Math.abs(result.durationSec - keptSec) <= 1 / 30 + 1e-6, `${result.durationSec} vs ${keptSec}`);
    assert.ok(result.wavUrl);
    const after = await call<{ project: ProjectState }>("GET", `/api/projects/${id}`);
    const version = after.project.versions.find((v) => v.id === result.versionId);
    assert.equal(version?.stage, "final");
    assert.equal(after.project.activeVersionId, result.versionId);
  });
});
