import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { CutRange, ProjectState, TakeGroup, WordTiming } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { assignDecisions, snapSpanToWords, wordSpanFor } from "../cut-span.js";
import { resolvePaths } from "../paths.js";
import { applyRangePatch, punchSnapData, selectTakeInState } from "../workflows.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

const r = (id: string, s: number, e: number, kept: boolean, extra: Partial<CutRange> = {}): CutRange => ({
  id, srcStart: s, srcEnd: e, recStart: 0, duration: e - s, kept, reason: kept ? "speech" : "silence", ...extra,
});
const spans = (rs: CutRange[]) => rs.map((x) => [x.srcStart, x.srcEnd, x.kept]);

// "So we cut the long pause here and move on." one word every 0.4 s, 0.3 s long
const WORDS: WordTiming[] = "So we cut the long pause here and move on.".split(" ")
  .map((w, i) => ({ word: w, start: +(0.5 + i * 0.4).toFixed(3), end: +(0.8 + i * 0.4).toFixed(3) }));

describe("trims never glue kept ranges", () => {
  const ranges = [r("a", 0, 2, true), r("b", 2, 4, true), r("c", 4, 5, false), r("d", 5, 6, true)];

  test("shrinking a kept range next to a kept one opens a cut instead of growing the neighbour", () => {
    const out = applyRangePatch(ranges, "b", { srcStart: 2.5 });
    assert.deepEqual(spans(out), [[0, 2, true], [2, 2.5, false], [2.5, 4, true], [4, 5, false], [5, 6, true]]);
    assert.equal(out[1].reason, "trim");
    assert.ok(out[1].decisionId, "the new cut is a decision of its own");
    const end = applyRangePatch(ranges, "a", { srcEnd: 1.5 });
    assert.deepEqual(spans(end).slice(0, 3), [[0, 1.5, true], [1.5, 2, false], [2, 4, true]]);
  });

  test("growing a range or trimming next to a cut still moves the shared edge", () => {
    assert.deepEqual(spans(applyRangePatch(ranges, "b", { srcEnd: 4.5 })).slice(1, 3), [[2, 4.5, true], [4.5, 5, false]]);
    assert.deepEqual(spans(applyRangePatch(ranges, "b", { srcEnd: 3.5 })).slice(1, 3), [[2, 3.5, true], [3.5, 5, false]]);
  });
});

describe("decisions", () => {
  test("removed rows between two kept ones are one decision with its main reason", () => {
    const out = assignDecisions([
      r("a", 0, 1, true), r("b", 1, 1.1, false), r("c", 1.1, 1.5, false, { reason: "breath" }),
      r("d", 1.5, 1.6, false), r("e", 1.6, 3, true),
    ]);
    assert.deepEqual(new Set(out.filter((x) => !x.kept).map((x) => x.decisionId)), new Set(["d-b"]));
    assert.equal(out[1].decisionReason, "breath");
    assert.equal(out[0].decisionId, undefined);
  });

  test("a take and a filler in one run stay two decisions, each with the pauses beside it", () => {
    const out = assignDecisions([
      r("a", 0, 1, true), r("b", 1, 1.2, false),
      r("c", 1.2, 2, false, { reason: "retake", takeGroupId: "tg001", takeIndex: 1 }),
      r("d", 2, 2.1, false), r("e", 2.1, 2.4, false, { reason: "filler" }), r("f", 2.4, 3, true),
    ]);
    const removed = out.filter((x) => !x.kept);
    assert.equal(new Set(removed.map((x) => x.decisionId)).size, 2);
    assert.deepEqual(removed.map((x) => x.decisionReason), ["retake", "retake", "retake", "filler"]);
  });
});

