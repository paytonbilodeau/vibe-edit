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
    applied: boolean; passed: number; results: { words: string; removedSec: number; join: { atSec: number }; reason: string; suggestedEdgeSec: number }[];
  }>;
  const preview = await call();
  assert.equal(preview.applied, false);
  assert.equal(preview.passed, 2, JSON.stringify(preview));
  assert.equal(preview.results[0].words, "two");
  assert.equal(preview.results[1].suggestedEdgeSec, 6);
  assert.equal(preview.results[3].suggestedEdgeSec, 6);
  assert.match(JSON.stringify(preview.results[0].join), /"lastWord":"one","nextWord":"three"/);
  const hundred = await tool.handler(api, { projectId, cuts: Array(100).fill({ startWord: 50 }), dryRun: false }) as {
    failed: number; applied: boolean;
  };
  assert.equal(hundred.failed, 100);
  assert.equal(hundred.applied, false);
  assert.equal(preview.results[2].words, "four");
  assert.ok(preview.results[2].join.atSec < 3);
  assert.equal(preview.results[2].removedSec, 1);
  for (const i of [1, 3, 4]) {
    assert.ok(preview.results[i].reason);
    assert.ok(Number.isFinite(preview.results[i].suggestedEdgeSec));
  }
  assert.deepEqual(await ctx.store.get(projectId), before);
  await assert.rejects(tool.handler(api, { projectId, cuts: Array(101).fill({ startWord: 0 }) }));
  const saved = await call(false);
  assert.equal(saved.applied, true);
  assert.deepEqual(saved.results, preview.results);
  assert.equal((await ctx.store.get(projectId))?.cutsPending, true);
  await api.request("POST", `/api/projects/${projectId}/reset-cuts`, {});
  assert.deepEqual((await ctx.store.get(projectId))?.cutRanges, before.cutRanges);
});
