import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { JobStatus } from "@vibe-edit/shared";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-jobs-"));
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
const ctx = createContext(resolvePaths({ home, userHome: home }), 4363);
const app = createApp(ctx);

test("the server lists every active job by id, including two on the same project", async () => {
  // One gate for every held job: a job that is still waiting its turn passes straight through once it opens.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const hold = () => gate;
  // Heavy jobs take turns, so the one that must finish goes first; the held ones are then running or waiting.
  const finished = ctx.jobs.start("p1", "export_nle", async () => undefined);
  await ctx.jobs.wait(finished.id, 2000);
  const first = ctx.jobs.start("p1", "export_nle", hold);
  const second = ctx.jobs.start("p1", "export_nle", hold);
  const other = ctx.jobs.start("p2", "render_plan", hold);

  const list = async (query: string) => {
    const res = await app.request(`/api/jobs${query}`);
    assert.equal(res.status, 200);
    return ((await res.json()) as { jobs: JobStatus[] }).jobs;
  };
  const ids = (jobs: JobStatus[]) => jobs.map((j) => j.id).sort();
  assert.deepEqual(ids(await list("?active=1")), [first.id, second.id, other.id].sort());
  assert.deepEqual(ids(await list("?active=1&projectId=p1")), [first.id, second.id].sort());
  assert.ok(ids(await list("")).includes(finished.id));

  open();
  await Promise.all([first, second, other].map((j) => ctx.jobs.wait(j.id, 2000)));
  assert.deepEqual(await list("?active=1"), []);
});
