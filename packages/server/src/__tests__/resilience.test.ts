import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { startServer } from "../server.js";
import { createApp, createContext } from "../app.js";
import { mimeOf } from "../media.js";
import mediaExtensions from "../media-extensions.json" with { type: "json" };
import { resolvePaths } from "../paths.js";

function fixture(t: TestContext, mockEngine = false) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-resilience-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const paths = resolvePaths({ home, userHome: home, ...(mockEngine ? { repoRoot: home } : {}) });
  const ctx = createContext(paths);
  const app = createApp(ctx);
  const sourceVideoPath = path.join(home, "clip.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1",
    "-f", "lavfi", "-i", "sine=d=1", "-c:v", "libx264", "-c:a", "aac", sourceVideoPath]);
  return { ...ctx, home, app, sourceVideoPath, create: () => ctx.store.create({ name: "Clip", sourceVideoPath }) };
}

test("abandoning QA stops its engine while it is still decoding", async (t) => {
  const { home, paths, app, create } = fixture(t, true);
  const p = await create();
  mkdirSync(paths.engineDir);
  writeFileSync(path.join(paths.engineDir, "__init__.py"), "");
  writeFileSync(path.join(paths.engineDir, "qa_checks.py"), 'import time\nopen("started","w").close()\ntime.sleep(10)\nprint(\'{"notes":[]}\')');
  const ctrl = new AbortController();
  const request = app.request(`/api/projects/${p.id}/qa`, { method: "POST", signal: ctrl.signal });
  for (let i = 0; i < 200 && !existsSync(path.join(home, "started")); i++) await delay(25);
  ctrl.abort();
  assert.ok(existsSync(path.join(home, "started")));
  assert.match(await (await request).text(), /cancelled/);
});

test("a duplicate write returns the running id before it can change settings", async (t) => {
  const { jobs, create, app, store } = fixture(t);
  const p = await create();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const first = jobs.start(p.id, "first_cut", () => hold);
  const read = jobs.start(p.id, "analysis", () => hold);
  assert.equal(jobs.activeWrite(p.id, "analysis"), undefined);
  const response = await app.request(`/api/projects/${p.id}/first-cut`, {
    method: "POST", body: JSON.stringify({ config: { targetLufs: -14 } }),
  });
  release();
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { jobId: string }).jobId, first.id);
  assert.equal((await store.get(p.id))?.config.targetLufs, -16);
  await Promise.all([jobs.wait(first.id), jobs.wait(read.id)]);
  assert.equal(jobs.activeWrite(p.id, "first_cut"), undefined);
});

test("a phone display matrix sets the imported dimensions and Main mix", async (t) => {
  const { home, store, sourceVideoPath, app } = fixture(t);
  for (const angle of [90, 270]) {
    const rotated = path.join(home, `portrait-${angle}.mp4`);
    const modern = execFileSync("ffmpeg", ["-hide_banner", "-h", "full"], { maxBuffer: 8_000_000 }).includes("-display_rotation");
    const input = modern ? ["-display_rotation", String(angle), "-i", sourceVideoPath]
      : ["-i", sourceVideoPath, "-metadata:s:v:0", `rotate=${angle}`];
    execFileSync("ffmpeg", ["-v", "error", ...input, "-c", "copy", rotated]);
    const p = await store.create({ name: "Phone", sourceVideoPath: rotated });
    const res = await app.request(`/api/projects/${p.id}/mixes`);
    const { mixes } = await res.json() as { mixes: { aspect: string }[] };
    assert.equal(mixes[0].aspect, "9:16");
    assert.deepEqual([p.sourceWidth, p.sourceHeight], [90, 160]);
  }
});

test("a truncated project recovers the previous save, or reports both files damaged", async (t) => {
  const { store, create, paths } = fixture(t);
  const p = await create();
  await store.update(p.id, (state) => { state.name = "Previous"; });
  await store.update(p.id, (state) => { state.name = "Latest"; });
  const file = path.join(store.dir(p.id), "project.json");
  writeFileSync(file, '{"id":');
  const reopened = createContext(paths);
  const app = createApp(reopened);
  const url = `/api/projects/${p.id}`;
  const data = await (await app.request(url)).json() as { project: typeof p; warning: string };
  assert.equal(data.project.name, "Previous");
  assert.equal(data.project.schemaVersion, 1);
  assert.match(data.warning, /loaded from/);
  await reopened.store.update(p.id, (state) => { state.name = "Recovered"; });
  assert.equal(reopened.store.damage.size, 0);
  writeFileSync(file, "{");
  writeFileSync(file + ".bak", "{");
  assert.equal((await app.request(url)).status, 409);
  const list = await (await app.request("/api/projects")).json() as { projectWarnings: Record<string, string> };
  assert.match(list.projectWarnings[p.id], /damaged/);
});

