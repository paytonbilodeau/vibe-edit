import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolvePaths, startServer } from "@vibe-edit/server";

test("stdio sees sample cut previews, jobs and omitted proposals", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-stdio-"));
  const server = await startServer({ port: 0, paths: resolvePaths({ home, userHome: home }) });
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL("../stdio.js", import.meta.url))],
      env: { VIBE_EDIT_URL: server.url, VIBE_EDIT_HOME: home, VIBE_EDIT_NO_AUTOSTART: "1" },
    }));
    async function call(name: string, args: Record<string, unknown> = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text: string }[])[0].text;
      assert.ok(!res.isError, text);
      return JSON.parse(text);
    }
    const projectId = (await call("vibe_create_sample")).project.id;
    const active = server.ctx.jobs.start(projectId, "analysis", async ({ signal, progress, log }) => {
      for (const line of ["first", "second", "third", "fourth"]) log(line);
      progress(35, "Checking sample");
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    const jobArgs = { jobId: active.id };
    const listing = await call("vibe_job", { action: "list", active: true, projectId });
    assert.equal(listing.jobs[0].id, active.id);
    const status = await call("vibe_job", { action: "status", ...jobArgs });
    assert.equal(status.job.progressPct, 35);
    assert.deepEqual(status.job.logs, ["second", "third", "fourth"]);
    const waiting = await call("vibe_job", { action: "wait", ...jobArgs, timeoutSec: 0.2 });
    assert.match(waiting.next, /call vibe_job wait again/i);
    assert.equal((await call("vibe_job", { action: "cancel", ...jobArgs })).job.status, "cancelled");
    assert.equal((await call("vibe_get_project", { projectId, ...jobArgs })).project, undefined);
    const frame = await client.callTool({ name: "vibe_read", arguments: {
      name: "vibe_extract_frame", arguments: { projectId, atSec: 1, crop: [10, 10, 90, 90] },
    } });
    const blocks = frame.content as { type: string; text: string }[];
    assert.equal(blocks[1]?.type, "image", blocks[0].text);
    const page = await call("vibe_read", { name: "vibe_get_transcript", arguments: { projectId, limit: 1 } });
    assert.equal(page.nextOffset, 1);
    const fit = await call("vibe_fit_length", { projectId, targetSec: 5 });
    assert.equal(fit.applied, false);
    assert.equal(fit.outcome, "preview");
    const trim = await call("vibe_tighten_range", { projectId, apply: false });
    assert.equal(trim.applied, false);
    assert.equal(trim.outcome, "preview");
    const span = await client.callTool({ name: "vibe_hear", arguments: { projectId, startSec: 0, endSec: 0.5 } });
    const paths = span.content as { text: string }[];
    assert.equal(paths.length, 1);
    assert.match(JSON.parse(paths[0].text).outputPath, /\.wav$/);
    const clip = await client.callTool({ name: "vibe_hear", arguments: { projectId, atSec: 2.65, includeAudio: true } });
    const [facts, audio] = clip.content as { type: string; text: string; data: string }[];
    assert.equal(audio?.type, "audio", facts.text);
    const wav = Buffer.from(audio.data, "base64");
    assert.equal(wav.toString("ascii", 8, 12), "WAVE");
    assert.equal(wav.readUInt32LE(24), 48000);
    assert.ok(wav.length >= 192000 && wav.length < 193000);
    const removed = await call("vibe_map_time", { projectId, sourceSec: 3 });
    assert.equal(removed.kept, false);
    assert.equal(removed.cutSec, null);
    const kept = await call("vibe_map_time", { projectId, sourceSec: 4 });
    assert.ok(kept.kept && kept.cutSec < 4);
    assert.deepEqual(await call("vibe_map_time", { projectId, cutSec: kept.cutSec }), kept);
    const cuts = [{ phrase: "after the rain" }, { startWord: 999 }];
    const preview = await call("vibe_cut_batch", { projectId, cuts });
    assert.equal(preview.passed, 1, JSON.stringify(preview));
    assert.equal(preview.failed, 1);
    assert.equal(preview.applied, false);
    await call("vibe_edit_add", { projectId, edits: [{ kind: "zoom", srcStart: 0.1, srcEnd: 0.5, params: { scale: 1.1 } }] });
    for (const includeProposed of [false, true]) {
      const render = await call("vibe_render_plan", { projectId, previewHeight: 360, range: "0-1", includeProposed });
      const jobId = render.job.id;
      const { job } = await call("vibe_job", { action: "wait", jobId });
      assert.equal(job.status, "succeeded", JSON.stringify(job));
      assert.equal(job.result.omittedProposed, includeProposed ? 0 : 1);
      if (!includeProposed) assert.match(job.result.proposalNotice, /1 proposed edit was not rendered.*includeProposed/);
      else assert.equal(job.result.proposalNotice, undefined);
    }
    const saved = await call("vibe_cut_batch", { projectId, cuts, dryRun: false });
    assert.equal(saved.applied, true);
    assert.deepEqual(saved.results, preview.results);
  } finally {
    await client.close();
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