describe("take swaps", () => {
  test("picking a take in a proposed group cuts the other and labels the group in full", () => {
    const p = {
      words: [],
      cutRanges: [
        r("a", 0, 0.4, false),
        r("b", 0.4, 2.0, true, { reason: "retake", proposed: true, proposal: "Possible earlier take.", takeGroupId: "tg001", takeIndex: 1 }),
        r("c", 2.0, 2.4, false),
        r("d", 2.4, 4.0, true, { takeGroupId: "tg001", takeIndex: 2 }),
      ],
      takeGroups: [{
        id: "tg001", proposed: true, recommendedTake: 2, takes: [
          { takeIndex: 1, start: 0.5, end: 1.9, wordCount: 4, score: 70, selected: false, text: "a b c d" },
          { takeIndex: 2, start: 2.5, end: 3.9, wordCount: 4, score: 90, selected: false, text: "a b c d" },
        ],
      } as TakeGroup],
    } as unknown as ProjectState;
    const out = selectTakeInState(p, "tg001", 2);
    const b = out.cutRanges.find((x) => x.id === "b")!;
    assert.equal(b.kept, false);
    assert.equal(b.reason, "retake");
    assert.equal(b.proposed, undefined);
    assert.equal(out.cutRanges.find((x) => x.id === "d")!.kept, true);
    const g = out.takeGroups[0];
    assert.equal(g.selectedTake, 2);
    assert.equal(g.selectedIndex, 2);
    assert.equal(g.proposed, undefined);
    assert.deepEqual(g.takes.map((t) => t.selected), [false, true]);
  });

  test("a small timing overlap does not pull a neighbouring word into a take", () => {
    const words = [{ word: "Intro", start: 0, end: 0.55 }, { word: "One.", start: 0.5, end: 1.0 },
      { word: "Two.", start: 0.95, end: 1.5 }, { word: "End.", start: 1.46, end: 2 }];
    const p = {
      words, cutRanges: [r("a", 0, 2, true)],
      takeGroups: [{ id: "tg", takes: [{ takeIndex: 1, start: 0.5, end: 1.0 }, { takeIndex: 2, start: 0.95, end: 1.5 }] }],
    } as unknown as ProjectState;
    const out = selectTakeInState(p, "tg", 2);
    assert.deepEqual(spans(out.cutRanges.filter(x => !x.kept)), [[0.525, 0.975, false]]);
    assert.equal(wordSpanFor(words, { startWord: 1 }).srcEnd, 0.975);
  });

  test("a take inside a larger range is split out at the quiet around its words", () => {
    const words: WordTiming[] = [
      { word: "Take", start: 0.5, end: 0.8 }, { word: "one.", start: 0.9, end: 1.3 },
      { word: "Take", start: 2.0, end: 2.3 }, { word: "two.", start: 2.4, end: 2.8 },
    ];
    const p = {
      words,
      cutRanges: [r("a", 0, 3.2, true)],
      takeGroups: [{
        id: "tg001", takes: [
          { takeIndex: 1, start: 0.5, end: 1.3, wordCount: 2, score: 70, selected: false, text: "Take one." },
          { takeIndex: 2, start: 2.0, end: 2.8, wordCount: 2, score: 90, selected: true, text: "Take two." },
        ],
      } as TakeGroup],
    } as unknown as ProjectState;
    const out = selectTakeInState(p, "tg001", 2);
    const cut = out.cutRanges.filter((x) => !x.kept);
    assert.equal(cut.length, 1);
    assert.ok(cut[0].srcStart < 0.5 && cut[0].srcEnd > 1.3 && cut[0].srcEnd < 2.0, JSON.stringify(cut[0]));
    assert.equal(cut[0].takeIndex, 1);
  });
});

describe("word cuts", () => {
  test("a phrase maps to the quiet before its first word and after its last", () => {
    const span = wordSpanFor(WORDS, { phrase: "the long pause" });
    assert.equal(span.text, "the long pause");
    assert.deepEqual([span.startWord, span.endWord], [3, 5]);
    assert.ok(span.srcStart > WORDS[2].end && span.srcStart < WORDS[3].start);
    assert.ok(span.srcEnd > WORDS[5].end && span.srcEnd < WORDS[6].start);
    assert.deepEqual(wordSpanFor(WORDS, { startWord: 6, endWord: 6 }).text, "here");
  });

  test("a repeated phrase needs an occurrence or a time, and a missing one says how to find it", () => {
    const twice = [...WORDS, ...WORDS.map((w) => ({ ...w, start: w.start + 10, end: w.end + 10 }))];
    assert.throws(() => wordSpanFor(twice, { phrase: "move on" }), /said 2 times .*occurrence or nearSec/);
    assert.ok(wordSpanFor(twice, { phrase: "move on", occurrence: 2 }).srcStart > 10);
    assert.ok(wordSpanFor(twice, { phrase: "move on", nearSec: 3 }).srcStart < 10);
    assert.throws(() => wordSpanFor(WORDS, { phrase: "not said" }), /vibe_get_transcript/);
  });

  test("snapping moves an edge out of a word", () => {
    const out = snapSpanToWords({ srcStart: 1.75, srcEnd: 2.62 }, WORDS); // inside "the" and late in "long"
    assert.ok(out.srcStart > WORDS[2].end && out.srcStart <= WORDS[3].start);
    assert.ok(out.srcEnd >= WORDS[4].end && out.srcEnd < WORDS[5].start);
  });

  test("punch-in placement data lists cuts in output time", () => {
    const p = { words: WORDS, cutRanges: [r("a", 0, 2, true), r("b", 2, 2.4, true), r("c", 2.4, 3, false), r("d", 3, 5, true)] } as unknown as ProjectState;
    let rec = 0;
    for (const x of p.cutRanges) {
      x.recStart = rec;
      if (x.kept) rec += x.duration;
    }
    assert.deepEqual(punchSnapData(p).joins, [2.4]);
  });
});