test("replacing the source blocks stale work but preserves playback until a fresh cut succeeds", async (t) => {
  const { app, store, create, sourceVideoPath, jobs } = fixture(t);
  const p = await create();
  const url = `/api/projects/${p.id}`;
  const { version } = await store.addVersion(p.id, { filePath: sourceVideoPath, stage: "raw", title: "Original" });
  assert.equal((await app.request(url + "/waveform")).status, 200);
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=90x160:r=30:d=2",
    "-f", "lavfi", "-i", "aevalsrc='0.25*sin(2*PI*330*t)*between(t,0.4,1.5)':s=48000:d=2", "-c:v", "libx264", "-c:a", "aac", sourceVideoPath]);
  assert.equal((await (await app.request(url)).json() as { sourceChanged: boolean }).sourceChanged, true);
  assert.equal((await app.request(url + "/waveform")).status, 409);
  assert.equal((await app.request(url + "/audit-joins", { method: "POST" })).status, 409);
  assert.equal((await app.request(version.videoUrl)).status, 200);
  const old = process.env.VIBE_EDIT_TRANSCRIBER;
  process.env.VIBE_EDIT_TRANSCRIBER = "none";
  t.after(() => { if (old === undefined) delete process.env.VIBE_EDIT_TRANSCRIBER; else process.env.VIBE_EDIT_TRANSCRIBER = old; });
  const res = await app.request(url + "/first-cut", { method: "POST" });
  const job = await jobs.wait((await res.json() as { job: { id: string } }).job.id);
  assert.equal(job.status, "succeeded", job.error);
  assert.equal((await store.get(p.id))?.sourceWidth, 90);
  const wave = await app.request(url + "/waveform");
  assert.equal((await wave.json() as { durationSec: number }).durationSec, 2);
});

test("render validators revalidate and guard range requests", async (t) => {
  const { create, app, sourceVideoPath, store } = fixture(t);
  const p = await create();
  const { version } = await store.addVersion(p.id, { filePath: sourceVideoPath, stage: "raw", title: "Original" });
  const get = (headers: Record<string, string>) => app.request(version.videoUrl, { headers });
  const first = await get({});
  const tag = `"${version.sha256}"`;
  assert.equal(first.headers.get("etag"), tag);
  assert.match(first.headers.get("cache-control")!, /immutable/);
  const size = (await first.arrayBuffer()).byteLength;
  const hit = await get({ "if-none-match": `"old", W/${tag}`, range: "bytes=0-5" });
  assert.equal(hit.status, 304);
  assert.equal(hit.body, null);
  const part = await get({ range: "bytes=0-5", "if-range": tag });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 6);
  const stale = await get({ range: "bytes=0-5", "if-range": "W/" + tag });
  assert.equal(stale.status, 200);
  assert.equal((await stale.arrayBuffer()).byteLength, size);
  const source = await app.request(p.sourceVideoUrl);
  assert.doesNotMatch(source.headers.get("cache-control")!, /immutable/);
  await source.arrayBuffer();
});

