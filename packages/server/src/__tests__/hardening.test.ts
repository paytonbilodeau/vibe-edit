import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { ProjectState } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { runEngine } from "../engine.js";
import { resolvePaths, type Paths } from "../paths.js";
import * as S from "../schemas.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let projectId: string;

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, r.stderr?.toString());
}

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-hardening-"));
  paths = resolvePaths({ home: path.join(tmp, "home") });
  ctx = createContext(paths, 0);
  app = createApp(ctx);
  const clip = path.join(tmp, "sample.mp4");
  ffmpeg([
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=2",
    "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip,
  ]);
  const res = await app.request("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Hardening Test", sourceVideoPath: clip }),
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { project: ProjectState };
  projectId = body.project.id;
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("Security and performance hardening", () => {
  test("sandboxes served project assets and forces attachment for active HTML/SVG files", async () => {
    const htmlFile = path.join(tmp, "untrusted.html");
    writeFileSync(htmlFile, "<!doctype html><script>alert(1)</script><p>hi</p>");
    const svgFile = path.join(tmp, "icon.svg");
    writeFileSync(svgFile, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const pngFile = path.join(tmp, "still.png");
    ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=32x32", "-frames:v", "1", pngFile]);

    const add = async (filePath: string) => {
      const r = await app.request(`/api/projects/${projectId}/assets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: filePath }),
      });
      assert.equal(r.status, 201, await r.clone().text());
      return ((await r.json()) as { asset: { id: string } }).asset.id;
    };

    const htmlId = await add(htmlFile);
    const svgId = await add(svgFile);
    const pngId = await add(pngFile);

    const htmlRes = await app.request(`/api/projects/${projectId}/assets/${htmlId}/file`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.match(htmlRes.headers.get("content-security-policy") ?? "", /\bsandbox\b/);

    const svgRes = await app.request(`/api/projects/${projectId}/assets/${svgId}/file`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.match(svgRes.headers.get("content-security-policy") ?? "", /\bsandbox\b/);

    const pngRes = await app.request(`/api/projects/${projectId}/assets/${pngId}/file`);
    assert.equal(pngRes.status, 200);
    assert.match(pngRes.headers.get("content-disposition") ?? "", /^inline;/);
    assert.match(pngRes.headers.get("content-security-policy") ?? "", /\bsandbox\b/);
  });

  test("deduplicates concurrent waveform requests cleanly", async () => {
    const [a, b, c] = await Promise.all([
      app.request(`/api/projects/${projectId}/waveform`),
      app.request(`/api/projects/${projectId}/waveform`),
      app.request(`/api/projects/${projectId}/waveform`),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(c.status, 200);
    const [ja, jb, jc] = await Promise.all([a.json(), b.json(), c.json()]) as Array<{ peaks: number[] }>;
    assert.equal(ja.peaks.length, 1000);
    assert.deepEqual(ja, jb);
    assert.deepEqual(jb, jc);
  });

  test("renderHtmlGraphicBody accepts previewOnly, checkTimes, overSec and versionId", () => {
    const parsed = S.renderHtmlGraphicBody.parse({
      htmlPath: "/tmp/card.html",
      previewOnly: true,
      checkTimes: [0.3, 1.5, 2.7],
      overSec: 4.5,
      versionId: "v1",
    });
    assert.equal(parsed.previewOnly, true);
    assert.deepEqual(parsed.checkTimes, [0.3, 1.5, 2.7]);
    assert.equal(parsed.overSec, 4.5);
    assert.equal(parsed.versionId, "v1");
  });

  test("a refused request names the field and its limit", () => {
    const res = S.renderHtmlGraphicBody.safeParse({ htmlPath: "/tmp/card.html", previewOnly: true, checkTimes: Array.from({ length: 10 }, (_, i) => i) });
    assert.equal(res.success, false);
    const msg = S.invalidRequestMessage(res.error!.issues);
    assert.match(msg, /^invalid request: checkTimes: use at most 8 check times$/);
    assert.equal(S.invalidRequestMessage([]), "invalid request");
  });

  test("runEngine aborts cleanly when cancelled mid-run", async () => {
    const ctrl = new AbortController();
    const promise = runEngine(paths, "common", ["--version"], undefined, {}, ctrl.signal);
    ctrl.abort();
    await assert.rejects(promise, /cancelled/i);
  });
});
