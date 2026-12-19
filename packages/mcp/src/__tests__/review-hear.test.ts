import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import { z } from "zod";
import type { VibeApi } from "../client.js";
import { toolContent } from "../media.js";
import { TOOLS } from "../tools.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

const RATE = 48000;
/** Every second of the recording has its own tone: second n sounds at 300 + 100 n Hz. */
const TONE = "sin(2*PI*(300+100*floor(t))*t)*0.4";
const toneOf = (second: number) => 300 + 100 * second;

function samples(file: string): Float64Array {
  const wav = readFileSync(file);
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.deepEqual([wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)], [1, RATE, 16]);
  const at = wav.indexOf("data") + 8;
  const out = new Float64Array((wav.length - at) >> 1);
  for (let i = 0; i < out.length; i++) out[i] = wav.readInt16LE(at + 2 * i) / 32768;
  return out;
}

/** Amplitude of one tone in a stretch of samples. */
function level(x: Float64Array, from: number, to: number, hz: number): number {
  let re = 0, im = 0;
  for (let i = from; i < to; i++) {
    re += x[i] * Math.cos((2 * Math.PI * hz * i) / RATE);
    im -= x[i] * Math.sin((2 * Math.PI * hz * i) / RATE);
  }
  return (2 * Math.hypot(re, im)) / (to - from);
}

test("vibe_hear plays the unrendered cut on the clock vibe_map_time uses", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-hear-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home, userHome: home }), 4341);
  const app = createApp(ctx);
  const api: VibeApi = {
    async connection() { return { home, url: "local", version: "1", source: "env" }; },
    async request<T>(method: string, url: string, body?: unknown): Promise<T> {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  };
  const sourceVideoPath = path.join(home, "talk.mp4");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=8",
    "-f", "lavfi", "-i", `aevalsrc=${TONE}|${TONE}:d=8:s=${RATE}`, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "192k", sourceVideoPath]);
  const { id: projectId } = await ctx.store.create({ name: "Talk", sourceVideoPath });
  const whole = { id: "r0000", srcStart: 0, srcEnd: 8, recStart: 0, duration: 8, kept: true, reason: "speech" as const };
  await ctx.store.addVersion(projectId, { stage: "first_cut", filePath: sourceVideoPath, title: "First cut", cut: { words: [], cutRanges: [whole], takeGroups: [] } });
  async function call(name: string, fields: Record<string, unknown>) {
    const tool = TOOLS.find(x => x.name === name)!;
    return await tool.handler(api, z.strictObject(tool.inputSchema).parse({ projectId, ...fields })) as Record<string, unknown>;
  }
  type Clip = { outputPath: string; clock: string; cutsPending?: boolean; warning?: string; note?: string; durationSec: number; cutDurationSec: number;
    joins: Array<{ offsetSec: number; cutSec: number; srcOutSec: number; srcInSec: number; removedSec: number }> };

  // Nothing is pending yet: the clip is the rendered version, and the reply says so.
  const plain = await call("vibe_hear", { source: "pending", atSec: 2, windowSec: 2 }) as unknown as Clip;
  assert.equal(plain.clock, "rendered");
  assert.match(plain.warning ?? "", /No pending edits.*rendered version v1/);
  assert.ok(existsSync(plain.outputPath));

  // Remove seconds 2 to 3.5 and 5 to 5.5. Nothing is rendered.
  await call("vibe_cut_span", { srcStart: 2, srcEnd: 3.5, kept: false });
  await call("vibe_cut_span", { srcStart: 5, srcEnd: 5.5, kept: false });
  assert.equal((await ctx.store.get(projectId))!.versions.length, 1);
  const mapped = await call("vibe_map_time", { sourceSec: 3.5 });
  assert.deepEqual([mapped.cutSec, mapped.cutsPending], [2, true]);
  assert.match(String(mapped.note), /vibe_hear.*source.*pending/);

  const clip = await call("vibe_hear", { source: "pending", atSec: mapped.cutSec, windowSec: 2 }) as unknown as Clip;
  assert.equal(clip.clock, "pending");
  assert.equal(clip.cutsPending, true);
  assert.equal(clip.durationSec, 2);
  assert.equal(clip.cutDurationSec, 6);
  assert.deepEqual(clip.joins, [{ offsetSec: 1, cutSec: 2, srcOutSec: 2, srcInSec: 3.5, removedSec: 1.5 }]);
  assert.ok(clip.outputPath.startsWith(path.join(ctx.store.dir(projectId), "exports") + path.sep));
  const x = samples(clip.outputPath);
  assert.ok(Math.abs(x.length - 2 * RATE) <= 1);
  const join = Math.round(clip.joins[0].offsetSec * RATE);
  // Second 1 plays up to the join and second 3 after it. None of second 2, which was removed whole.
  assert.ok(level(x, join - 4800, join - 480, toneOf(1)) > 0.3);
  assert.ok(level(x, join + 480, join + 4800, toneOf(3)) > 0.3);
  assert.ok(level(x, join + 480, join + 4800, toneOf(1)) < 0.03);
  assert.ok(level(x, 0, x.length, toneOf(2)) < 0.01);

  // A span over both joins, and the two ends of the cut.
  const both = await call("vibe_hear", { source: "pending", startSec: 1.5, endSec: 4.5 }) as unknown as Clip;
  assert.deepEqual(both.joins.map(j => [j.offsetSec, j.srcOutSec, j.srcInSec]), [[0.5, 2, 3.5], [2, 5, 5.5]]);
  const start = await call("vibe_hear", { source: "pending", atSec: 0, windowSec: 1 }) as unknown as Clip;
  assert.deepEqual([start.durationSec, start.joins.length], [0.5, 0]);
  const end = await call("vibe_hear", { source: "pending", atSec: 6, windowSec: 1 }) as unknown as Clip;
  assert.equal(end.durationSec, 0.5);
  assert.ok(level(samples(end.outputPath), 0, RATE / 4, toneOf(7)) > 0.3);

  // Times past the unrendered cut are refused with the length to use.
  await assert.rejects(call("vibe_hear", { source: "pending", atSec: 6.5 }), /past the end.*6 seconds/);
  await assert.rejects(call("vibe_hear", { source: "pending", startSec: 5, endSec: 7 }), /past the end.*between 0 and 6 seconds/);
  await assert.rejects(call("vibe_hear", { source: "pending", startSec: 0, endSec: 6, versionId: "v1" }), /versionId/);

  // The default is unchanged: the rendered version, with the note about the two clocks.
  const rendered = await call("vibe_hear", { atSec: 2, windowSec: 2 }) as unknown as Clip;
  assert.match(rendered.note ?? "", /pending.*rendered version v1.*vibe_apply_cut_feedback.*source.*pending/);
  assert.ok(level(samples(rendered.outputPath), RATE + 480, RATE + 4800, toneOf(2)) > 0.3);

  const saved = await call("vibe_join_strip", {});
  assert.deepEqual([saved.shown, saved.outputPath], [0, null]);
  const strip = await call("vibe_join_strip", { source: "pending", order: "time", count: 12 });
  assert.deepEqual([strip.clock, strip.shown], ["pending", 2]);
  assert.deepEqual((strip.rows as Clip["joins"]).map(j => j.cutSec), [2, 3.5]);
  assert.equal((await toolContent(api, "vibe_join_strip", { projectId }, strip))[1]?.type, "image");
  await assert.rejects(call("vibe_join_strip", { count: 13 }));

  // Clients that take audio get the pending clip attached.
  const args = { projectId, source: "pending", atSec: 2, windowSec: 2, includeAudio: true };
  const blocks = await toolContent(api, "vibe_hear", args, clip);
  assert.equal(blocks[1]?.type, "audio");
});

