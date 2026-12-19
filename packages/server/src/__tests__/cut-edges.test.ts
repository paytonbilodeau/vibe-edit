import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { keptRangeForWord, type CutRange, type ProjectState, type WordTiming } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { masterGap } from "../wf-plan.js";
import { edgesBorderKept, wordsLeftByCut } from "../cut-edges.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

const r = (id: string, s: number, e: number, kept: boolean, extra: Partial<CutRange> = {}): CutRange => ({
  id, srcStart: s, srcEnd: e, recStart: 0, duration: e - s, kept, reason: kept ? "speech" : "silence", ...extra,
});

// Three spoken "words" as tones. The second one's sound fades out until 3.25 s, well past its label
// (2.95 s) and past the middle of the label gap (3.175 s): the cut must wait for the quiet.
const WORDS: WordTiming[] = [
  { word: "Hello", start: 0.5, end: 1.5 },
  { word: "there", start: 2.0, end: 2.95 },
  { word: "friend.", start: 3.4, end: 4.4 },
];

describe("cut edges measured in the sound", () => {
  let tmp: string;
  let ctx: AppContext;
  let app: ReturnType<typeof createApp>;
  let clip: string;
  const send = (method: string, p: string, body?: unknown) =>
    app.request(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const make = async (name: string, ranges: CutRange[], extra: Partial<ProjectState> = {}) => {
    const { project } = await (await send("POST", "/api/projects", { name, sourceVideoPath: clip })).json() as { project: ProjectState };
    await ctx.store.update(project.id, (p) => {
      p.words = WORDS;
      p.cutRanges = ranges;
      Object.assign(p, extra);
    });
    return project.id;
  };

  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-cut-edges-"));
    const paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
    mkdirSync(paths.userHome, { recursive: true });
    ctx = createContext(paths, 0);
    app = createApp(ctx);
    clip = path.join(tmp, "talk.mp4");
    const tone = "0.3*sin(2*PI*220*t)";
    const expr = `${tone}*(between(t,0.5,1.5)+between(t,2.0,3.0)+between(t,3.4,4.4))+${tone}*between(t,3.0,3.25)*(1-(t-3.0)/0.25)`;
    const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=5",
      "-f", "lavfi", "-i", `aevalsrc='${expr}':s=48000:d=5`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-shortest", clip.replace(/\.mp4$/, ".mov")]);
    clip = clip.replace(/\.mp4$/, ".mov");
    assert.equal(res.status, 0, res.stderr?.toString());
  });
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("a word cut ends on the quiet frame after the word's sound, not at the label, and says so", async () => {
    const id = await make("Edges", [r("a", 0, 5, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "there" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as {
      span: { srcStart: number; srcEnd: number; startFrame: number; endFrame: number; text: string };
      message: string; changed: Array<{ srcStart: number; srcEnd: number; now: string }>;
      durationSec: { before: number; after: number }; review: unknown[]; nextStep: string;
    };
    // The fade is still audible at the label gap's middle (3.175 s); the first quiet frame is later.
    assert.ok(body.span.srcEnd >= 3.2 && body.span.srcEnd < 3.4, `end ${body.span.srcEnd}`);
    assert.ok(body.span.srcStart > 1.5 && body.span.srcStart < 2.0, `start ${body.span.srcStart}`);
    assert.equal(body.span.endFrame, Math.round(body.span.srcEnd * 30));
    assert.match(body.message, /^Cut "there" from /);
    assert.match(body.message, /Both edges sit on the quietest frame between the words/);
    assert.deepEqual(body.changed.map((c) => c.now), ["cut"]);
    assert.equal(body.durationSec.before, 5);
    assert.ok(body.durationSec.after < 5);
    assert.deepEqual(body.review, []);
    assert.match(body.nextStep, /vibe_apply_cut_feedback/);
  });

  test("a span edge in the fading sound moves to the quiet, and one already quiet stays", async () => {
    const id = await make("Span", [r("a", 0, 5, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/span`, { srcStart: 1.8, srcEnd: 3.15, kept: false, snap: "words" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as { span: { srcStart: number; srcEnd: number } };
    assert.equal(body.span.srcStart, 1.8);
    assert.ok(body.span.srcEnd >= 3.2 && body.span.srcEnd < 3.4, `end ${body.span.srcEnd}`);
  });

  test("a cut after the lock says to lock again, and a one-frame span is cut", async () => {
    const id = await make("Lock", [r("a", 0, 5, true)]);
    await ctx.store.update(id, (p) => {
      p.versions = [...p.versions, { id: "v9", stage: "locked_master", createdAt: new Date().toISOString() } as unknown as ProjectState["versions"][number]];
    });
    const res = await send("POST", `/api/projects/${id}/cuts/span`, { srcStart: 3.967, srcEnd: 4.0, kept: false });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as { span: { startFrame: number; endFrame: number }; nextStep: string };
    assert.deepEqual([body.span.startFrame, body.span.endFrame], [119, 120]);
    assert.match(body.nextStep, /vibe_lock_cut_and_master again/);
  });

  test("a final after the cut changed since the lock is refused with the step that fixes it", async () => {
    const id = await make("Final", [r("a", 0, 5, true)]);
    assert.equal(masterGap((await ctx.store.get(id))!), null, "never locked: the final renders from the source");
    await ctx.store.update(id, (p) => {
      p.versions = [...p.versions, { id: "v9", stage: "locked_master", createdAt: new Date().toISOString() } as unknown as ProjectState["versions"][number]];
      p.cutsPending = true;
    });
    const res = await send("POST", `/api/projects/${id}/plan/render`, { mode: "final" });
    assert.equal(res.status, 409);
    const body = await res.json() as { error: string; nextStep: string };
    assert.match(body.error, /unmastered source/);
    assert.match(body.nextStep, /vibe_apply_cut_feedback.*vibe_lock_cut_and_master again/);
    await ctx.store.update(id, (p) => {
      p.cutsPending = false;
    });
    assert.match(masterGap((await ctx.store.get(id))!)!.nextStep, /^Run vibe_lock_cut_and_master again/);
  });

  test("QA on a version checks join edges like the lock and names each check it skipped", async () => {
    // A cut that ends inside "there" (2.5 s) and joins to "friend.".
    const id = await make("Qa", [r("a", 0, 2.5, true), r("b", 2.5, 3.4, false), r("c", 3.4, 5, true)]);
    await ctx.store.update(id, (p) => {
      p.versions = [...p.versions, { id: "v1", stage: "cut", videoPath: clip, createdAt: new Date().toISOString() } as unknown as ProjectState["versions"][number]];
      p.activeVersionId = "v1";
    });
    const res = await send("POST", `/api/projects/${id}/qa`, {});
    assert.equal(res.status, 200, await res.clone().text());
    const { qa } = await res.json() as { qa: { passed: boolean; failures?: string[]; checked: string[]; skipped: string[] } };
    assert.ok(qa.checked.includes("join edges in sound"), JSON.stringify(qa.checked));
    assert.equal(qa.passed, false);
    assert.match((qa.failures ?? []).join(" "), /inside sound/);
    assert.ok(qa.skipped.some((x) => /^loudness/.test(x)), JSON.stringify(qa.skipped));
    assert.ok(qa.skipped.some((x) => /safe zones/.test(x)), JSON.stringify(qa.skipped));
    const source = await (await send("POST", `/api/projects/${id}/qa`, { versionId: "source" })).json() as { qa: { skipped: string[] } };
    assert.ok(source.qa.skipped.some((x) => /^join edges/.test(x)));
  });

  test("rejecting a take group keeps every take in the cut", async () => {
    const id = await make("Takes", [
      r("a", 0, 1.75, true, { takeGroupId: "tg1", takeIndex: 1, proposed: true, proposal: "Two takes" }),
      r("b", 1.75, 3.3, false, { takeGroupId: "tg1", takeIndex: 2, reason: "retake" }),
      r("c", 3.3, 5, true),
    ], {
      takeGroups: [{ id: "tg1", selectedIndex: 1, selectedTake: 1, takes: [
        { takeIndex: 1, start: 0.5, end: 1.5, score: 1, selected: true },
        { takeIndex: 2, start: 2.0, end: 2.95, score: 0.5, selected: false },
      ] }] as ProjectState["takeGroups"],
    });
    const res = await send("POST", `/api/projects/${id}/takes/tg1/reject`, {});
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as { restored: number; changed: Array<{ now: string }>; project?: unknown };
    assert.equal(body.restored, 1);
    assert.deepEqual(body.changed.map((c) => c.now), ["kept"]);
    assert.equal(body.project, undefined);
    const now = (await ctx.store.get(id))!;
    assert.ok(now.cutRanges.every((x) => x.kept));
    assert.equal(now.takeGroups?.[0].rejected, true);
    assert.equal(now.cutsPending, true);
    const again = await send("POST", `/api/projects/${id}/takes/tg1/reject`, {});
    assert.equal(again.status, 400);
    assert.equal((await send("POST", `/api/projects/${id}/takes/nope/reject`, {})).status, 404);
  });
});

describe("kept pieces with no voice between cuts", () => {
  let tmp: string;
  let ctx: AppContext;
  let app: ReturnType<typeof createApp>;
  let clip: string;
  const send = (method: string, p: string, body?: unknown) =>
    app.request(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  // Tones for three words over a faint room, with an earlier cut at 1.55-1.6 s.
  const ranges = [r("a", 0, 1.55, true), r("b", 1.55, 1.6, false), r("c", 1.6, 5, true)];
  const make = async (words: WordTiming[]) => {
    const { project } = await (await send("POST", "/api/projects", { name: "Voice", sourceVideoPath: clip })).json() as { project: ProjectState };
    await ctx.store.update(project.id, (p) => { p.words = words; p.cutRanges = ranges; });
    return project.id;
  };
  type Reply = { message: string; review: Array<{ kind: string; severity: string; message: string }>; silentMerged?: Array<{ srcStart: number }>; project: ProjectState };

  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-silent-piece-"));
    const paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
    mkdirSync(paths.userHome, { recursive: true });
    ctx = createContext(paths, 0);
    app = createApp(ctx);
    clip = path.join(tmp, "talk.mov");
    const expr = "0.3*sin(2*PI*220*t)*(between(t,0.5,1.5)+between(t,2.0,3.0)+between(t,3.4,4.4))+0.0005*(random(0)-0.5)";
    const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=5",
      "-f", "lavfi", "-i", `aevalsrc='${expr}':s=48000:d=5`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-shortest", clip]);
    assert.equal(res.status, 0, res.stderr?.toString());
  });
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("a piece with no voice and no words left between two cuts is cut with the edit", async () => {
    const id = await make(WORDS);
    const res = await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "there" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    assert.equal(body.silentMerged?.length, 1, body.message);
    assert.match(body.message, /Also cut 1 kept piece\(s\) with no voice and no words/);
    const kept = body.project.cutRanges.filter((x) => x.kept).map((x) => [x.srcStart, x.srcEnd]);
    assert.ok(!kept.some(([a, b]) => a >= 1.6 - 1e-6 && b <= 2.0), JSON.stringify(kept));
  });

  test("a piece with no voice that still holds a word label is a fix item, not a silent cut", async () => {
    const words: WordTiming[] = [WORDS[0], { word: "And", start: 1.6, end: 1.95 }, { word: "there", start: 1.95, end: 2.95 }, WORDS[2]];
    const id = await make(words);
    const res = await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "there" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    const item = body.review.find((x) => x.kind === "silent_piece");
    assert.ok(item, JSON.stringify(body.review));
    assert.equal(item.severity, "fix");
    assert.match(item.message, /holds "And" but no voice/);
    assert.equal(body.silentMerged, undefined);
    assert.ok(body.project.cutRanges.some((x) => x.kept && x.srcStart === 1.6));
  });
});

describe("word cuts that must cover their words, and edges with nothing kept beside them", () => {
  let tmp: string;
  let ctx: AppContext;
  let app: ReturnType<typeof createApp>;
  const send = (method: string, p: string, body?: unknown) =>
    app.request(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const clip = (name: string, spans: Array<[number, number]>) => {
    const file = path.join(tmp, `${name}.mov`);
    const on = spans.map(([a, b]) => `between(t,${a},${b})`).join("+");
    const expr = `0.3*sin(2*PI*220*t)*(${on})+0.0005*(random(0)-0.5)`;
    const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=3",
      "-f", "lavfi", "-i", `aevalsrc='${expr}':s=48000:d=3`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-shortest", file]);
    assert.equal(res.status, 0, res.stderr?.toString());
    return file;
  };
  const make = async (file: string, words: WordTiming[], ranges: CutRange[]) => {
    const { project } = await (await send("POST", "/api/projects", { name: "Edges", sourceVideoPath: file })).json() as { project: ProjectState };
    await ctx.store.update(project.id, (p) => { p.words = words; p.cutRanges = ranges; });
    return project.id;
  };
  type Reply = {
    message: string; span: { srcStart: number; srcEnd: number };
    review: Array<{ kind: string; srcSec: number; severity?: string; message: string }>; silentMerged?: unknown[]; project: ProjectState;
  };

  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-word-cover-"));
    const paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
    mkdirSync(paths.userHome, { recursive: true });
    ctx = createContext(paths, 0);
    app = createApp(ctx);
  });
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("a word cut with no quiet before the word stays on the word and flags the edge, never cutting only the pause after it", async () => {
    // Speech runs from 0.5 s through "it" (1.00-1.10), then quiet until 1.40 s.
    const file = clip("it", [[0.5, 1.1], [1.4, 1.8], [2.2, 2.8]]);
    const words: WordTiming[] = [
      { word: "Well", start: 0.5, end: 1.0 }, { word: "it", start: 1.0, end: 1.1 },
      { word: "works", start: 1.4, end: 1.8 }, { word: "fine.", start: 2.2, end: 2.8 },
    ];
    const id = await make(file, words, [r("a", 0, 3, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "it" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    assert.ok(body.span.srcStart <= 1.05 && body.span.srcEnd >= 1.1, JSON.stringify(body.span));
    assert.ok(body.review.some((x) => x.kind === "edge_in_sound"), JSON.stringify(body.review));
    assert.doesNotMatch(body.message, /Both edges sit on the quietest frame/);
    assert.match(body.message, /No quiet frame was found there/);
  });

  test("a cut that joins a cut from the start of the recording judges only the edge with footage beside it", async () => {
    // Loud from the first frame, and 0-1 s is already cut.
    const file = clip("lead", [[0, 0.85], [1.15, 1.6], [2.0, 2.8]]);
    const words: WordTiming[] = [
      { word: "Um", start: 0.1, end: 0.8 }, { word: "so", start: 1.1, end: 1.6 }, { word: "yes.", start: 2.0, end: 2.8 },
    ];
    const id = await make(file, words, [r("a", 0, 1, false), r("b", 1, 3, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "so" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    assert.ok(body.span.srcStart < 1, JSON.stringify(body.span));
    assert.deepEqual(body.review.filter((x) => x.kind === "edge_in_sound"), [], JSON.stringify(body.review));
    assert.match(body.message, /The end edge sits on the quietest frame/);
    assert.doesNotMatch(body.message, /0\.000 s/);
  });

  test("a quiet piece that still plays most of a word's label is a fix item, even when the word's middle was cut", async () => {
    const file = clip("overlap", [[0, 0.5], [2.0, 2.8]]);
    // "there" is labelled 1.1-1.9 but has no voice; its middle (1.5 s) goes with the cut, 0.3 s of it stays.
    const words: WordTiming[] = [
      { word: "Hi", start: 0.1, end: 0.4 }, { word: "there", start: 1.1, end: 1.9 }, { word: "now.", start: 2.1, end: 2.7 },
    ];
    const id = await make(file, words, [r("a", 0, 0.5, true), r("b", 0.5, 1, false), r("c", 1, 3, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/span`, { srcStart: 1.4, srcEnd: 2.0, kept: false });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    const item = body.review.find((x) => x.kind === "silent_piece");
    assert.ok(item, JSON.stringify(body.review));
    assert.match(item.message, /holds "there" but no voice/);
    assert.equal(body.silentMerged, undefined);
    assert.ok(body.project.cutRanges.some((x) => x.kept && x.srcStart === 1 && x.srcEnd === 1.4), JSON.stringify(body.project.cutRanges));
  });

  test("a word cut whose only quiet end frame sits on the word's middle takes a frame past it and flags the edge", async () => {
    // Quiet from 0.85 s to 1.02 s, then "it" runs straight into "ran". The only quiet frame in the
    // end window is 1.000 s, the middle of "it": a cut ending there removes only the pause.
    const file = clip("mid", [[0.5, 0.85], [1.02, 1.5]]);
    const words: WordTiming[] = [
      { word: "Then", start: 0.5, end: 0.85 }, { word: "it", start: 0.95, end: 1.05 }, { word: "ran", start: 1.05, end: 1.5 },
    ];
    const id = await make(file, words, [r("a", 0, 3, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "it" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    const kept = body.project.cutRanges.filter((x) => x.kept);
    assert.equal(keptRangeForWord(kept, words[1]), undefined, JSON.stringify(body.project.cutRanges));
    assert.ok(body.span.srcEnd > 1.0, JSON.stringify(body.span));
    assert.ok(body.review.some((x) => x.kind === "edge_in_sound"), JSON.stringify(body.review));
    assert.doesNotMatch(body.message, /Both edges sit on the quietest frame/);
  });

  test("a batch saves the same word cut a single word cut saves, with the same second measurement", async () => {
    // The scenario above: the quietest end frame is the middle of "it", so the edges are measured again past it.
    const file = clip("mid-batch", [[0.5, 0.85], [1.02, 1.5]]);
    const words: WordTiming[] = [
      { word: "Then", start: 0.5, end: 0.85 }, { word: "it", start: 0.95, end: 1.05 }, { word: "ran", start: 1.05, end: 1.5 },
    ];
    const single = await make(file, words, [r("a", 0, 3, true)]);
    const one = await (await send("POST", `/api/projects/${single}/cuts/words`, { phrase: "it" })).json() as Reply;
    const batch = await make(file, words, [r("a", 0, 3, true)]);
    const res = await send("POST", `/api/projects/${batch}/cuts/remove`, { cuts: [{ phrase: "it" }, { startWord: 1 }], dryRun: false });
    assert.equal(res.status, 200, await res.clone().text());
    const many = await res.json() as { passed: number; results: Array<{ ok: boolean; reason?: string; srcStart: number; srcEnd: number; words: string }> };
    assert.equal(many.results[0].ok, true, JSON.stringify(many.results[0]));
    assert.equal(many.results[0].words, "it");
    assert.deepEqual([many.results[0].srcStart, many.results[0].srcEnd], [one.span.srcStart, one.span.srcEnd]);
    // The second item names the same word: it is already gone.
    assert.deepEqual([many.passed, many.results[1].ok], [1, false]);
    assert.match(many.results[1].reason ?? "", /Already cut/);
    const kept = (await ctx.store.get(batch))!.cutRanges.filter((x) => x.kept);
    assert.equal(keptRangeForWord(kept, words[1]), undefined, JSON.stringify(kept));
  });

  test("a word cut that leaves enough of the word's label to count as kept says the word may still be heard", async () => {
    // "So" sounds on past its label into the label of "it"; the quiet the sound shows is 0.167 s into "it".
    const file = clip("label", [[0.4, 0.95], [1.05, 1.2], [1.4, 1.8]]);
    const words: WordTiming[] = [
      { word: "So", start: 0.4, end: 0.8 }, { word: "it", start: 0.8, end: 1.2 }, { word: "ran", start: 1.4, end: 1.8 },
    ];
    const id = await make(file, words, [r("a", 0, 3, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/words`, { phrase: "it" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    const kept = body.project.cutRanges.filter((x) => x.kept);
    assert.ok(keptRangeForWord(kept, words[1]), `the label still counts as kept: ${JSON.stringify(kept)}`);
    const item = body.review.find((x) => x.kind === "word_still_kept");
    assert.ok(item, JSON.stringify(body.review));
    assert.equal(item.severity, "fix");
    assert.match(item.message, /"it" may still be heard/);
    assert.match(body.message, /"it" may still be heard/);
  });

  test("keeping a cut span back judges no edge at the ends of the recording", async () => {
    // Loud at both ends of a 3 s recording, quiet in the middle; 1-2 s is cut and then kept again.
    const file = clip("restore", [[0, 0.8], [2.2, 3.0]]);
    const words: WordTiming[] = [{ word: "Loud", start: 0.1, end: 0.8 }, { word: "again.", start: 2.2, end: 2.9 }];
    const id = await make(file, words, [r("a", 0, 1, true), r("b", 1, 2, false), r("c", 2, 3, true)]);
    const res = await send("POST", `/api/projects/${id}/cuts/span`, { srcStart: 0.9, srcEnd: 2.1, kept: true, snap: "words" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Reply;
    assert.ok(body.project.cutRanges.every((x) => x.kept), JSON.stringify(body.project.cutRanges));
    assert.deepEqual(body.review.filter((x) => x.kind === "edge_in_sound"), [], JSON.stringify(body.review));
    assert.doesNotMatch(body.message, /0\.000 s|3\.000 s/);
  });
});

test("a cut word counts as kept by its middle, or by the shared rule when 80 ms of it stays", () => {
  const words: WordTiming[] = [{ word: "Then", start: 0.5, end: 0.85 }, { word: "it", start: 0.95, end: 1.05 }, { word: "ran", start: 1.05, end: 1.5 }];
  // The kept footage starts on the middle of "it": the word is kept.
  const onMiddle = [r("a", 0, 0.9, true), r("b", 0.9, 1, false), r("c", 1, 3, true)];
  assert.deepEqual(wordsLeftByCut(onMiddle, words, 1, 1, "middle").map((w) => w.word), ["it"]);
  assert.deepEqual(wordsLeftByCut(onMiddle, words, 1, 1, "heard").map((w) => w.word), ["it"]);
  const past = [r("a", 0, 0.9, true), r("b", 0.9, 1.033333, false), r("c", 1.033333, 3, true)];
  assert.deepEqual(wordsLeftByCut(past, words, 1, 1, "middle"), []);
  assert.deepEqual(wordsLeftByCut(past, words, 1, 1, "heard"), []);
  // The middle is cut but 0.167 s of the label stays before the cut.
  const label: WordTiming[] = [{ word: "So", start: 0.4, end: 0.8 }, { word: "it", start: 0.8, end: 1.2 }];
  const early = [r("a", 0, 0.966667, true), r("b", 0.966667, 1.3, false), r("c", 1.3, 3, true)];
  assert.deepEqual(wordsLeftByCut(early, label, 1, 1, "middle"), []);
  assert.deepEqual(wordsLeftByCut(early, label, 1, 1, "heard").map((w) => w.word), ["it"]);
});

test("a keep's edges are joins only where kept footage plays before or after it", () => {
  // Kept back between two kept ranges: one piece from the first frame to the last.
  assert.deepEqual(edgesBorderKept([r("a", 0, 1, true), r("b", 1, 2, true), r("c", 2, 3, true)], [0, 3], true), [false, false]);
  // A cut before the kept run, with footage before it; nothing after it.
  assert.deepEqual(edgesBorderKept([r("a", 0, 0.5, true), r("b", 0.5, 1, false), r("c", 1, 3, true)], [1, 3], true), [true, false]);
  // A cut from the first frame: the kept run's start is where playback begins, not a join.
  assert.deepEqual(edgesBorderKept([r("a", 0, 1, false), r("b", 1, 2, true), r("c", 2, 2.5, false), r("d", 2.5, 3, true)], [1, 2], true), [false, true]);
  // Cuts are unchanged: each edge needs kept footage right beside it.
  assert.deepEqual(edgesBorderKept([r("a", 0, 1, false), r("b", 1, 3, true)], [0, 1], false), [false, true]);
});
