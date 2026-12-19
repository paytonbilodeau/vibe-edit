import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp, createContext, outputWords, resolvePaths } from "@vibe-edit/server";
import type { VibeApi } from "../client.js";
import { TOOLS } from "../tools.js";

const read = TOOLS.find(t => t.name === "vibe_get_transcript")!;

test("the transcript read keeps a word whose midpoint a trim removed when 80 ms of it is heard", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-join-words-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home, userHome: home }), 4323);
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
  const { id: projectId } = await ctx.store.create({ name: "Join", sourceVideoPath });
  await ctx.store.update(projectId, p => {
    p.words = [
      { word: "gone", start: 0.1, end: 1.05 },
      { word: "hello", start: 0.6, end: 1.2 },
      { word: "world", start: 1.3, end: 1.7 },
    ];
    p.cutRanges = [
      { id: "a", srcStart: 0, srcEnd: 1, duration: 1, kept: false, recStart: 0 },
      { id: "b", srcStart: 1, srcEnd: 3, duration: 2, kept: true, recStart: 0 },
    ];
  });
  const { words } = await read.handler(api, { format: "words", projectId }) as { words: { word: string; sourceIndex: number; start: number }[] };
  assert.deepEqual(words.map(w => w.word), ["hello", "world"]);
  assert.equal(words[0].sourceIndex, 1);
  assert.equal(words[0].start, 0);
  const server = outputWords((await ctx.store.get(projectId))!);
  assert.deepEqual(server.map(w => w.word), words.map(w => w.word));
});
