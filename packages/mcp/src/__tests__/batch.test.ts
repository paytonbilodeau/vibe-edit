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
async function talk(t: { after(fn: () => void): void }, port: number, seconds: number) {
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
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", `sine=d=${seconds}`, sourceVideoPath]);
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
