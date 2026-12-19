import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { resolvePaths, startServer } from "@vibe-edit/server";
import { HttpVibeClient } from "../client.js";
import { TOOLS } from "../tools.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-mcp-restart-"));
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
const job = TOOLS.find((t) => t.name === "vibe_job")!;

test("vibe_job answers for jobs from before a restart, and a wait on an interrupted job returns at once", async () => {
  // The process that ran these jobs is gone: a child that has already exited.
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => gone.once("exit", resolve));
  const base = { projectId: "demo", progressPct: 40, logs: ["encoding"], startedAt: new Date(Date.now() - 60_000).toISOString(), owner: { pid: gone.pid, token: "before-restart" } };
  writeFileSync(path.join(home, "jobs.json"), JSON.stringify({ version: 1, jobs: [
    { ...base, id: "lost", kind: "render_plan", status: "running", stageLabel: "Rendering" },
    { ...base, id: "done", kind: "export_nle", status: "succeeded", stageLabel: "Done", progressPct: 100, finishedAt: new Date().toISOString(), result: { versionId: "v4" } },
  ] }));
  const server = await startServer({ port: 0, paths: resolvePaths({ home, userHome: home }), announce: false });
  try {
    const api = new HttpVibeClient(server.url, false, home);
    const call = (args: Record<string, unknown>) => job.handler(api, args) as Promise<{ job: Record<string, unknown>; jobs: Record<string, unknown>[]; next?: string }>;

    const began = Date.now();
    const waited = await call({ action: "wait", jobId: "lost", timeoutSec: 30 });
    assert.ok(Date.now() - began < 3000, "the wait did not run out its time");
    assert.equal(waited.next, undefined);
    assert.equal(waited.job.status, "failed");
    assert.equal(waited.job.interrupted, true);
    assert.match(String(waited.job.error), /restarted while this was running.*Start it again/);

    const status = await call({ action: "status", jobId: "done" });
    assert.equal(status.job.status, "succeeded");
    assert.deepEqual(status.job.result, { versionId: "v4" });
    assert.equal(status.job.interrupted, undefined);

    const listed = await call({ action: "list", projectId: "demo" });
    assert.deepEqual(listed.jobs.map((j) => [j.id, j.status, j.interrupted ?? false]).sort(), [["done", "succeeded", false], ["lost", "failed", true]]);
    assert.deepEqual((await call({ action: "list", active: true })).jobs, []);

    await assert.rejects(call({ action: "status", jobId: "never-existed" }), /not found/);
  } finally {
    await server.close();
  }
});