describe("routes", () => {
  let tmp: string;
  let ctx: AppContext;
  let app: ReturnType<typeof createApp>;
  let clip: string;
  let gapsClip: string;
  const send = (method: string, p: string, body?: unknown) =>
    app.request(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-cut-model-"));
    const paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
    mkdirSync(paths.userHome, { recursive: true });
    ctx = createContext(paths, 0);
    app = createApp(ctx);
    clip = path.join(tmp, "talk.mp4");
    const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=5",
      "-f", "lavfi", "-i", "aevalsrc='0.2*sin(2*PI*220*t)':s=48000:d=5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
    assert.equal(res.status, 0, res.stderr?.toString());
    // Use PCM for the exact frame tie. AAC can leave a faint tail on just one candidate frame.
    gapsClip = path.join(tmp, "gaps.mov");
    const gaps = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=5",
      "-f", "lavfi", "-i", "aevalsrc='0.2*sin(2*PI*220*t)*gte(t,0.5)*lt(t,4.4)*lt(mod(t+0.3,0.4),0.3)':s=48000:d=5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-shortest", gapsClip]);
    assert.equal(gaps.status, 0, gaps.stderr?.toString());
  });
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("a short word restored on source frames survives rendering", async () => {
    const { project } = await (await send("POST", "/api/projects", { name: "Restore", sourceVideoPath: clip })).json() as { project: ProjectState };
    const id = project.id;
    await ctx.store.update(id, p => {
      p.cutRanges = [r("a", 0, 0.5, true), r("b", 0.5, 3, false), r("c", 3, 5, true)];
      p.words = [
        { word: "a", start: 0.8, end: 1 }, { word: "beta", start: 1, end: 1.02 }, { word: "c", start: 1.02, end: 1.5 },
        { word: "d", start: 1.8, end: 2.033333 }, { word: "echo", start: 2.033333, end: 2.066667 }, { word: "f", start: 2.066667, end: 2.4 },
      ];
    });
    for (const [phrase, start, end] of [["beta", 1, 1.033333], ["echo", 2.033333, 2.066667]] as const) {
      const response = await send("POST", `/api/projects/${id}/cuts/words`, { phrase, keep: true });
      assert.equal(response.status, 200, await response.clone().text());
      const { span } = await response.json() as { span: CutRange };
      assert.deepEqual([span.srcStart, span.srcEnd], [start, end]);
    }
    const { job } = await (await send("POST", `/api/projects/${id}/apply-cut-feedback`, {})).json() as { job: { id: string } };
    const done = await ctx.jobs.wait(job.id);
    assert.equal(done.status, "succeeded", done.error);
    const after = (await ctx.store.get(id))!;
    const kept = after.cutRanges.filter(x => x.kept);
    assert.deepEqual(spans(kept).slice(1, -1), [[1, 1.033333, true], [2.033333, 2.066667, true]]);
    // The re-cut measures its joins again instead of keeping the first cut's numbers.
    const metrics = after.joinMetrics as { joins?: number; measuredAfter?: string } | undefined;
    assert.deepEqual([metrics?.joins, metrics?.measuredAfter], [3, "recut"]);
  });

  test("keeping an unchanged word preserves the lock and decision log", async () => {
    const { project } = await (await send("POST", "/api/projects", { name: "Keep", sourceVideoPath: clip })).json() as { project: ProjectState };
    const before = await ctx.store.update(project.id, p => {
      p.cutRanges = [r("a", 0, 5, true)];
      p.words = WORDS;
      p.cutLocked = true;
    });
    const dir = ctx.store.dir(project.id);
    const log = () => existsSync(path.join(dir, "review-decisions.md")) ? readFileSync(path.join(dir, "review-decisions.md"), "utf8") : "";
    const previous = log();
    const response = await send("POST", `/api/projects/${project.id}/cuts/words`, { startWord: 1, keep: true });
    const result = await response.json() as { unchanged?: boolean; span: { text: string } };
    assert.equal(result.unchanged, true);
    assert.equal(result.span.text, WORDS[1].word);
    assert.deepEqual(await ctx.store.get(project.id), before);
    assert.equal(log(), previous);
    assert.ok(!existsSync(path.join(dir, "pending-base.json")));
  });

  test("patches, batches and spans all resolve a filler proposal", async () => {
    const { project } = await (await send("POST", "/api/projects", { name: "Filler", sourceVideoPath: clip })).json() as { project: ProjectState };
    const base = `/api/projects/${project.id}/cuts`;
    for (const [method, route, body] of [
      ["PATCH", "b", { kept: false }], ["POST", "batch", { edits: [{ rangeId: "b", kept: false }] }],
      ["POST", "span", { srcStart: 1, srcEnd: 2, kept: false }],
    ] as const) {
      await ctx.store.update(project.id, p => {
        p.cutRanges = [r("a", 0, 1, true), r("b", 1, 2, true, { proposed: true, proposal: "Filler", reason: "filler" }), r("c", 2, 5, true)];
      });
      const response = await send(method, `${base}/${route}`, body);
      assert.equal(response.status, 200, await response.clone().text());
      const b = (await ctx.store.get(project.id))!.cutRanges[1];
      assert.deepEqual([b.kept, b.reason, b.decisionId, b.proposed, b.proposal], [false, "filler", "d-b", undefined, undefined]);
    }
  });

  test("AAC word cuts use measured quiet frames and restore the whole phrase", async () => {
    const file = path.join(tmp, "gaps.mp4");
    const encoded = spawnSync("ffmpeg", ["-v", "error", "-i", gapsClip, "-c:v", "copy", "-c:a", "aac", file]);
    assert.equal(encoded.status, 0, encoded.stderr?.toString());
    const created = await send("POST", "/api/projects", { name: "AAC words", sourceVideoPath: file });
    const { project } = await created.json() as { project: ProjectState };
    await ctx.store.update(project.id, p => {
      p.words = WORDS;
      p.cutRanges = [r("a", 0, 5, true)];
    });
    const url = `/api/projects/${project.id}/cuts/words`;
    const cut = await send("POST", url, { phrase: "the long pause" });
    assert.equal(cut.status, 200, await cut.clone().text());
    const result = await cut.json() as { span: { startFrame: number; endFrame: number }; message: string; review: unknown[] };
    assert.match(result.message, /Both edges sit on the quietest frame between the words/);
    assert.deepEqual(result.review, []);
    // Only these two frame boundaries on each side fall strictly between the spoken tones.
    assert.ok([49, 50].includes(result.span.startFrame), result.message);
    assert.ok([85, 86].includes(result.span.endFrame), result.message);
    const back = await send("POST", url, { startWord: 3, endWord: 5, keep: true });
    assert.equal(back.status, 200, await back.clone().text());
    const restored = await ctx.store.get(project.id);
    assert.ok(restored?.cutRanges.length && restored.cutRanges.every(x => x.kept));
    assert.equal(restored.cutRanges[0].srcStart, 0);
    assert.equal(restored.cutRanges.at(-1)!.srcEnd, 5);
  });

  test("cut words inside one kept range, then put them back", async () => {
    const created = await send("POST", "/api/projects", { name: "Words", sourceVideoPath: gapsClip });
    const { project } = (await created.json()) as { project: ProjectState };
    await ctx.store.update(project.id, (p) => {
      p.words = WORDS;
      p.cutRanges = [r("r0000", 0, 0.45, false), r("r0001", 0.45, 4.9, true), r("r0002", 4.9, 5, false)];
    });
    const cut = await send("POST", `/api/projects/${project.id}/cuts/words`, { phrase: "the long pause" });
    assert.equal(cut.status, 200, await cut.clone().text());
    const body = (await cut.json()) as { project: ProjectState; span: { text: string; srcStart: number; srcEnd: number } };
    assert.equal(body.span.text, "the long pause");
    const kept = body.project.cutRanges.filter((x) => x.kept);
    assert.equal(kept.length, 2);
    assert.ok(body.project.cutsPending);
    const removed = body.project.cutRanges.find((x) => !x.kept && x.reason === "trim")!;
    assert.match(removed.text ?? "", /the long pause/);
    // The quiet midpoints (1.65 and 2.85) land halfway between frames at 30 fps.
    assert.deepEqual([removed.srcStart, removed.srcEnd], [1.666667, 2.833333]);
    assert.deepEqual([body.span.srcStart, body.span.srcEnd], [removed.srcStart, removed.srcEnd]);

    const back = await send("POST", `/api/projects/${project.id}/cuts/words`, { startWord: 3, endWord: 5, keep: true });
    const after = (await back.json()) as { project: ProjectState; span: typeof body.span };
    assert.deepEqual([after.span.srcStart, after.span.srcEnd], [1.633333, 2.866667]);
    const total = after.project.cutRanges.filter((x) => x.kept).reduce((s, x) => s + x.duration, 0);
    assert.ok(Math.abs(total - 4.45) < 1e-6);

    const bad = await send("POST", `/api/projects/${project.id}/cuts/words`, { phrase: "never said" });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /not in the transcript/);

    const snapped = await send("POST", `/api/projects/${project.id}/cuts/span`, { srcStart: 1.75, srcEnd: 2.62, kept: false, snap: "words" });
    const s = (await snapped.json()) as { project: ProjectState };
    const gap = s.project.cutRanges.find((x) => !x.kept && x.srcStart > 1)!;
    assert.ok(gap.srcStart > WORDS[2].end && gap.srcEnd < WORDS[5].start, JSON.stringify(gap));

    // One frame inside one gap is a deliberate selection: it is cut where it was asked, never collapsed.
    const frame = await send("POST", `/api/projects/${project.id}/cuts/span`, { srcStart: 3.233333, srcEnd: 3.266667, kept: false, snap: "words" });
    assert.equal(frame.status, 200, await frame.clone().text());
    const f = (await frame.json()) as { span: { srcStart: number; srcEnd: number } };
    assert.deepEqual([f.span.srcStart, f.span.srcEnd], [3.233333, 3.266667]);
  });
});

