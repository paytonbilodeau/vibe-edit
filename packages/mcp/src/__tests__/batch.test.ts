import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import type { VibeApi } from "../client.js";
import { TOOLS } from "../tools.js";

test("batch previews in order and saves only valid removals with one reset point", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-batch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home, userHome: home }), 4334);
  const app = createApp(ctx);
  const api: VibeApi = {
    async request<T>(method: string, url: string, body?: unknown) {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  };
  const sourceVideoPath = path.join(home, "source.wav");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=d=6", sourceVideoPath]);
  const { id: projectId } = await ctx.store.create({ name: "Talk", sourceVideoPath });
  const before = await ctx.store.update(projectId, p => {
    p.words = ["one", "two", "three", "four", "five"].map((word, i) => ({ word, start: i + 0.1, end: i + 0.7 }));
    p.cutRanges = [{ id: "r", srcStart: 0, srcEnd: 6, duration: 6, kept: true, recStart: 0 }];
  });
  const cuts = [{ phrase: "two" }, { startWord: 50 }, { srcStart: 3, srcEnd: 4 }, { srcStart: 0, srcEnd: 7 }, { phrase: "one", typo: true }];
  const tool = TOOLS.find(t => t.name === "vibe_cut_batch")!;
  const call = (dryRun?: boolean) => tool.handler(api, { projectId, cuts, dryRun }) as Promise<{
    applied: boolean; passed: number; results: { words: string; removedSec: number; join: { atSec: number }; reason: string; suggestedEdgeSec?: number; advice: string }[];
  }>;
  const preview = await call();
  assert.equal(preview.applied, false);
  assert.equal(preview.passed, 2, JSON.stringify(preview));
  assert.equal(preview.results[0].words, "two");
  // A span that names a time past the end is pointed at the nearest boundary.
  assert.equal(preview.results[3].suggestedEdgeSec, 6);
  // A word number or phrase that found nothing names no place: no edge is suggested.
  for (const i of [1, 4]) {
    assert.ok(!("suggestedEdgeSec" in preview.results[i]), JSON.stringify(preview.results[i]));
    assert.match(preview.results[i].advice, /vibe_get_transcript/);
  }
  assert.match(preview.results[1].reason, /5 words/);
  assert.match(JSON.stringify(preview.results[0].join), /"lastWord":"one","nextWord":"three"/);
  const hundred = await tool.handler(api, { projectId, cuts: Array(100).fill({ startWord: 50 }), dryRun: false }) as {
    failed: number; applied: boolean;
  };
  assert.equal(hundred.failed, 100);
  assert.equal(hundred.applied, false);
  assert.equal(preview.results[2].words, "four");
  assert.ok(preview.results[2].join.atSec < 3);
  assert.equal(preview.results[2].removedSec, 1);
  for (const i of [1, 3, 4]) assert.ok(preview.results[i].reason);
  assert.deepEqual(await ctx.store.get(projectId), before);
  await assert.rejects(tool.handler(api, { projectId, cuts: Array(101).fill({ startWord: 0 }) }));
  const saved = await call(false);
  assert.equal(saved.applied, true);
  assert.deepEqual(saved.results, preview.results);
  assert.equal((await ctx.store.get(projectId))?.cutsPending, true);
  await api.request("POST", `/api/projects/${projectId}/reset-cuts`, {});
  assert.deepEqual((await ctx.store.get(projectId))?.cutRanges, before.cutRanges);
});

/** A project whose words and ranges are set by hand, served by the real routes. */
async function talk(t: { after(fn: () => void): void }, port: number, seconds: number, sound = `sine=d=${seconds}`) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-batch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home, userHome: home }), port);
  const app = createApp(ctx);
  const api: VibeApi = {
    async request<T>(method: string, url: string, body?: unknown) {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  };
  const sourceVideoPath = path.join(home, "source.wav");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", sound, sourceVideoPath]);
  const { id: projectId } = await ctx.store.create({ name: "Talk", sourceVideoPath });
  return { ctx, api, projectId };
}

type Picked = { ok: boolean; reason?: string; startWord?: number; endWord?: number; srcStart?: number; srcEnd?: number; cutSec?: number | null; words?: string };