test("version diff separates a removed phrase from a restored pause and tracks pending edits", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-diff-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home, userHome: home }), 4341);
  const app = createApp(ctx);
  const sourceVideoPath = path.join(home, "talk.mp4");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=4", sourceVideoPath]);
  const { id } = await ctx.store.create({ name: "Talk", sourceVideoPath });
  // The midpoint of "Still" is removed, but 150 ms stays audible in both cuts.
  const words = [{ word: "Still", start: 0.85, end: 1.18 }, { word: "Try", start: 1.1, end: 1.3 }, { word: "again", start: 1.4, end: 1.9 }];
  const ranges = (drop: number) => [0, 1, 2, 3].map(i => ({
    id: "r" + i, srcStart: i, srcEnd: i + 1, duration: 1, kept: drop !== i, recStart: i > drop ? i - 1 : i,
  }));
  for (const selectedIndex of [0, 1]) {
    await ctx.store.addVersion(id, { stage: "first_cut", title: "Cut", filePath: sourceVideoPath,
      cut: { words, cutRanges: ranges(2 - selectedIndex), takeGroups: [{ id: "line", selectedIndex, takes: [] }] } });
  }
  const tool = TOOLS.find(x => x.name === "vibe_version_diff")!;
  const diff = async (fields = {}) => tool.handler({
    async request<T>(method: string, url: string, body?: unknown) {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  }, z.strictObject(tool.inputSchema).parse({ projectId: id, ...fields })) as Promise<Record<string, unknown>>;
  const result = await diff();
  assert.deepEqual([result.from, result.to, result.removedSec, result.restoredSec], ["v1", "v2", 1, 1]);
  assert.deepEqual(result.removed, [{ srcStart: 1, srcEnd: 2, text: "Try again" }]);
  assert.deepEqual(result.restored, [{ srcStart: 2, srcEnd: 3, text: "" }]);
  assert.deepEqual(result.takes, [{ id: "line", from: 0, to: 1 }]);
  const same = await diff({ from: "v1", to: "v1" });
  assert.deepEqual([same.removed, same.restored, same.takes], [[], [], []]);
  await ctx.store.update(id, p => { p.cutRanges = ranges(2); p.cutsPending = true; });
  const pending = await diff();
  assert.deepEqual([pending.from, pending.to, pending.restored], ["v2", "pending", result.removed]);
  assert.deepEqual(await diff({ from: "v1", to: "v2" }), result);
  await assert.rejects(diff({ from: "../invalid" }), /version/);
});
