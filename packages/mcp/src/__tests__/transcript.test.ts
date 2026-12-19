import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import { z } from "zod";
import type { VibeApi } from "../client.js";
import { TOOLS } from "../tools.js";

const read = TOOLS.find(t => t.name === "vibe_get_transcript")!;
const fix = TOOLS.find(t => t.name === "vibe_fix_transcript")!;

test("filtered transcript edits use the original source index", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-words-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home, userHome: home }), 4322);
  const app = createApp(ctx);
  const api: VibeApi = {
    async request<T>(method: string, url: string, body?: unknown): Promise<T> {
      const res = await app.request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  };
  const sourceVideoPath = path.join(home, "source.wav");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=d=3", sourceVideoPath]);
  const { id: projectId } = await ctx.store.create({ name: "Talk", sourceVideoPath });
  await ctx.store.update(projectId, p => {
    p.words = ["intro", "start", "main"].map((word, i) => ({ word, start: i, end: i + 0.7 }));
    p.cutRanges = [{ id: "r", srcStart: 1, srcEnd: 3, duration: 2, kept: true, recStart: 0 }];
  });
  const { words } = await read.handler(api, { format: "words", projectId, startSec: 1 }) as { words: { word: string; sourceIndex: number }[] };
  assert.equal(words.length, 1);
  assert.equal(words[0].sourceIndex, 2);
  await fix.handler(api, { projectId, replacements: [{ index: words[0].sourceIndex, replace: "end" }] });
  const saved = (await ctx.store.get(projectId))!;
  assert.deepEqual(saved.words.map(w => w.word), ["intro", "start", "end"]);
  for (const bad of [{ find: "intro" }, { op: "insert", index: 2, text: "late", startSec: 3, endSec: 4 }]) {
    await assert.rejects(fix.handler(api, { projectId, replacements: [{ index: 0, replace: "changed" }, bad] }));
    assert.deepEqual(await ctx.store.get(projectId), saved);
  }
});

test("dismiss a verified transcript issue for one word in subsequent QA checks", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-dismiss-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePaths({ home, userHome: home });
  const ctx = createContext(paths, 4337);
  const app = createApp(ctx);
  const api: VibeApi = {
    async request<T>(method: string, url: string, body?: unknown): Promise<T> {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  };
  const { id: projectId } = await ctx.store.create({ name: "Talk", sourceVideoPath: path.join(paths.repoRoot, "assets/field-notes.mp4") });
  await ctx.store.update(projectId, p => {
    p.words = [{ word: "Ready", start: 0.2, end: 0.4, confidence: 0.4 },
      { word: "now.", start: 0.6, end: 0.9, confidence: 0.35 }];
  });
  const check = async () => (await TOOLS.find(t => t.name === "vibe_check_transcript")!.handler(api, { projectId }) as { count: number }).count;
  assert.equal(await check(), 2);
  const schema = z.strictObject(fix.inputSchema);
  const dismiss = { index: 0, op: "dismiss", kind: "low_confidence", reason: "Confirmed in audio." };
  await fix.handler(api, schema.parse({ projectId, replacements: [dismiss] }));
  assert.equal(await check(), 1);
  assert.equal((await ctx.store.get(projectId))!.words[0].confidence, 0.4);
  await fix.handler(api, { projectId, replacements: [{ index: 1, replace: "now!" }] });
  assert.equal(await check(), 0);
});

test("find with no replacement is rejected by the tool schema", () => {
  const schema = z.object(fix.inputSchema);
  assert.equal(schema.safeParse({ projectId: "p", replacements: [{ find: "no" }] }).success, false);
  assert.equal(schema.safeParse({ projectId: "p", replacements: [{ find: "no", replace: "" }] }).success, true);
});