describe("span route", () => {
  let tmp: string;
  let ctx: AppContext;
  let app: ReturnType<typeof createApp>;
  let clip: string;
  const send = (method: string, p: string, body?: unknown) =>
    app.request(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-span-route-"));
    const paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
    mkdirSync(paths.userHome, { recursive: true });
    ctx = createContext(paths, 0);
    app = createApp(ctx);
    clip = path.join(tmp, "talk.mp4");
    const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=4",
      "-f", "lavfi", "-i", "aevalsrc='0.2*sin(2*PI*220*t)':s=48000:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
    assert.equal(res.status, 0, res.stderr?.toString());
  });
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("a span that changes nothing leaves the lock, the pending state and the log alone", async () => {
    const created = await send("POST", "/api/projects", { name: "Same", sourceVideoPath: clip });
    const { project } = (await created.json()) as { project: ProjectState };
    await ctx.store.update(project.id, (p) => {
      p.cutRanges = [r("a", 0, 1, true), r("b", 1, 2, false), r("c", 2, 4, true)];
      p.cutLocked = true;
      p.cutsPending = false;
    });
    const before = await ctx.store.get(project.id);
    const logFile = path.join(ctx.store.dir(project.id), "review-decisions.md");
    const logBefore = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";

    const res = await send("POST", `/api/projects/${project.id}/cuts/span`, { srcStart: 0.2, srcEnd: 0.8, kept: true });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { project: ProjectState; unchanged?: boolean };
    assert.equal(body.unchanged, true);
    assert.equal(body.project.cutLocked, true);
    assert.equal(body.project.cutsPending, false);
    const now = (await ctx.store.get(project.id))!;
    assert.equal(now.updatedAt, before!.updatedAt);
    assert.equal(now.cutLocked, true);
    assert.equal(existsSync(logFile) ? readFileSync(logFile, "utf8") : "", logBefore);
    assert.ok(!existsSync(path.join(ctx.store.dir(project.id), "pending-base.json")));
  });

  test("the route snaps to the source frame rate, so a thin keep beside a kept range survives", async () => {
    const created = await send("POST", "/api/projects", { name: "Frames", sourceVideoPath: clip });
    const { project } = (await created.json()) as { project: ProjectState };
    assert.ok(Math.abs((project.sourceFps ?? 0) - 30) < 0.01);
    await ctx.store.update(project.id, (p) => {
      p.cutRanges = [r("a", 0, 1, true), r("b", 1, 2, false), r("c", 2, 4, true)];
    });
    const res = await send("POST", `/api/projects/${project.id}/cuts/span`, { srcStart: 1, srcEnd: 1.02, kept: true });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { project: ProjectState };
    assert.deepEqual(spans(body.project.cutRanges).map(([s, e, k]) => [+Number(s).toFixed(4), +Number(e).toFixed(4), k]).slice(0, 3),
      [[0, 1, true], [1, 1.0333, true], [1.0333, 2, false]]);
    const lone = await send("POST", `/api/projects/${project.id}/cuts/span`, { srcStart: 1.51, srcEnd: 1.53, kept: false });
    assert.equal(lone.status, 400);
    assert.match(await lone.text(), /at least one frame \(33 ms at 30 fps\)/);
  });
});