/** "so we go" three times: at 1 s (already removed), 5 s and 9 s (both kept). */
async function repeated(t: { after(fn: () => void): void }, port: number) {
  const made = await talk(t, port, 12);
  const said = [["so", 1], ["we", 1.3], ["go", 1.6], ["then", 3], ["so", 5], ["we", 5.3], ["go", 5.6], ["there", 7], ["so", 9], ["we", 9.3], ["go", 9.6], ["done", 11]] as const;
  await made.ctx.store.update(made.projectId, p => {
    p.words = said.map(([word, start]) => ({ word, start, end: start + 0.2 }));
    p.cutRanges = [
      { id: "a", srcStart: 0, srcEnd: 0.9, duration: 0.9, kept: true, recStart: 0 },
      { id: "b", srcStart: 0.9, srcEnd: 2.5, duration: 1.6, kept: false, recStart: 0.9 },
      { id: "c", srcStart: 2.5, srcEnd: 12, duration: 9.5, kept: true, recStart: 0.9 },
    ];
  });
  return made;
}

test("a batch result names the copy of a repeated phrase it picked, in preview and when saved", async t => {
  const { api, projectId } = await repeated(t, 4341);
  const tool = TOOLS.find(x => x.name === "vibe_cut_batch")!;
  const run = async (cut: Record<string, unknown>, dryRun = true) =>
    (await tool.handler(api, { projectId, cuts: [cut], dryRun }) as { results: Picked[] }).results[0];
  // occurrence counts copies in the recording: the second is the one at 5 s, though it is the first still in the cut.
  const second = await run({ phrase: "so we go", occurrence: 2 });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual([second.startWord, second.endWord], [4, 6]);
  assert.ok(second.srcStart! > 3.2 && second.srcStart! <= 5.1 && second.srcEnd! >= 5.7 && second.srcEnd! < 7, JSON.stringify(second));
  // Where it sits in the cut the transcript showed: 1.6 s of the recording is gone before it.
  assert.ok(Math.abs(second.cutSec! - (second.srcStart! - 1.6)) < 1e-6, JSON.stringify(second));
  // Counting only the copies still in the cut, the second is the one at 9 s.
  const kept = await run({ phrase: "so we go", occurrence: 2, occurrenceIn: "kept" });
  assert.deepEqual([kept.ok, kept.startWord, kept.endWord], [true, 8, 10], JSON.stringify(kept));
  assert.ok(kept.srcStart! > 7.2 && kept.srcEnd! < 11);
  const third = await run({ phrase: "so we go", occurrence: 3, occurrenceIn: "kept" });
  assert.equal(third.ok, false);
  assert.match(third.reason!, /2 time\(s\) in the current cut/);
  // A phrase that is missing or said several times names no place, with or without a hint.
  for (const cut of [{ phrase: "so we go" }, { phrase: "not said" }, { phrase: "not said", nearSec: 5 }, { phrase: "so we go", occurrence: 9 }]) {
    const lost = await run(cut) as Picked & { suggestedEdgeSec?: number; advice: string };
    assert.equal(lost.ok, false);
    assert.ok(!("suggestedEdgeSec" in lost), JSON.stringify(lost));
    assert.match(lost.advice, /vibe_get_transcript/);
  }
  // A failure after the lookup still says which copy it looked at.
  const gone = await run({ phrase: "so we go", occurrence: 1 });
  assert.deepEqual([gone.ok, gone.startWord, gone.endWord], [false, 0, 2], JSON.stringify(gone));
  assert.ok(Number.isFinite((gone as { suggestedEdgeSec?: number }).suggestedEdgeSec));
  // A span reports its own frame edges and the words it takes.
  const span = await run({ srcStart: 6.9, srcEnd: 7.4 });
  assert.deepEqual([span.ok, span.startWord, span.endWord, span.words], [true, 7, 7, "there"], JSON.stringify(span));
  assert.ok(Math.abs(span.srcStart! - 6.9) < 0.05 && Math.abs(span.cutSec! - (span.srcStart! - 1.6)) < 1e-6);
  const saved = await run({ phrase: "so we go", occurrence: 2, occurrenceIn: "kept" }, false);
  assert.deepEqual(saved, kept);
  assert.match(tool.description, /occurrence counts copies in the recording/);
});

test("a word cut replies with the copy it picked and can count copies in the cut", async t => {
  const { api, projectId, ctx } = await repeated(t, 4342);
  const tool = TOOLS.find(x => x.name === "vibe_cut_words")!;
  await assert.rejects(tool.handler(api, { projectId, phrase: "so we go", occurrence: 3, occurrenceIn: "kept" }), /2 time\(s\) in the current cut/);
  await assert.rejects(tool.handler(api, { projectId, phrase: "so we go", occurrenceIn: "kept", keep: true }), /recording/);
  const cut = await tool.handler(api, { projectId, phrase: "so we go", occurrence: 2, occurrenceIn: "kept" }) as { span: Picked };
  assert.deepEqual([cut.span.startWord, cut.span.endWord], [8, 10], JSON.stringify(cut.span));
  assert.ok(cut.span.srcStart! > 7.2 && cut.span.srcEnd! < 11);
  assert.ok(Math.abs(cut.span.cutSec! - (cut.span.srcStart! - 1.6)) < 1e-6, JSON.stringify(cut.span));
  const p = (await ctx.store.get(projectId))!;
  assert.ok(p.cutRanges.some(r => !r.kept && r.srcStart > 7.2 && r.srcEnd < 11));
  assert.match(tool.description, /occurrence counts copies in the recording/);
});

