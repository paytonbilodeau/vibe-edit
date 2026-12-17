import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { CutRange, ProjectState, WordTiming } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { resolvePaths } from "../paths.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

let tmp: string;
let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let clip: string;
let projectId: string;

const send = (method: string, p: string, body?: unknown) =>
  app.request(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async <T>(r: Response): Promise<T> => {
  assert.ok(r.ok, `${r.status} ${await r.clone().text()}`);
  return (await r.json()) as T;
};

// Three spoken lines with long pauses: 0.5-2.5, 3.6-5.6 (pause 1.1 s inside 4.4-4.9), 6.8-8.8
const LINES = [
  { t: 0.5, text: "Most editors lose 10 hours a week to this mistake." },
  { t: 3.6, text: "Basically I think it kind of works, you know, whatever." },
  { t: 6.8, text: "Try it on your next video today." },
];

function words(): WordTiming[] {
  const out: WordTiming[] = [];
  for (const line of LINES) {
    const toks = line.text.split(" ");
    const step = 2.0 / toks.length;
    toks.forEach((w, i) => out.push({ word: w, start: +(line.t + i * step).toFixed(3), end: +(line.t + (i + 0.8) * step).toFixed(3) }));
  }
  return out;
}

function range(id: string, s: number, e: number, kept: boolean): CutRange {
  return { id, srcStart: s, srcEnd: e, recStart: 0, duration: e - s, kept, reason: kept ? "speech" : "silence" };
}

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-dialogue-test-"));
  const paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  ctx = createContext(paths, 0);
  app = createApp(ctx);
  clip = path.join(tmp, "talk.mp4");
  const speech = "0.25*sin(2*PI*220*t)*(between(t,0.5,2.5)+between(t,3.6,4.4)+between(t,4.9,5.6)+between(t,6.8,8.8))+0.0005*(random(0)-0.5)";
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=9.5",
    "-f", "lavfi", "-i", `aevalsrc='${speech}':s=48000:d=9.5`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
  assert.equal(r.status, 0, r.stderr?.toString());
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("dialogue and story routes", () => {
  test("review, tighten, fit, hooks and sponsor on a seeded cut", async () => {
    const created = await json<{ project: ProjectState }>(await send("POST", "/api/projects", { name: "Dialogue", sourceVideoPath: clip }));
    projectId = created.project.id;
    await ctx.store.update(projectId, (p) => {
      p.words = words();
      p.cutRanges = [range("r0000", 0, 0.45, false), range("r0001", 0.45, 8.9, true), range("r0002", 8.9, 9.5, false)];
    });

    const review = await json<{ items: Array<{ kind: string }>; counts: Record<string, number> }>(
      await send("POST", `/api/projects/${projectId}/cuts/review`, {}));
    assert.ok(review.items.some((i) => i.kind === "long_pause_kept"), JSON.stringify(review));

    const full = await json<{ window: { endSec: number } }>(
      await send("POST", `/api/projects/${projectId}/cuts/tighten`, { apply: false }));
    assert.equal(full.window.endSec, created.project.sourceDurationSec);

    const preview = await json<{ pausesShortened: number; applied: boolean; cutRanges: CutRange[]; changed: Array<{ now: string }> }>(
      await send("POST", `/api/projects/${projectId}/cuts/tighten`, { startSec: 3, endSec: 6, apply: false }));
    assert.equal(preview.applied, false);
    assert.ok(preview.pausesShortened >= 1);
    assert.ok(preview.changed.length >= 1 && preview.changed.every((x) => x.now === "cut"), "the preview lists what would change");
    const untouched = preview.cutRanges.filter((r) => r.kept && r.srcStart < 2.6);
    assert.equal(untouched[0].srcStart, 0.45, "ranges outside the window stay put");

    const fit = await json<{ drops: Array<{ text: string }>; applied: boolean; project: ProjectState; predictedSec: number; review: unknown[]; nextStep: string }>(
      await send("POST", `/api/projects/${projectId}/story/fit`, { targetSec: 6.5, keepFirst: 1, keepLast: 1, apply: true }));
    assert.equal(fit.applied, true);
    assert.ok(Array.isArray(fit.review));
    assert.match(fit.nextStep, /vibe_apply_cut_feedback/);
    assert.match(fit.drops[0].text, /Basically/);
    assert.equal(fit.project.cutsPending, true);
    assert.ok(fit.project.cutRanges.some((r) => r.reason === "trim"));

    const reset = await send("POST", `/api/projects/${projectId}/reset-cuts`, {});
    assert.equal(reset.status, 200);

    const hooks = await json<{ hooks: Array<{ text: string }> }>(await send("POST", `/api/projects/${projectId}/story/hooks`, { count: 3 }));
    assert.ok(Array.isArray(hooks.hooks));

    const sponsor = await json<{ count: number }>(await send("POST", `/api/projects/${projectId}/story/sponsor`, {}));
    assert.equal(sponsor.count, 0);
  });
});

describe("even levels", () => {
  test("measures the spread and rides phrases closer together in a background job", async () => {
    const uneven = path.join(tmp, "uneven.mp4");
    const amp = "(0.25*between(t,0.5,1.7)+0.04*between(t,2.2,3.4)+0.25*between(t,3.9,5.1)+0.7*between(t,5.6,6.8)+0.25*between(t,7.3,8.5))";
    const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=9",
      "-f", "lavfi", "-i", `aevalsrc='${amp}*sin(2*PI*220*t)+0.0005*(random(0)-0.5)':s=48000:d=9`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", uneven]);
    assert.equal(r.status, 0, r.stderr?.toString());
    const { project } = await json<{ project: ProjectState }>(await send("POST", "/api/projects", { name: "Levels", sourceVideoPath: uneven }));
    const before = await json<{ phrases: number; rangeP10P90Db: number }>(await send("POST", `/api/projects/${project.id}/audio/levels`, {}));
    assert.equal(before.phrases, 5);
    assert.ok(before.rangeP10P90Db > 10, `spread ${before.rangeP10P90Db}`);
    const started = await send("POST", `/api/projects/${project.id}/audio/even-levels`, { strength: 1 });
    assert.equal(started.status, 202);
    const { job } = (await started.json()) as { job: { id: string } };
    const done = await ctx.jobs.wait(job.id, 120_000);
    assert.equal(done.status, "succeeded", done.error ?? done.logs.slice(-3).join(" | "));
    const res = done.result as { outputPath: string; before: { rangeP10P90Db: number }; after: { rangeP10P90Db: number } };
    assert.ok(res.outputPath.includes(path.join(project.id, "exports")) || res.outputPath.includes("exports"), res.outputPath);
    assert.ok(res.after.rangeP10P90Db < res.before.rangeP10P90Db - 6, `${res.before.rangeP10P90Db} -> ${res.after.rangeP10P90Db}`);
    assert.match((done.result as { message: string }).message, /Levels evened/);

    // On a cut, the evened file becomes the next version and keeps the cut, so the master uses it.
    const words = [{ word: "One", start: 0.5, end: 1.7 }];
    const cutRanges = [{ id: "r1", srcStart: 0, srcEnd: 9, recStart: 0, duration: 9, kept: true }];
    await ctx.store.addVersion(project.id, { filePath: uneven, stage: "first_cut", title: "Cut", cut: { words, cutRanges } });
    const again = await send("POST", `/api/projects/${project.id}/audio/even-levels`, { strength: 1 });
    const second = await ctx.jobs.wait(((await again.json()) as { job: { id: string } }).job.id, 120_000);
    assert.equal(second.status, "succeeded", second.error ?? "");
    const out = second.result as { versionId: string; message: string };
    assert.ok(out.versionId, "saved as a version");
    assert.match(out.message, new RegExp(`saved as ${out.versionId}`));
    const after = (await ctx.store.get(project.id))!;
    assert.equal(after.activeVersionId, out.versionId);
    assert.equal(after.versions.at(-1)?.stage, "first_cut");
    assert.deepEqual(after.words.map((w) => w.word), ["One"]);
    assert.equal(after.cutRanges.length, 1);
  });
});

test("two sentence trims can each be restored by range id", async () => {
  const { project: { id } } = await json<{ project: ProjectState }>(await send("POST", "/api/projects", { name: "Story", sourceVideoPath: clip }));
  await ctx.store.update(id, p => {
    p.words = "Great. Keep. Amazing. Another. Basically. End.".split(" ").map((word, i) => ({ word, start: i + 0.05, end: i + 0.85 }));
    p.cutRanges = [range("r", 0, 6, true)];
  });
  for (const targetSec of [5.1, 4.1]) {
    await json(await send("POST", `/api/projects/${id}/story/fit`, { targetSec, apply: true }));
  }
  const ranges = (await ctx.store.get(id))!.cutRanges;
  assert.equal(new Set(ranges.map(r => r.id)).size, ranges.length);
  const cuts = ranges.filter(r => !r.kept);
  assert.deepEqual(cuts.map(r => r.text), ["Amazing.", "Basically."]);
  for (const cut of cuts) {
    assert.equal(cut.decisionId, "d-" + cut.id);
    const route = `/api/projects/${id}/cuts/${cut.id}`;
    const { project } = await json<{ project: ProjectState }>(await send("PATCH", route, { kept: true }));
    assert.deepEqual(project.cutRanges.filter(r => !r.kept).map(r => r.text), cuts.filter(r => r !== cut).map(r => r.text));
    await json(await send("PATCH", route, { kept: false }));
  }
});

test("a join and a repeat checked by ear can be dismissed with a reason", async () => {
  const { project: { id } } = await json<{ project: ProjectState }>(await send("POST", "/api/projects", { name: "Dismiss", sourceVideoPath: clip }));
  const said = (text: string, at: number) => text.split(" ").map((word, i) => ({ word, start: at + i * 0.4, end: at + i * 0.4 + 0.35 }));
  await ctx.store.update(id, (p) => {
    p.words = [...said("open the door now", 0.5), ...said("open the door now", 3.6)];
    // The tone runs from 0.5 to 2.5 s, so leaving the source at 1.5 s cuts into sound.
    p.cutRanges = [range("a", 0, 1.5, true), range("b", 1.5, 3.4, false), range("c", 3.4, 9.5, true)];
  });
  type Review = { items: Array<{ atSec: number; kind: string }>; dismissed: Array<{ atSec: number; reason: string }> };
  const before = await json<Review>(await send("POST", `/api/projects/${id}/cuts/review`, {}));
  const join = before.items.find((i) => i.atSec === 1.5 && ["edge_in_sound", "tail_contact"].includes(i.kind));
  assert.ok(join, JSON.stringify(before.items));
  assert.equal((await send("POST", `/api/projects/${id}/review/dismiss`, { kind: "join", atSec: 1.5 })).status, 400);
  const done = await json<{ message: string }>(await send("POST", `/api/projects/${id}/review/dismiss`,
    { kind: "join", atSec: 1.5, reason: "Played it; the word ends clean." }));
  assert.match(done.message, /Dismissed the join at 1\.500 s/);
  const after = await json<Review>(await send("POST", `/api/projects/${id}/cuts/review`, {}));
  assert.ok(!after.items.some((i) => i.atSec === 1.5 && i.kind === join.kind));
  assert.deepEqual(after.dismissed.map((d) => d.reason), ["Played it; the word ends clean."]);

  type Repeats = { passed: boolean; repeats: Array<{ secondSrcStart: number }>; dismissed: unknown[] };
  const reps = await json<Repeats>(await send("POST", `/api/projects/${id}/check-repeats`, {}));
  assert.equal(reps.repeats.length, 1);
  await json(await send("POST", `/api/projects/${id}/review/dismiss`, { kind: "repeat", atSec: reps.repeats[0].secondSrcStart, reason: "Said twice on purpose." }));
  const again = await json<Repeats>(await send("POST", `/api/projects/${id}/check-repeats`, {}));
  assert.deepEqual([again.repeats.length, again.dismissed.length], [0, 1]);
});

test("a cut reply judges the edge that exists after the merge, not one inside an earlier cut", async () => {
  const { project: { id } } = await json<{ project: ProjectState }>(await send("POST", "/api/projects", { name: "Merge", sourceVideoPath: clip }));
  await ctx.store.update(id, (p) => {
    // One tone runs from 0.5 to 2.5 s, so no frame between these words is quiet.
    p.words = ["one", "two", "three", "four"].map((word, i) => ({ word, start: 0.5 + i * 0.5, end: 1.0 + i * 0.5 }));
    p.cutRanges = [range("a", 0, 0.3, true), range("b", 0.3, 1.6, false), range("c", 1.6, 9.5, true)];
  });
  const body = await json<{ message: string; review: Array<{ kind: string; srcSec: number }> }>(
    await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "three" }));
  // The start edge lands inside the cut that already runs from 0.3 s, so the real join starts at 0.3 s, in quiet.
  assert.deepEqual(body.review.filter((x) => x.kind === "edge_in_sound").map((x) => x.srcSec < 1.9), [false], JSON.stringify(body.review));
  assert.doesNotMatch(body.message, /start edge at 1\.\d+ s is in sound/);
});