test("phrase search matches straight and curly apostrophes both ways", () => {
  for (const [word, query] of [["don’t", "don't"], ["don't", "don’t"]]) {
    const words = [{ word, start: 0, end: 0.5 }, { word: "go", start: 0.5, end: 1 }];
    assert.equal(wordSpanFor(words, { phrase: query + " go" }).text, word + " go");
  }
});

test("aligned words with up to 50 ms overlap share one edge", () => {
  const words = [{ word: "one", start: 0, end: 0.55 }, { word: "two", start: 0.5, end: 1 }];
  assert.equal(wordSpanFor(words, { startWord: 0 }).srcEnd, 0.525);
  assert.equal(wordSpanFor(words, { startWord: 1 }).srcStart, 0.525);
});

test("overlapping words require a manual boundary and name the overlapping words", () => {
  const words = [{ word: "one", start: 0, end: 0.8 }, { word: "two", start: 0.7, end: 1.4 }, { word: "three", start: 1.3, end: 2 }];
  assert.throws(() => wordSpanFor(words, { startWord: 0 }), /"one" 0\.000-0\.800 s and "two" 0\.700-1\.400 s/);
  for (const startWord of [1, 2]) assert.throws(() => wordSpanFor(words, { startWord }), /overlap/i);
});

describe("pending cut edits clear stale join metrics and restore them on reset", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-joinmetrics-"));
  const ctx = createContext(resolvePaths({ home: tmp }));
  const app = createApp(ctx);
  const clip = path.join(tmp, "talk.mp4");
  const send = (method: string, url: string, body?: unknown) =>
    app.request(url, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  before(() => {
    const res = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=3",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=3",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
    assert.equal(res.status, 0, res.stderr?.toString());
  });
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("stale joinMetrics clears on cut edit and returns when pending cuts reset", async () => {
    const created = await send("POST", "/api/projects", { name: "JoinMetrics", sourceVideoPath: clip });
    const { project } = (await created.json()) as { project: ProjectState };
    const metrics = {
      joins: 1, medianSec: 0.04, p90Sec: 0.08, maxSec: 0.08, over010Count: 0,
      roomToneMedianDbfs: -52, roomToneP99Dbfs: -45, soundLineDbfs: -39,
      tailContactsToFix: 0, breathsFlagged: 0, fillersRemoved: 2,
    };
    await ctx.store.update(project.id, (p) => {
      p.activeVersionId = "v1";
      p.cutRanges = [r("a", 0, 1, true), r("b", 1, 2, false), r("c", 2, 3, true)];
      p.joinMetrics = metrics;
      p.cutsPending = false;
    });
    const edit = await send("PATCH", `/api/projects/${project.id}/cuts/b`, { kept: true });
    assert.equal(edit.status, 200, await edit.clone().text());
    const afterEdit = (await edit.json()) as { project: ProjectState };
    assert.equal(afterEdit.project.cutsPending, true);
    assert.equal(afterEdit.project.joinMetrics, undefined);

    const reset = await send("POST", `/api/projects/${project.id}/reset-cuts`, {});
    assert.equal(reset.status, 200, await reset.clone().text());
    const afterReset = (await reset.json()) as { project: ProjectState };
    assert.equal(afterReset.project.cutsPending, false);
    assert.deepEqual(afterReset.project.joinMetrics, metrics);
  });
});