test("a batch counts kept copies on the cut before the call, and refuses a copy twice", async t => {
  const { api, projectId, ctx } = await repeated(t, 4343);
  const tool = TOOLS.find(x => x.name === "vibe_cut_batch")!;
  const run = async (cuts: Record<string, unknown>[], dryRun = true) =>
    (await tool.handler(api, { projectId, cuts, dryRun }) as { passed: number; results: (Picked & { removedSec?: number })[] });
  // Both kept copies in one call: the second is still "2", though the first is gone by then.
  const both = await run([
    { phrase: "so we go", occurrence: 1, occurrenceIn: "kept" }, { phrase: "so we go", occurrence: 2, occurrenceIn: "kept" },
    { phrase: "so we go", occurrence: 2 }, { phrase: "so we go" },
  ]);
  assert.deepEqual(both.results.map(r => [r.ok, r.startWord]), [[true, 4], [true, 8], [false, 4], [false, undefined]]);
  assert.match(both.results[2].reason!, /Already cut/);
  assert.match(both.results[3].reason!, /said 3 times/);
  assert.equal(both.passed, 2);
  // Overlapping spans: the second takes only what the first left, and lists only the words it newly removes.
  const overlap = await run([{ srcStart: 2.8, srcEnd: 5.4 }, { srcStart: 5.1, srcEnd: 5.9 }, { srcStart: 2.8, srcEnd: 5.4 }]);
  assert.deepEqual(overlap.results.map(r => [r.ok, r.words]), [[true, "then so"], [true, "we go"], [false, undefined]]);
  assert.ok(Math.abs(overlap.results[0].removedSec! - 2.6) < 0.01 && Math.abs(overlap.results[1].removedSec! - 0.5) < 0.01, JSON.stringify(overlap.results));
  assert.match(overlap.results[2].reason!, /Already cut/);
  assert.equal((await ctx.store.get(projectId))!.cutsPending ?? false, false);
});

test("a batch does not save over a running job or a project that changed while it measured", async t => {
  const { api, projectId, ctx } = await repeated(t, 4344);
  const tool = TOOLS.find(x => x.name === "vibe_cut_batch")!;
  const cuts = [{ phrase: "there" }];
  const before = (await ctx.store.get(projectId))!;
  // While a job runs, a preview still answers and a save is refused.
  let finish = () => {};
  const job = ctx.jobs.start(projectId, "video_op", () => new Promise<void>(resolve => { finish = resolve; }));
  assert.equal((await tool.handler(api, { projectId, cuts }) as { passed: number }).passed, 1);
  await assert.rejects(tool.handler(api, { projectId, cuts, dryRun: false }), /Wait for the current job/);
  finish();
  while (ctx.jobs.list(projectId).some(j => j.id === job.id && (j.status === "running" || j.status === "queued"))) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual((await ctx.store.get(projectId))!.cutRanges, before.cutRanges);
  // The transcript or the cut changes after the route read the project and before it saves.
  const get = ctx.store.get.bind(ctx.store);
  for (const change of [
    (p: typeof before) => { p.words[0] = { ...p.words[0], word: "No" }; },
    (p: typeof before) => { p.cutRanges = p.cutRanges.map(r => r.id === "b" ? { ...r, kept: true } : r); },
  ]) {
    let edits: Promise<unknown> | undefined;
    ctx.store.get = async (id: string) => {
      const p = await get(id);
      edits ??= ctx.store.update(projectId, change);
      return p;
    };
    await assert.rejects(tool.handler(api, { projectId, cuts, dryRun: false }), /cut or transcript changed. Preview the batch again/);
    ctx.store.get = get;
    await edits;
    assert.ok(!(await get(projectId))!.cutsPending);
  }
  // Nothing else changed: the same batch now saves.
  assert.equal((await tool.handler(api, { projectId, cuts, dryRun: false }) as { applied: boolean }).applied, true);
  assert.equal((await get(projectId))!.cutsPending, true);
});