test("socket summaries omit words and a log burst keeps the final state", async (t) => {
  const { paths, create } = fixture(t);
  const p = await create();
  const server = await startServer({ paths, port: 0, announce: false });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?summary=1`);
  try {
    const frames: string[] = [];
    ws.on("message", (data) => frames.push(data.toString()));
    await new Promise((resolve) => ws.once("open", resolve));
    const project = await server.ctx.store.update(p.id, (state) => {
      state.sourceDurationSec = 1000;
      state.words = Array.from({ length: 1000 }, (_, i) => ({ word: "sample", start: i, end: i + 1 }));
    });
    const job = server.ctx.jobs.start(p.id, "analysis", async (ctx) => {
      for (let i = 0; i < 400; i++) ctx.log("Reading frame " + i);
    });
    const done = await server.ctx.jobs.wait(job.id);
    for (let i = 0; i < 100 && !frames.some((s) => s.includes("succeeded")); i++) await delay(10);
    const summary = frames.find((s) => s.includes("project:summary"))!;
    assert.equal(JSON.parse(summary).wordCount, 1000);
    assert.ok(!summary.includes("sample"));
    const jobs = frames.filter((s) => s.includes("job:update"));
    assert.ok(jobs.length <= 3);
    const end = jobs.at(-1)!;
    assert.equal(JSON.parse(end).job.status, "succeeded");
    assert.equal(JSON.parse(end).job.logs.length, 6);
    assert.equal(done.logs.length, 400);
    const bytes = (type: string, fields: object) => Buffer.byteLength(JSON.stringify({ type, ...fields }));
    t.diagnostic(`project bytes ${bytes("project:update", { project })} -> ${Buffer.byteLength(summary)}, job bytes ${bytes("job:update", { job: done })} -> ${Buffer.byteLength(end)}`);
  } finally {
    ws.close();
    await server.close();
  }
});

test("a hand trim snaps both neighbors to the same frame and protects kept speech", async (t) => {
  const { create, store, app } = fixture(t);
  const p = await create();
  await store.update(p.id, (state) => {
    state.cutRanges = [
      { id: "a", srcStart: 0, srcEnd: 0.4, recStart: 0, duration: 0.4, kept: false, reason: "silence" },
      { id: "b", srcStart: 0.4, srcEnd: 1, recStart: 0, duration: 0.6, kept: true, reason: "speech" },
    ];
  });
  const res = await app.request(`/api/projects/${p.id}/cuts/b`, { method: "PATCH", body: '{"srcStart":0.515}' });
  assert.equal(res.status, 200);
  const [a, b] = (await store.get(p.id))!.cutRanges;
  assert.equal(b.srcStart, 12 / 25);
  assert.equal(a.srcEnd, b.srcStart);
});

test("only typed missing resources produce a 404", async (t) => {
  const { app, create, store } = fixture(t);
  const p = await create();
  const missing = await app.request(`/api/projects/${p.id}/cuts/nope`, { method: "PATCH", body: '{"kept":true}' });
  assert.equal(missing.status, 404);
  t.mock.method(store, "get", () => { throw new Error("Decoder not found. Check the installation."); });
  assert.equal((await app.request(`/api/projects/${p.id}`)).status, 400);
});

test("waveform windows share cached peaks and preserve the default shape", async (t) => {
  const { app, create, store } = fixture(t);
  const p = await create();
  const url = `/api/projects/${p.id}/waveform`;
  const writes = t.mock.method(store, "writeSide");
  const full = await (await app.request(url)).json() as { peaks: number[] };
  assert.equal(full.peaks.length, 1000);
  assert.ok(!("from" in full));
  const window = await (await app.request(url + "?from=0.2&to=0.4&points=20")).json() as { peaks: number[] };
  assert.equal(window.peaks.length, 20);
  assert.ok(window.peaks.some((peak) => peak > 0));
  assert.equal(writes.mock.callCount(), 1);
  for (const query of ["from=1&to=0", "points=10001", "from=-1", "to=2"]) {
    assert.equal((await app.request(url + "?" + query)).status, 400);
  }
});

test("deleting a project removes only its own unchanged upload", async (t) => {
  const { app, create, sourceVideoPath, store } = fixture(t);
  const original = await create();
  await store.delete(original.id);
  assert.ok(existsSync(sourceVideoPath));
  const { readFileSync } = await import("node:fs");
  const bytes = readFileSync(sourceVideoPath);
  const upload = async () => {
    const res = await app.request("/api/projects/upload", {
      method: "POST", body: bytes,
      headers: { "content-type": "application/octet-stream", "x-vibe-upload": encodeURIComponent(JSON.stringify({
        filename: "clip.mp4", name: "Upload", size: bytes.length,
      })) },
    });
    assert.equal(res.status, 201);
    return (await res.json() as { project: typeof original }).project;
  };
  const p = await upload();
  await store.delete(p.id);
  assert.ok(!existsSync(p.sourceVideoPath));
  const shared = await upload();
  await store.create({ name: "Reference", sourceVideoPath: shared.sourceVideoPath });
  await store.delete(shared.id);
  assert.ok(existsSync(shared.sourceVideoPath));
});

test("every accepted desktop and upload extension has a media type", () => {
  for (const ext of mediaExtensions) assert.notEqual(mimeOf("file." + ext), "application/octet-stream", ext);
});

test("only distinct preview mixes may render concurrently", async (t) => {
  const { jobs } = fixture(t);
  const preview = jobs.start("p", "render_plan", async () => {}, "main");
  assert.equal(jobs.activeWrite("p", "render_plan", "other"), undefined);
  assert.equal(jobs.activeWrite("p", "render_plan", "main")?.id, preview.id);
  assert.equal(jobs.activeWrite("p", "render_plan")?.id, preview.id);
  await jobs.wait(preview.id);
});