test("a dismissed cut-edge word is checked again when its cut moves, and stays dismissed when the cut is the same", async () => {
  const { project: { id } } = await json<{ project: ProjectState }>(await send("POST", "/api/projects", { name: "Split", sourceVideoPath: clip }));
  const at11 = [range("a", 0, 1.1, true), range("b", 1.1, 3.6, false), range("c", 3.6, 9.5, true)];
  await ctx.store.update(id, (p) => {
    // The tone runs straight through "long" (1.0-1.6 s), so a cut inside it splits the word.
    p.words = [{ word: "One", start: 0.5, end: 0.95 }, { word: "long", start: 1.0, end: 1.6 }, { word: "word.", start: 1.65, end: 2.4 },
      { word: "Next", start: 3.6, end: 4.3 }, { word: "line.", start: 4.9, end: 5.5 }];
    p.cutRanges = at11;
  });
  type Check = { issues: Array<{ index: number; kind: string }> };
  const splits = async () => (await json<Check>(await send("GET", `/api/projects/${id}/transcript/check`)))
    .issues.filter((x) => x.index === 1 && x.kind === "cut_edge_word").length;
  assert.equal(await splits(), 1);
  await json(await send("PATCH", `/api/projects/${id}/transcript`, { edits: [{ op: "dismiss", index: 1, kind: "cut_edge_word", reason: "Sounds whole." }] }));
  assert.equal(await splits(), 0);
  // The edge moves to 1.3 s, still inside the voice: a new split nobody has heard.
  await ctx.store.update(id, (p) => { p.cutRanges = [range("a", 0, 1.3, true), range("b", 1.3, 3.6, false), range("c", 3.6, 9.5, true)]; });
  assert.equal(await splits(), 1);
  await ctx.store.update(id, (p) => { p.cutRanges = at11; });
  assert.equal(await splits(), 0);
});