test("tighten and fit save pending cuts when asked, and say when nothing changed", async t => {
  // Three spoken lines as tones: 0.5-2.5, 3.6-5.6 with a pause at 4.4-4.9, and 6.8-8.8.
  const tone = "0.25*sin(2*PI*220*t)*(between(t,0.5,2.5)+between(t,3.6,4.4)+between(t,4.9,5.6)+between(t,6.8,8.8))+0.0005*(random(0)-0.5)";
  const { api, projectId, ctx } = await talk(t, 4345, 9.5, `aevalsrc='${tone}':s=48000:d=9.5`);
  const lines = [[0.5, "Most editors lose 10 hours a week to this mistake."], [3.6, "Basically I think it kind of works, you know, whatever."],
    [6.8, "Try it on your next video today."]] as const;
  await ctx.store.update(projectId, p => {
    p.words = lines.flatMap(([at, text]) => {
      const said = text.split(" ");
      const step = 2 / said.length;
      return said.map((word, i) => ({ word, start: Number((at + i * step).toFixed(3)), end: Number((at + (i + 0.8) * step).toFixed(3)) }));
    });
    p.cutRanges = [
      { id: "r0", srcStart: 0, srcEnd: 0.45, duration: 0.45, kept: false, recStart: 0 },
      { id: "r1", srcStart: 0.45, srcEnd: 8.9, duration: 8.45, kept: true, recStart: 0 },
      { id: "r2", srcStart: 8.9, srcEnd: 9.5, duration: 0.6, kept: false, recStart: 8.45 },
    ];
  });
  type Reply = { applied: boolean; outcome: string; project?: unknown; cutRanges?: unknown; durationSec?: { before: number; after: number }; pausesShortened?: number; drops?: unknown[] };
  const call = (name: string, args: Record<string, unknown>) => TOOLS.find(x => x.name === name)!.handler(api, { projectId, ...args }) as Promise<Reply>;
  const state = async () => (await ctx.store.get(projectId))!;
  const kept = (p: Awaited<ReturnType<typeof state>>) => p.cutRanges.reduce((sum, r) => sum + (r.kept ? r.srcEnd - r.srcStart : 0), 0);
  const reset = () => api.request("POST", `/api/projects/${projectId}/reset-cuts`, {});

  // Tighten saves by default.
  const tight = await call("vibe_tighten_range", { startSec: 3, endSec: 6 });
  assert.deepEqual([tight.applied, tight.outcome], [true, "pending"], JSON.stringify(tight));
  assert.ok(tight.pausesShortened! >= 1);
  assert.ok(tight.project === undefined && tight.cutRanges === undefined);
  let now = await state();
  assert.equal(now.cutsPending, true);
  assert.ok(kept(now) < 8.45 - 0.3, String(kept(now)));
  assert.ok(Math.abs(kept(now) - tight.durationSec!.after) < 0.01);
  // The pause inside the second line is gone; the first line is untouched.
  assert.ok(now.cutRanges.some(r => !r.kept && r.srcStart >= 4.39 && r.srcEnd <= 4.91), JSON.stringify(now.cutRanges));
  assert.ok(now.cutRanges.some(r => r.kept && r.srcStart === 0.45 && r.srcEnd > 2.5));
  // Asked again where nothing is left to tighten, it saves nothing and says so.
  const again = await call("vibe_tighten_range", { startSec: 0.5, endSec: 2.4 });
  assert.deepEqual([again.applied, again.outcome], [false, "unchanged"], JSON.stringify(again));
  await reset();
  assert.ok(!(await state()).cutsPending);

  // Fit previews by default and saves with apply.
  const look = await call("vibe_fit_length", { targetSec: 6.5, keepFirst: 1, keepLast: 1 });
  assert.deepEqual([look.applied, look.outcome], [false, "preview"]);
  assert.ok(look.drops!.length >= 1);
  assert.ok(!(await state()).cutsPending);
  const fit = await call("vibe_fit_length", { targetSec: 6.5, keepFirst: 1, keepLast: 1, apply: true });
  assert.deepEqual([fit.applied, fit.outcome], [true, "pending"], JSON.stringify(fit));
  assert.ok(fit.project === undefined);
  now = await state();
  assert.equal(now.cutsPending, true);
  assert.ok(kept(now) <= 6.6, String(kept(now)));
  // The dropped sentence is the hedge in the middle; the opening and the close stay.
  assert.ok(now.cutRanges.some(r => !r.kept && r.srcStart < 4 && r.srcEnd > 5.2), JSON.stringify(now.cutRanges));
  await reset();
  // A target the cut already meets drops nothing, even with apply.
  const fine = await call("vibe_fit_length", { targetSec: 60, apply: true });
  assert.deepEqual([fine.applied, fine.outcome], [false, "unchanged"], JSON.stringify(fine));
  assert.ok(!(await state()).cutsPending);
});
