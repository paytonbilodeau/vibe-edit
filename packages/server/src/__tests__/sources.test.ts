import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { Asset, JobStatus, ProjectState } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { resolvePaths, type Paths } from "../paths.js";
import { startWatchService, stopWatchService, watchServiceFor } from "../watch-sources.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let clip: string;
let still: string;
let wav: string;
let server: http.Server;
let base: string;
let projectId: string;

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, r.stderr?.toString());
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const req = (p: string, init?: RequestInit) => app.request(p, init);
const send = (method: string, p: string, body?: unknown) =>
  req(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

async function runJob(p: string, body: unknown): Promise<JobStatus> {
  const res = await send("POST", p, body);
  assert.equal(res.status, 202, await res.clone().text());
  const { job } = await json<{ job: JobStatus }>(res);
  return ctx.jobs.wait(job.id, 60_000);
}

async function project(id = projectId): Promise<ProjectState> {
  return (await json<{ project: ProjectState }>(await req(`/api/projects/${id}`))).project;
}

async function until(fn: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail("condition not met in time");
}

function script(name: string, body: string): string {
  const file = path.join(tmp, name);
  writeFileSync(file, `#!/usr/bin/env python3\n${body}`);
  chmodSync(file, 0o755);
  return file;
}

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-sources-server-test-"));
  paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  ctx = createContext(paths, 0);
  app = createApp(ctx);
  clip = path.join(tmp, "talk.mp4");
  still = path.join(tmp, "still.png");
  wav = path.join(tmp, "tone.wav");
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=f=330:sample_rate=48000:d=4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
  ffmpeg(["-f", "lavfi", "-i", "color=c=0x336699:s=96x64", "-frames:v", "1", still]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=200:sample_rate=48000:d=1", wav]);

  const clipBytes = readFileSync(clip);
  const pngBytes = readFileSync(still);
  server = http.createServer((rq, rs) => {
    const u = new URL(rq.url ?? "/", "http://x");
    if (u.pathname === "/talk.mp4") {
      rs.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": clipBytes.length });
      rs.end(clipBytes);
    } else if (u.pathname === "/photo.png" || u.pathname === "/thumb.png") {
      rs.writeHead(200, { "Content-Type": "image/png", "Content-Length": pngBytes.length });
      rs.end(pngBytes);
    } else if (u.pathname === "/page") {
      rs.writeHead(200, { "Content-Type": "text/html" });
      rs.end("<!DOCTYPE html><html><head><title>Test Page</title></head><body>Hi</body></html>");
    } else if (u.pathname === "/w/api.php") {
      const page = {
        title: "File:Harbor.png", index: 1,
        imageinfo: [{
          url: `${base}/photo.png`, thumburl: `${base}/thumb.png`, descriptionurl: "https://commons.wikimedia.org/wiki/File:Harbor.png",
          width: 96, height: 64, size: pngBytes.length, mime: "image/png",
          extmetadata: {
            LicenseShortName: { value: "CC BY 4.0" }, Artist: { value: "Ann Example" }, AttributionRequired: { value: "true" },
            LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0" },
          },
        }],
      };
      rs.writeHead(200, { "Content-Type": "application/json" });
      rs.end(JSON.stringify({ query: { pages: [page] } }));
    } else {
      rs.writeHead(404);
      rs.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.VIBE_YTDLP = path.join(tmp, "no-yt-dlp");
  process.env.VIBE_COMMONS_API = `${base}/w/api.php`;

  const created = await json<{ project: ProjectState }>(await send("POST", "/api/projects", { name: "Sources", sourceVideoPath: clip }));
  projectId = created.project.id;
});

after(async () => {
  stopWatchService(ctx.store);
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("project assets", () => {
  test("add as copy or reference, list, serve, remove", async () => {
    const res = await send("POST", `/api/projects/${projectId}/assets`, { path: clip });
    assert.equal(res.status, 201);
    const { asset } = await json<{ asset: Asset }>(res);
    assert.equal(asset.kind, "video");
    assert.equal(asset.storage, "copy");
    assert.ok(asset.path.startsWith(path.join(ctx.store.dir(projectId), "assets", "video")));
    assert.ok(path.isAbsolute(asset.path));
    assert.equal(asset.durationSec !== undefined && Math.round(asset.durationSec), 4);
    assert.equal(asset.width, 320);

    const dup = await json<{ duplicate: boolean; asset: Asset }>(await send("POST", `/api/projects/${projectId}/assets`, { path: clip }));
    assert.equal(dup.duplicate, true);
    assert.equal(dup.asset.id, asset.id);

    const ref = await json<{ asset: Asset }>(await send("POST", `/api/projects/${projectId}/assets`, { path: still, mode: "reference", name: "Cover" }));
    assert.equal(ref.asset.kind, "image");
    assert.equal(ref.asset.storage, "link");
    assert.equal(ref.asset.name, "Cover.png");
    assert.ok(lstatSync(ref.asset.path).isSymbolicLink());

    const list = await json<{ assets: Asset[] }>(await req(`/api/projects/${projectId}/assets?kind=image`));
    assert.deepEqual(list.assets.map((a) => a.id), [ref.asset.id]);

    const file = await req(`/api/projects/${projectId}/assets/${asset.id}/file`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "video/mp4");
    assert.equal(Buffer.from(await file.arrayBuffer()).length, readFileSync(clip).length);

    const gone = await json<{ fileDeleted: boolean }>(await send("DELETE", `/api/projects/${projectId}/assets/${ref.asset.id}?deleteFile=1`));
    assert.equal(gone.fileDeleted, true);
    assert.ok(existsSync(still), "the original of a linked file is never deleted");
    assert.equal((await send("DELETE", `/api/projects/${projectId}/assets/${ref.asset.id}`)).status, 404);
    assert.equal((await send("POST", `/api/projects/${projectId}/assets`, { path: path.join(tmp, "missing.mp4") })).status, 404);
    assert.equal((await send("POST", "/api/projects/nope/assets", { path: clip })).status, 404);
  });
});

describe("links", () => {
  test("import a direct link into a project and as a new project", async () => {
    const done = await runJob(`/api/projects/${projectId}/assets/import-url`, { url: `${base}/talk.mp4` });
    assert.equal(done.status, "succeeded", done.error);
    const { asset } = done.result as { asset: Asset };
    assert.equal(asset.source, "url");
    assert.equal(asset.sourceUrl, `${base}/talk.mp4`);
    assert.ok(existsSync(asset.path));
    assert.equal(readFileSync(asset.path).length, readFileSync(clip).length);
    const work = path.join(ctx.store.dir(projectId), "work");
    assert.ok(!existsSync(work) || !readdirSync(work).some((d) => d.startsWith("import-")), "the download folder is removed");

    const fresh = await runJob("/api/import-url", { url: `${base}/talk.mp4`, name: "From Link" });
    assert.equal(fresh.status, "succeeded", fresh.error);
    const { projectId: newId } = fresh.result as { projectId: string };
    const p = await project(newId);
    assert.equal(p.name, "From Link");
    assert.ok(p.sourceVideoPath.startsWith(path.join(ctx.store.dir(newId), "assets", "video")));
    assert.equal(p.assets?.[0].path, p.sourceVideoPath);
    assert.ok(Math.abs(p.sourceDurationSec - 4) < 0.2);

    const image = await runJob("/api/import-url", { url: `${base}/photo.png` });
    assert.equal(image.status, "failed");
    const page = await runJob(`/api/projects/${projectId}/assets/import-url`, { url: `${base}/page` });
    assert.equal(page.status, "failed");
    assert.match(page.error ?? "", /web page/);
    assert.equal((await send("POST", "/api/import-url", { url: "ftp://example.com/a.mp4" })).status, 400);
  });

  test("Commons search and download keep license and attribution", async () => {
    const found = await json<{ results: Array<{ title: string; license: string; attributionRequired: boolean }> }>(
      await req("/api/sources/commons/search?q=harbor&limit=3"));
    assert.equal(found.results[0].title, "File:Harbor.png");
    assert.equal(found.results[0].license, "CC BY 4.0");
    const res = await send("POST", `/api/projects/${projectId}/assets/commons`, { title: "File:Harbor.png" });
    assert.equal(res.status, 201);
    const { asset, attribution } = await json<{ asset: Asset; attribution: string }>(res);
    assert.equal(asset.source, "commons");
    assert.equal(asset.license, "CC BY 4.0");
    assert.match(attribution, /Ann Example/);
    assert.equal(asset.needsReview, undefined);
    assert.ok(existsSync(`${asset.path}.attribution.txt`));
  });

  test("brand icon comes back as a vector with its license", async () => {
    const python = script("icon-fixture", [
      "import os, sys",
      "if sys.argv[1:3] != ['-m', 'engine.sources']:",
      "    os.execv(sys.executable, [sys.executable, *sys.argv[1:]])",
      "from engine import sources",
      "sources._fetch = lambda url: (b'<svg viewBox=\"0 0 24 24\"><path d=\"M0 0h24v24H0z\"/></svg>', url, 'image/svg+xml')",
      "sys.argv = sys.argv[2:]",
      "sources.main()",
    ].join("\n"));
    const icons = createApp(createContext({ ...paths, python }, 4323));
    const res = await icons.request(`/api/projects/${projectId}/assets/brand-icon`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Node.js", color: "#3c873a" }),
    });
    assert.equal(res.status, 201);
    const { asset, vector } = await json<{ asset: Asset; vector: boolean }>(res);
    assert.equal(vector, true);
    assert.equal(asset.source, "brand-icon");
    assert.equal(asset.license, "CC0-1.0");
    assert.match(readFileSync(asset.path, "utf8"), /fill="#3c873a"/);
    assert.ok(existsSync(`${asset.path}.attribution.txt`));
    assert.equal((await send("POST", `/api/projects/${projectId}/assets/brand-icon`, {})).status, 400);
  });

  test("video clip through yt-dlp is marked for rights review", async () => {
    const fake = script("fake-yt-dlp", [
      "import os, shutil, sys",
      "a = sys.argv[1:]",
      "dest = a[a.index('-o') + 1].replace('%(title).80B', 'Talk').replace('%(id)s', 'x1').replace('%(ext)s', 'mp4')",
      `shutil.copy(${JSON.stringify(clip)}, dest)`,
      "print('VIBE_FILE ' + dest)",
      "print('VIBE_TITLE Talk')",
      "print('VIBE_PAGE ' + a[-1])",
      "assert a[a.index('--download-sections') + 1] == '*1.000-4.000'",
    ].join("\n") + "\n");
    process.env.VIBE_YTDLP = fake;
    try {
      const done = await runJob(`/api/projects/${projectId}/assets/clip`, { url: "https://vimeo.com/42", startSec: 1, endSec: 4 });
      assert.equal(done.status, "succeeded", done.error);
      const { asset, rightsReminder } = done.result as { asset: Asset; rightsReminder: string };
      assert.equal(asset.source, "clip");
      assert.equal(asset.needsReview, true);
      assert.equal(asset.sourceUrl, "https://vimeo.com/42");
      assert.match(rightsReminder, /rights/);
    } finally {
      process.env.VIBE_YTDLP = path.join(tmp, "no-yt-dlp");
    }
    assert.equal((await send("POST", `/api/projects/${projectId}/assets/clip`, { url: "https://vimeo.com/42", startSec: 5, endSec: 2 })).status, 400);
  });

  test("web capture with a stand-in browser module", async () => {
    const pw = path.join(tmp, "fake-pw");
    mkdirSync(pw, { recursive: true });
    writeFileSync(path.join(pw, "package.json"), JSON.stringify({ name: "playwright-core", main: "index.js" }));
    writeFileSync(path.join(pw, "index.js"), `
const fs = require('fs');
exports.chromium = { launch: async () => ({
  newContext: async () => ({ newPage: async () => ({
    goto: async () => ({ status: () => 200 }), url: () => 'https://example.org/final', waitForTimeout: async () => {},
    title: async () => 'Example Title', screenshot: async (o) => fs.copyFileSync(${JSON.stringify(still)}, o.path),
    locator: () => ({ first: () => ({ waitFor: async () => {}, screenshot: async (o) => fs.copyFileSync(${JSON.stringify(still)}, o.path) }) }),
  }) }),
  close: async () => {},
}) };`);
    process.env.VIBE_PLAYWRIGHT_DIR = pw;
    try {
      const done = await runJob(`/api/projects/${projectId}/assets/web-capture`, { url: "https://example.org", scale: 2 });
      assert.equal(done.status, "succeeded", done.error);
      const { asset } = done.result as { asset: Asset };
      assert.equal(asset.kind, "image");
      assert.equal(asset.source, "web");
      assert.equal(asset.name, "example-title.png");
      assert.equal(asset.sourceUrl, "https://example.org/final");
      const meta = JSON.parse(readFileSync(`${asset.path}.json`, "utf8")) as { title: string; capturedAt: string; url: string };
      assert.equal(meta.title, "Example Title");
      assert.equal(meta.url, "https://example.org");
      assert.ok(meta.capturedAt);
    } finally {
      delete process.env.VIBE_PLAYWRIGHT_DIR;
    }
    const tooBig = await runJob(`/api/projects/${projectId}/assets/web-capture`, { url: "https://example.org", width: 3840, scale: 4 });
    assert.equal(tooBig.status, "failed");
    assert.match(tooBig.error ?? "", /8K/);
  });
});

describe("watch folder", () => {
  test("imports new stable media once, skips partial files and subfolders, catches up after restart", async () => {
    const folder = path.join(tmp, "incoming");
    mkdirSync(path.join(folder, "sub"), { recursive: true });
    copyFileSync(wav, path.join(folder, "before.wav"));
    const svc = await startWatchService({ paths, store: ctx.store, library: ctx.library }, 100);
    assert.equal(watchServiceFor(ctx.store), svc);

    const set = await json<{ running: boolean; existingSkipped: number }>(
      await send("POST", `/api/projects/${projectId}/watch-folder`, { action: "set", path: folder }));
    assert.equal(set.running, true);
    assert.equal(set.existingSkipped, 1);

    const count = async () => ((await project()).assets ?? []).filter((a) => a.meta?.watchFolder).length;
    copyFileSync(clip, path.join(folder, "new take.mp4"));
    writeFileSync(path.join(folder, "download.mp4.part"), "partial");
    writeFileSync(path.join(folder, ".hidden.mp4"), "hidden");
    copyFileSync(clip, path.join(folder, "sub", "nested.mp4"));
    await until(async () => (await count()) === 1);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await count(), 1, "imported once");
    const status = await json<{ imported: number; recent: Array<{ file: string }> }>(await req(`/api/projects/${projectId}/watch-folder`));
    assert.equal(status.imported, 1);
    assert.equal(status.recent[0].file, "new take.mp4");

    // Files added while the server is off are picked up when it starts again.
    stopWatchService(ctx.store);
    copyFileSync(wav, path.join(folder, "while off.wav"));
    await startWatchService({ paths, store: ctx.store, library: ctx.library }, 100);
    await until(async () => (await count()) === 2);

    // Manual scans while the watcher runs share its state and lock, so a file is still imported once.
    const scan = async () => json<{ imported: string[]; status: { running: boolean } }>(
      await send("POST", `/api/projects/${projectId}/watch-folder`, { action: "scan" }));
    copyFileSync(wav, path.join(folder, "raced.wav"));
    const raced = await Promise.all([scan(), scan()]);
    assert.ok(raced.every((r) => r.status.running), "scan reports the running watcher");
    await until(async () => (await count()) === 3);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await count(), 3, "imported once despite concurrent scans");

    const cleared = await json<{ config: unknown; running: boolean }>(await send("POST", `/api/projects/${projectId}/watch-folder`, { action: "clear" }));
    assert.equal(cleared.config, null);
    assert.equal(cleared.running, false);
    stopWatchService(ctx.store);

    // Without a running server, scan imports what is there now.
    await send("POST", `/api/projects/${projectId}/watch-folder`, { action: "set", path: folder });
    copyFileSync(wav, path.join(folder, "scanned.wav"));
    const scanned = await json<{ imported: string[] }>(await send("POST", `/api/projects/${projectId}/watch-folder`, { action: "scan" }));
    assert.deepEqual(scanned.imported, ["scanned.wav"]);
    assert.equal((await send("POST", `/api/projects/${projectId}/watch-folder`, { action: "set", path: path.join(tmp, "nope") })).status, 400);
    await send("POST", `/api/projects/${projectId}/watch-folder`, { action: "clear" });
  });
});

describe("captions and exports", () => {
  const cut = [
    { id: "r0001", srcStart: 0, srcEnd: 1.5, recStart: 0, duration: 1.5, kept: true },
    { id: "r0002", srcStart: 1.5, srcEnd: 2.5, recStart: 1.5, duration: 1, kept: false },
    { id: "r0003", srcStart: 2.5, srcEnd: 4, recStart: 1.5, duration: 1.5, kept: true },
  ];

  test("captions import in source and output time, export a range", async () => {
    await ctx.store.update(projectId, (p) => {
      p.cutRanges = cut;
    });
    const srt = path.join(tmp, "subs.srt");
    writeFileSync(srt, "1\n00:00:00,200 --> 00:00:01,000\nFirst line\n\n2\n00:00:03,000 --> 00:00:03,800\nAfter the cut\n");
    const res = await send("POST", `/api/projects/${projectId}/captions/import`, { path: srt, language: "en" });
    assert.equal(res.status, 201);
    const src = await json<{ track: { id: string; cueCount: number; timebase: string } }>(res);
    assert.equal(src.track.cueCount, 2);
    assert.equal(src.track.timebase, "source");

    const cutSrt = path.join(tmp, "cut-timed.srt");
    writeFileSync(cutSrt, "1\n00:00:01,000 --> 00:00:02,000\nAcross the join\n\n2\n00:00:05,000 --> 00:00:06,000\nPast the end\n");
    const out = await json<{ track: { firstCues: Array<{ start: number; end: number; text: string }> }; warnings: string[] }>(
      await send("POST", `/api/projects/${projectId}/captions/import`, { path: cutSrt, timebase: "output", name: "cut-timed" }));
    assert.deepEqual(out.track.firstCues, [
      { start: 1, end: 1.5, text: "Across the join" },
      { start: 2.5, end: 3, text: "Across the join" },
    ], "output 1.5 is the join between source 1.5 and source 2.5");
    assert.match(out.warnings.join(" "), /1 cue\(s\) fall outside the current cut/);

    const exp = await json<{ outputPath: string; cues: number; captionSource: string }>(
      await send("POST", `/api/projects/${projectId}/captions/export`, { trackId: src.track.id, startSec: 1.5, endSec: 3, format: "vtt" }));
    assert.equal(exp.cues, 1);
    assert.match(readFileSync(exp.outputPath, "utf8"), /WEBVTT[\s\S]*00:00:00\.500 --> 00:00:01\.300\nAfter the cut/);
    const list = await json<{ tracks: unknown[] }>(await req(`/api/projects/${projectId}/captions`));
    assert.equal(list.tracks.length, 2);
    assert.equal((await send("POST", `/api/projects/${projectId}/captions/import`, { path: clip })).status, 400);
  });

  test("XML timeline, chapters, size estimate and the exports list", async () => {
    const xml = await runJob(`/api/projects/${projectId}/export/premiere-xml`, { sequenceName: "Talk" });
    assert.equal(xml.status, "succeeded", xml.error);
    const { outputPath, clips } = xml.result as { outputPath: string; clips: number };
    assert.equal(clips, 2);
    assert.match(outputPath, /-timeline\.xml$/);
    assert.match(readFileSync(outputPath, "utf8"), /<xmeml version="4">/);

    // Chapters from a seeded 4-topic transcript in source time.
    const topics = ["camera lens sensor aperture focus", "microphone audio sound levels headphones",
      "lighting softbox key fill shadow", "timeline editing cuts transitions export"];
    const words: Array<{ word: string; start: number; end: number }> = [];
    topics.forEach((t, i) => {
      for (let k = 0; k < 120; k++) {
        const w = t.split(" ")[k % 5];
        const s = i * 50 + k * 0.4;
        words.push({ word: k % 10 === 9 ? `${w}.` : w, start: s, end: s + 0.3 });
      }
    });
    await ctx.store.update(projectId, (p) => {
      p.words = words;
      p.cutRanges = [];
      p.sourceDurationSec = 200;
    });
    const ch = await json<{ chapters: Array<{ startSec: number; title: string }>; chaptersPath: string; descriptionPath: string }>(
      await send("POST", `/api/projects/${projectId}/export/chapters`, {}));
    assert.ok(ch.chapters.length >= 3, JSON.stringify(ch));
    assert.equal(ch.chapters[0].startSec, 0);
    assert.match(readFileSync(ch.chaptersPath, "utf8"), /^0:00 /);
    assert.ok(existsSync(ch.descriptionPath));

    const est = await json<{ presets: Array<{ id: string; bytes: number }>; basis: string }>(
      await send("POST", `/api/projects/${projectId}/export/estimate`, {}));
    assert.ok(est.presets.find((p) => p.id === "prores_422_hq")!.bytes > est.presets.find((p) => p.id === "draft_720p")!.bytes);
    assert.equal(est.basis, "source");

    const exports = await json<{ exports: Array<{ format: string; url: string }> }>(await req(`/api/projects/${projectId}/exports`));
    const formats = new Set(exports.exports.map((e) => e.format));
    for (const f of ["xml", "txt", "vtt"]) assert.ok(formats.has(f), `exports list shows .${f}`);
    const xmlItem = exports.exports.find((e) => e.format === "xml")!;
    const dl = await req(xmlItem.url);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("content-type"), "application/xml");
    await ctx.store.update(projectId, (p) => {
      p.sourceDurationSec = 4;
      p.words = [];
    });
  });

  test("LUT import converts .3dl to .cube", async () => {
    const n = 5;
    const grid = Array.from({ length: n }, (_, i) => Math.round((i * 1023) / (n - 1)));
    const rows = [grid.join(" ")];
    for (const r of grid) for (const g of grid) for (const b of grid) rows.push(`${r} ${g} ${b}`);
    const src = path.join(tmp, "look.3dl");
    writeFileSync(src, rows.join("\n") + "\n");
    const res = await send("POST", `/api/projects/${projectId}/luts/import`, { path: src });
    assert.equal(res.status, 201);
    const out = await json<{ converted: boolean; cubePath: string; asset: Asset }>(res);
    assert.equal(out.converted, true);
    assert.ok(out.cubePath.endsWith(path.join("assets", "lut", "look.cube")));
    assert.match(readFileSync(out.cubePath, "utf8"), /LUT_3D_SIZE 5/);
    assert.equal((await send("POST", `/api/projects/${projectId}/luts/import`, { path: wav })).status, 400);
  });
});

describe("narration", () => {
  test("voices and generation with a stand-in say command", async () => {
    const fake = script("fake-say", [
      "import subprocess, sys",
      "a = sys.argv[1:]",
      "if a[:2] == ['-v', '?']:",
      "    print('Albert              en_US    # Hello')",
      "    sys.exit(0)",
      "out = a[a.index('-o') + 1]",
      "subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=220:sample_rate=22050:d=1.5', out], check=True)",
    ].join("\n") + "\n");
    const saved = { ...process.env };
    Object.assign(process.env, {
      VIBE_SAY: fake, VIBE_ESPEAK_NG: path.join(tmp, "none"), VIBE_ESPEAK: path.join(tmp, "none"),
      VIBE_PIPER: path.join(tmp, "none"), VIBE_POWERSHELL: path.join(tmp, "none"),
    });
    delete process.env.ELEVENLABS_API_KEY;
    try {
      const voices = await json<{ engines: string[]; voices: Array<{ name: string }> }>(await req("/api/sources/narration/voices?cloud=1"));
      assert.deepEqual(voices.engines, ["say"]);
      assert.equal(voices.voices[0].name, "Albert");
      const done = await runJob(`/api/projects/${projectId}/narration`, { text: "Welcome back to the channel.", voice: "Albert", rate: 180 });
      assert.equal(done.status, "succeeded", done.error);
      const { asset } = done.result as { asset: Asset };
      assert.equal(asset.kind, "audio");
      assert.equal(asset.source, "narration");
      assert.ok(asset.path.endsWith(".wav"));
      assert.ok((asset.durationSec ?? 0) > 1);
    } finally {
      for (const k of ["VIBE_SAY", "VIBE_ESPEAK_NG", "VIBE_ESPEAK", "VIBE_PIPER", "VIBE_POWERSHELL"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    assert.equal((await send("POST", `/api/projects/${projectId}/narration`, { text: "a", scriptPath: "/x.txt" })).status, 400);
  });
});
