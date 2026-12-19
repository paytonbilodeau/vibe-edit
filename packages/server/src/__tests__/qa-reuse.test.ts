import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { JobStatus, QAReport } from "@vibe-edit/shared";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-qa-reuse-"));
const paths = resolvePaths({ home: path.join(tmp, "home-lib"), userHome: path.join(tmp, "home") });
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const cut = {
  words: [{ word: "Keep", start: 0.1, end: 0.4 }],
  cutRanges: [
    { id: "r1", srcStart: 0, srcEnd: 0.8, duration: 0.8, recStart: 0, kept: true },
    { id: "r2", srcStart: 0.8, srcEnd: 1, duration: 0.2, recStart: 0.8, kept: false },
  ],
};

async function exportMix(ctx: ReturnType<typeof createContext>, id: string, mixId: string) {
  const app = createApp(ctx);
  const res = await app.request(`/api/projects/${id}/export`, { method: "POST", body: JSON.stringify({ format: "mp4", mixId }) });
  assert.equal(res.status, 202, await res.clone().text());
  const { job } = await res.json() as { job: JobStatus };
  const done = await ctx.jobs.wait(job.id, 120_000);
  assert.equal(done.status, "succeeded", done.error);
  return { qa: (done.result as { qa: QAReport }).qa, reused: done.logs.some(l => /Reused QA/.test(l)) };
}

test("a reused final report matches the check a fresh export runs", async () => {
  // A black picture recording: whether the check compares with the source decides the blank verdict.
  const black = path.join(tmp, "black.mp4");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=1",
    "-f", "lavfi", "-i", "sine=f=440:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", black]);
  const ctx = createContext(paths);
  const { id } = await ctx.store.create({ name: "Black", sourceVideoPath: black });
  await ctx.store.addVersion(id, { filePath: black, stage: "first_cut", title: "First cut", cut });
  const app = createApp(ctx);
  const post = (route: string, body: object) => app.request(`/api/projects/${id}/${route}`, { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post("mixes", { name: "Portrait", aspect: "9:16", reframe: "center" })).status, 201);
  const render = await post("plan/render", { mixId: "portrait", mode: "final" });
  assert.equal(render.status, 202, await render.clone().text());
  const final = await ctx.jobs.wait(((await render.json()) as { job: JobStatus }).job.id, 120_000);
  assert.equal(final.status, "succeeded", final.error);

  const reused = await exportMix(ctx, id, "portrait");
  assert.equal(reused.reused, true);
  // Another library context has no remembered report, so the export measures the file itself.
  const fresh = await exportMix(createContext(paths), id, "portrait");
  assert.equal(fresh.reused, false);
  // Each report names the file it measured; the findings must match.
  const findings = (list: string[] | undefined) => (list ?? []).map(line => line.replace(/^\S+\.mp4: /, ""));
  assert.deepEqual(findings(reused.qa.blank), findings(fresh.qa.blank));
  assert.deepEqual(findings(reused.qa.failures), findings(fresh.qa.failures));
  assert.equal(reused.qa.passed, fresh.qa.passed);
});

test("an export of the locked master reuses the lock check, which matches a fresh one", async () => {
  const black = path.join(tmp, "black-lock.mp4");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=1",
    "-f", "lavfi", "-i", "sine=f=440:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", black]);
  const ctx = createContext(paths);
  const { id } = await ctx.store.create({ name: "Black lock", sourceVideoPath: black });
  await ctx.store.addVersion(id, { filePath: black, stage: "first_cut", title: "First cut", cut });
  const app = createApp(ctx);
  const lock = await app.request(`/api/projects/${id}/lock-cut`, { method: "POST", body: JSON.stringify({}) });
  assert.equal(lock.status, 202, await lock.clone().text());
  const locked = await ctx.jobs.wait(((await lock.json()) as { job: JobStatus }).job.id, 120_000);
  assert.equal(locked.status, "succeeded", locked.error);
  const exportActive = async (context: ReturnType<typeof createContext>) => {
    const res = await createApp(context).request(`/api/projects/${id}/export`, { method: "POST", body: JSON.stringify({ format: "mp4" }) });
    assert.equal(res.status, 202, await res.clone().text());
    const done = await context.jobs.wait(((await res.json()) as { job: JobStatus }).job.id, 120_000);
    assert.equal(done.status, "succeeded", done.error);
    return { qa: (done.result as { qa: QAReport }).qa, reused: done.logs.some(l => /Reused QA/.test(l)) };
  };
  const reused = await exportActive(ctx);
  assert.equal(reused.reused, true);
  const fresh = await exportActive(createContext(paths));
  assert.equal(fresh.reused, false);
  const findings = (list: string[] | undefined) => (list ?? []).map(line => line.replace(/^\S+\.mp4: /, ""));
  assert.deepEqual(findings(reused.qa.blank), findings(fresh.qa.blank));
  assert.deepEqual(findings(reused.qa.failures), findings(fresh.qa.failures));
});
