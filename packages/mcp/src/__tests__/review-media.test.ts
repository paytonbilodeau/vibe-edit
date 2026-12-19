import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { toolContent } from "../media.js";
import { createMcpServer } from "../index.js";
import { z } from "zod";
import type { VibeApi } from "../client.js";
import { TOOLS } from "../tools.js";

test("review tools use the latest mix render and its own clock", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-inspect-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home, userHome: home }), 4336);
  const app = createApp(ctx);
  const api: VibeApi = {
    async connection() { return { home, url: "local", version: "1", source: "env" }; },
    async request<T>(method: string, url: string, body?: unknown): Promise<T> {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  };
  const sourceVideoPath = path.join(home, "source.mp4");
  const render = path.join(home, "portrait.mp4");
  for (const [file, size, seconds] of [[sourceVideoPath, "320x180", "1"], [render, "180x320", "2"]]) {
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=30:d=${seconds}`,
      "-f", "lavfi", "-i", "sine=d=" + seconds, "-c:v", "libx264", "-c:a", "aac", file]);
  }
  const { id: projectId } = await ctx.store.create({ name: "Talk", sourceVideoPath });
  await ctx.store.addVersion(projectId, { stage: "first_cut", filePath: sourceVideoPath, title: "Cut" });
  await ctx.store.update(projectId, p => {
    p.mixes = [{ id: "short", name: "Portrait", aspect: "9:16", width: 180, height: 320, reframe: "center",
      plan: { edits: [] }, createdAt: p.createdAt, updatedAt: p.updatedAt,
      lastRender: { path: render, url: "portrait.mp4", renderedAt: p.updatedAt, mode: "preview", edits: 0 } }];
  });
  async function call(name: string, fields: Record<string, unknown>) {
    const tool = TOOLS.find(x => x.name === name)!;
    return await tool.handler(api, z.strictObject(tool.inputSchema).parse({ projectId, ...fields })) as Record<string, unknown>;
  }
  const frame = await call("vibe_extract_frame", { mixId: "short", atSec: 1.4 });
  assert.deepEqual([frame.width, frame.height], [180, 320]);
  const sheet = await call("vibe_contact_sheet", { mixId: "short", startSec: 1.25, count: 2 });
  assert.deepEqual(sheet.timestamps, [1.25, 1.94]);
  const sound = await call("vibe_sound_picture", { mixId: "short", atSec: 1.5, count: 2 });
  assert.equal(sound.windowEnd, 2);
  assert.equal((await call("vibe_extract_frame", { versionId: "v1", atSec: 0 })).width, 320);
  await assert.rejects(call("vibe_extract_frame", { mixId: "short", versionId: "v1", atSec: 0 }), /either|both/i);
  await assert.rejects(call("vibe_extract_frame", { mixId: "short", atSec: 3 }), /past the end/);
  await assert.rejects(call("vibe_extract_frame", { mixId: "unknown", atSec: 0 }), /mix/i);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([createMcpServer(api).connect(a), client.connect(b)]);
  t.after(() => client.close());
  for (const [name, options] of [
    ["vibe_contact_sheet", { count: 6, columns: 6, includeBase64: true }],
    ["vibe_extract_frame", { atSec: 0, fullSize: true }],
    ["vibe_sound_picture", { atSec: 0.5 }],
  ] as const) {
    const response = await client.callTool({ name: "vibe_read", arguments: { name, arguments: { projectId, ...options } } });
    const [facts, image] = response.content as Array<{ type: string; text: string; data: string }>;
    assert.equal(image?.type, "image", facts.text);
    assert.ok(!("base64" in JSON.parse(facts.text)));
    const size = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", "-"],
      { input: Buffer.from(image.data, "base64") }).toString().trim().split(",").map(Number);
    assert.ok(size.every(n => n > 0 && n <= 1024));
    if (name === "vibe_contact_sheet") assert.equal(Math.max(...size), 1024);
    const off = await client.callTool({ name, arguments: { projectId, ...options, includeImage: false } });
    assert.equal((off.content as unknown[]).length, 1);
    assert.ok(!off.isError);
  }
  const assets = path.join(ctx.store.dir(projectId), "assets");
  mkdirSync(assets, { recursive: true });
  const capture = path.join(assets, "capture.png");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180", "-frames:v", "1", capture]);
  const asset = { kind: "image", path: capture };
  const job = { status: "succeeded", projectId, result: { asset } };
  const blocks = await toolContent(api, "vibe_job", { action: "wait" }, { job });
  assert.equal(blocks[1]?.type, "image");
  const layout = { ...job, result: { contactSheetPath: sheet.outputPath } };
  assert.equal((await toolContent(api, "vibe_job", { action: "status" }, { job: layout }))[1]?.type, "image");
  assert.equal((await toolContent(api, "vibe_job", { action: "wait", includeImage: false }, { job })).length, 1);
  assert.equal((await toolContent(api, "vibe_asset_download", { projectId, fullSize: true }, { asset }))[1]?.type, "image");
  assert.equal((await toolContent(api, "vibe_brand_icon", { projectId }, { asset }))[1]?.type, "image");
  assert.equal((await toolContent(api, "vibe_brand_icon", { projectId: "other" }, { asset })).length, 1);
  await ctx.store.update(projectId, p => { delete p.mixes![0].lastRender; });
  await assert.rejects(call("vibe_extract_frame", { mixId: "short", atSec: 0 }), /render/i);
  const params = { position: "middle", offsetY: 0.15, firstCueAtZero: true };
  await call("vibe_edit_add", { mixId: "short", edits: [{ kind: "captions", srcStart: 0, params }] });
  assert.deepEqual((await ctx.store.get(projectId))!.mixes![0].plan.edits[0].params, params);
});
