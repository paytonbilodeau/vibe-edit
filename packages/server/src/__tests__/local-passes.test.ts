import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { JobStatus } from "@vibe-edit/shared";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { runAgent } from "../runners.js";
import { waitForExit } from "./procs.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-local-"));
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
const paths = resolvePaths({ home, userHome: home });
const ctx = createContext(paths, 4362);
const app = createApp(ctx);

test("only loopback hosts can reach the local server", async () => {
  for (const host of ["localhost:4362", "127.0.0.1", "[::1]:4362"]) {
    assert.equal((await app.request("/api/health", { headers: { host } })).status, 200);
  }
  for (const host of ["external.example", "127.0.0.1.external.example", "localhost@external.example", "external.example@localhost"]) {
    assert.equal((await app.request("/api/projects", { headers: { host } })).status, 403);
  }
  for (const headers of [new Headers({ origin: "https://external.example" }), new Headers({ "sec-fetch-site": "cross-site" })]) {
    assert.equal((await app.request("/api/projects/sample", { method: "POST", headers })).status, 403);
  }
  for (const origin of ["tauri://localhost", "https://tauri.localhost"]) {
    assert.equal((await app.request("/api/health", { headers: { origin } })).status, 403);
  }
  for (const origin of ["http://127.0.0.1:4362", "http://localhost:4362"]) {
    assert.equal((await app.request("/api/health", { headers: { origin } })).status, 200);
  }
});

test("cancel and time limits stop a long pass and its child before completion", { skip: process.platform === "win32" }, async () => {
  const agent = "claude";
  writeFileSync(path.join(home, agent), '#!/bin/sh\ntrap "" TERM\n/bin/sleep 60 &\necho "$$ $!"\nwait\n', { mode: 0o755 });
  for (const cancel of [true, false]) {
    const states: string[] = [];
    const update = (job: JobStatus) => states.push(job.stageLabel);
    ctx.jobs.on("job", update);
    const job = ctx.jobs.start("sample", "agent_run", async j => {
      await runAgent(agent, "trim", paths, { cwd: home, envPath: home, onLine: j.log, signal: j.signal, timeoutMs: cancel ? 10_000 : 1500 });
    });
    const line = () => ctx.jobs.get(job.id)?.logs.find(l => /^\d+ \d+$/.test(l));
    for (let i = 0; i < 500 && !line(); i++) await delay(10);
    assert.ok(line());
    const pids = line()!.split(" ").map(Number);
    if (cancel) {
      const res = await app.request(`/api/jobs/${job.id}/cancel`, { method: "POST" });
      assert.equal((await res.json() as { job: JobStatus }).job.status, "cancelled");
      assert.ok(states.includes("Stopping..."));
    }
    const done = await ctx.jobs.wait(job.id, 8000);
    ctx.jobs.off("job", update);
    assert.equal(done.status, cancel ? "cancelled" : "failed");
    if (!cancel) assert.match(done.error!, /timed out/);
    assert.match(done.logs[0], /Time limit/);
    // The killed grandchild can linger as a zombie until init reaps it; it has still exited.
    assert.deepEqual(await waitForExit(pids, 3000), []);
  }
});

test("a cut renders without an AI and reports which notes remain open", async () => {
  const filePath = path.join(paths.repoRoot, "assets/field-notes.mp4");
  const { id } = await ctx.store.create({ name: "Speech", sourceVideoPath: filePath });
  await ctx.store.addVersion(id, { filePath, stage: "first_cut", title: "Cut", cut: {
    words: [], cutRanges: [{ id: "a", srcStart: 0, srcEnd: 1, duration: 1, recStart: 0, kept: true }],
  } });
  await ctx.store.update(id, p => { p.cutsPending = true; p.config.preferredAgent = "auto"; });
  const note = await ctx.store.addNote(id, { versionId: "v1", tab: "review", timestampSec: 0.4, category: "cut", text: "Pause", marks: [] });
  const res = await app.request(`/api/projects/${id}/apply-cut-feedback`, { method: "POST", body: JSON.stringify({ noteIds: [note.id] }) });
  const done = await ctx.jobs.wait((await res.json() as { job: JobStatus }).job.id);
  assert.equal(done.status, "succeeded", done.error);
  assert.match(done.stageLabel, /Cut v2 rendered.*open on v1.*in chat/);
  assert.doesNotMatch(done.stageLabel, /Open Setup/);
  assert.equal((done.result as { versionId: string }).versionId, "v2");
  assert.equal((done.result as { reviewedVersionId: string }).reviewedVersionId, "v1");
  const p = (await ctx.store.get(id))!;
  assert.equal(p.activeVersionId, "v2");
  assert.equal(p.notes[0].resolvedInVersion, undefined);
  assert.equal(p.cutsPending, false);
  const retry = await app.request(`/api/projects/${id}/apply-cut-feedback`, {
    method: "POST", body: JSON.stringify({ prompt: "Move the cut" }),
  });
  const blocked = await ctx.jobs.wait((await retry.json() as { job: JobStatus }).job.id);
  assert.equal(blocked.status, "failed");
  assert.match(blocked.error!, /in this chat/);
  assert.equal((await ctx.store.get(id))!.activeVersionId, "v2");
});
