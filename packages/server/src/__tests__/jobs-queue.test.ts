import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { JobStatus } from "@vibe-edit/shared";
import { createApp, createContext } from "../app.js";
import { heavyJobLimit, isHeavyKind, JobRunner, withoutHeavySlot, type JobContext } from "../jobs.js";
import { jobsFilePath, type JobRecord } from "../jobs-store.js";
import { resolvePaths } from "../paths.js";
import { runAgent } from "../runners.js";
import { startServer } from "../server.js";

const root = mkdtempSync(path.join(os.tmpdir(), "vibe-jobs-queue-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const tick = () => delay(15);

/** A job body that runs until `release()` and records when it started and stopped. */
function held(trace: string[], name: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const work = async (j: JobContext) => {
    trace.push(`${name} start`);
    await Promise.race([gate, new Promise<void>((_, reject) => j.signal.addEventListener("abort", () => reject(j.signal.reason), { once: true }))]);
    trace.push(`${name} end`);
  };
  return { work, release };
}

const limitOf = (n: number | string) => ({ env: { VIBE_EDIT_MAX_HEAVY_JOBS: String(n) } });

test("encodes and speech passes are heavy; reads, downloads and setup are light", () => {
  for (const kind of ["first_cut", "apply_cut_feedback", "master_audio_color", "render_motion", "render_plan", "export_nle", "video_op", "color_op", "audio_op", "agent_run"] as const)
    assert.equal(isHeavyKind(kind), true, kind);
  for (const kind of ["inspect", "analysis", "setup_tool", "plan_beats", "import_media", "generate_media"] as const)
    assert.equal(isHeavyKind(kind), false, kind);
});

test("with one slot, heavy jobs run one after another in order while a light job starts at once", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  const a = held(trace, "a"), b = held(trace, "b"), c = held(trace, "c"), light = held(trace, "light");
  const ja = jobs.start("p1", "render_plan", a.work);
  const jb = jobs.start("p2", "first_cut", b.work);
  const jc = jobs.start("p3", "export_nle", c.work);
  // The reply to the request that started a waiting job already says that it waits.
  assert.equal(ja.status, "queued");
  assert.equal(jb.stageLabel, "Waiting for 1 job to finish");
  assert.equal(jb.queuePosition, 1);
  assert.equal(jc.stageLabel, "Waiting for 2 jobs to finish");
  assert.equal(jc.queuePosition, 2);
  await tick();
  const jl = jobs.start("p1", "analysis", light.work);
  await tick();
  assert.deepEqual(trace, ["a start", "light start"]);
  assert.equal(jobs.get(ja.id)?.status, "running");
  assert.equal(jobs.get(ja.id)?.queuePosition, undefined);
  assert.equal(jobs.get(jb.id)?.status, "queued");
  assert.equal(jobs.get(jl.id)?.status, "running");

  a.release();
  await jobs.wait(ja.id, 2000);
  await tick();
  assert.deepEqual(trace, ["a start", "light start", "a end", "b start"]);
  // The queue moved: the last job is now next.
  assert.equal(jobs.get(jb.id)?.queuePosition, undefined);
  assert.equal(jobs.get(jc.id)?.stageLabel, "Waiting for 1 job to finish");
  assert.equal(jobs.get(jc.id)?.queuePosition, 1);

  b.release();
  await jobs.wait(jb.id, 2000);
  await tick();
  c.release();
  light.release();
  await Promise.all([jc, jl].map((j) => jobs.wait(j.id, 2000)));
  assert.deepEqual(trace.filter((t) => !t.startsWith("light")), ["a start", "a end", "b start", "b end", "c start", "c end"]);
  for (const j of [ja, jb, jc, jl]) assert.equal(jobs.get(j.id)?.status, "succeeded");
});

test("cancelling a waiting job never runs its work and frees nothing it did not hold", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  const a = held(trace, "a"), b = held(trace, "b"), c = held(trace, "c");
  const ja = jobs.start("p", "video_op", a.work);
  const jb = jobs.start("p", "color_op", b.work);
  const jc = jobs.start("p", "audio_op", c.work);
  await tick();
  const events: JobStatus[] = [];
  jobs.on("job", (j: JobStatus) => events.push(j));
  const stopped = jobs.cancel(jb.id);
  assert.equal(stopped?.status, "cancelled");
  assert.ok(stopped?.finishedAt);
  assert.equal(stopped?.queuePosition, undefined);
  assert.ok(events.some((j) => j.id === jb.id && j.status === "cancelled"), "the cancel was announced");
  assert.equal((await jobs.wait(jb.id, 50)).status, "cancelled");
  await tick();
  // The running job still holds the only slot: the job behind moved up and still waits.
  assert.deepEqual(trace, ["a start"]);
  assert.equal(jobs.get(jc.id)?.status, "queued");
  assert.equal(jobs.get(jc.id)?.queuePosition, 1);
  a.release();
  await jobs.wait(ja.id, 2000);
  await tick();
  c.release();
  await jobs.wait(jc.id, 2000);
  assert.deepEqual(trace, ["a start", "a end", "c start", "c end"]);
});

test("cancelling the running job starts the next, and so does a job that fails", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  const a = held(trace, "a"), c = held(trace, "c");
  const ja = jobs.start("p", "render_plan", a.work);
  const jb = jobs.start("p", "first_cut", async () => {
    trace.push("b start");
    throw new Error("the encoder stopped");
  });
  const jc = jobs.start("p", "export_nle", c.work);
  await tick();
  jobs.cancel(ja.id);
  assert.equal((await jobs.wait(ja.id, 2000)).status, "cancelled");
  const failed = await jobs.wait(jb.id, 2000);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "the encoder stopped");
  await tick();
  assert.deepEqual(trace, ["a start", "b start", "c start"]);
  c.release();
  assert.equal((await jobs.wait(jc.id, 2000)).status, "succeeded");
});

test("a limit of two runs two heavy jobs and holds the third", async () => {
  const jobs = new JobRunner(limitOf(2));
  const trace: string[] = [];
  const a = held(trace, "a"), b = held(trace, "b"), c = held(trace, "c");
  const ja = jobs.start("p", "render_plan", a.work);
  const jb = jobs.start("p", "first_cut", b.work);
  const jc = jobs.start("p", "export_nle", c.work);
  assert.equal(jb.queuePosition, undefined);
  assert.equal(jc.stageLabel, "Waiting for 1 job to finish");
  await tick();
  assert.deepEqual(trace, ["a start", "b start"]);
  b.release();
  await jobs.wait(jb.id, 2000);
  await tick();
  assert.deepEqual(trace, ["a start", "b start", "b end", "c start"]);
  a.release();
  c.release();
  await Promise.all([ja, jc].map((j) => jobs.wait(j.id, 2000)));
});

test("the limit comes from VIBE_EDIT_MAX_HEAVY_JOBS, and a bad value means one with one warning", () => {
  const read = (value?: string) => {
    const warnings: string[] = [];
    return { limit: heavyJobLimit(value === undefined ? {} : { VIBE_EDIT_MAX_HEAVY_JOBS: value }, (m) => warnings.push(m)), warnings };
  };
  assert.deepEqual(read(), { limit: 1, warnings: [] });
  assert.deepEqual(read(""), { limit: 1, warnings: [] });
  for (const good of [1, 2, 3, 4]) assert.deepEqual(read(String(good)), { limit: good, warnings: [] });
  for (const bad of ["0", "5", "-1", "1.5", "two", "2 jobs"]) {
    const { limit, warnings } = read(bad);
    assert.equal(limit, 1, bad);
    assert.equal(warnings.length, 1, bad);
    assert.match(warnings[0], /VIBE_EDIT_MAX_HEAVY_JOBS/);
    assert.match(warnings[0], /1 to 4/);
  }
  // The runner warns once when it is made, not once per job.
  const warnings: string[] = [];
  const jobs = new JobRunner({ env: { VIBE_EDIT_MAX_HEAVY_JOBS: "many" }, warn: (m) => warnings.push(m) });
  jobs.start("p", "analysis", async () => undefined);
  jobs.start("p", "analysis", async () => undefined);
  assert.equal(warnings.length, 1);
});

test("a waiting job counts as active for the duplicate guard, and mix previews are admitted together but run in turn", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  const a = held(trace, "main"), b = held(trace, "short");
  const main = jobs.start("p", "render_plan", a.work, "main");
  const short = jobs.start("p", "render_plan", b.work, "short");
  await tick();
  assert.equal(jobs.get(short.id)?.status, "queued");
  assert.equal(jobs.activeWrite("p", "render_plan", "short")?.id, short.id, "the waiting preview blocks a second one of its mix");
  assert.equal(jobs.activeWrite("p", "render_plan", "other"), undefined, "another mix may still be admitted");
  assert.equal(jobs.activeWrite("p", "render_plan")?.id, main.id, "a final still waits for every preview");
  assert.deepEqual(trace, ["main start"]);
  a.release();
  await jobs.wait(main.id, 2000);
  await tick();
  assert.deepEqual(trace, ["main start", "main end", "short start"]);
  b.release();
  await jobs.wait(short.id, 2000);
  assert.equal(jobs.activeWrite("p", "render_plan"), undefined);
});

test("the job list and the record show who waits and where", async () => {
  const home = mkdtempSync(path.join(root, "list-"));
  const ctx = createContext(resolvePaths({ home, userHome: home }), 0);
  const app = createApp(ctx);
  const trace: string[] = [];
  const a = held(trace, "a"), b = held(trace, "b");
  const ja = ctx.jobs.start("p", "render_plan", a.work);
  const jb = ctx.jobs.start("p", "export_nle", b.work);
  await tick();
  const { jobs: active } = (await (await app.request("/api/jobs?active=1")).json()) as { jobs: JobStatus[] };
  assert.deepEqual(active.map((j) => [j.id, j.status, j.queuePosition ?? 0]), [[ja.id, "running", 0], [jb.id, "queued", 1]]);
  const onDisk = (JSON.parse(readFileSync(jobsFilePath(home), "utf8")) as { jobs: JobRecord[] }).jobs.find((j) => j.id === jb.id);
  assert.equal(onDisk?.status, "queued");
  assert.equal(onDisk?.queuePosition, 1);
  assert.equal(onDisk?.stageLabel, "Waiting for 1 job to finish");

  // The cancel route answers at once for a waiting job: it never waits for the job ahead.
  const began = Date.now();
  const res = await app.request(`/api/jobs/${jb.id}/cancel`, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
  assert.equal(((await res.json()) as { job: JobStatus }).job.status, "cancelled");
  assert.ok(Date.now() - began < 1000);
  assert.deepEqual(trace, ["a start"]);
  a.release();
  await ctx.jobs.wait(ja.id, 2000);
});

test("closing with jobs waiting records them as cancelled and never starts them", async () => {
  const home = mkdtempSync(path.join(root, "close-"));
  const server = await startServer({ port: 0, paths: resolvePaths({ home, userHome: home }), announce: false });
  const trace: string[] = [];
  const a = held(trace, "a"), b = held(trace, "b"), c = held(trace, "c");
  const ids = [a, b, c].map((h) => server.ctx.jobs.start("p", "video_op", h.work).id);
  await tick();
  await server.close();
  assert.deepEqual(trace, ["a start"]);
  const saved = (JSON.parse(readFileSync(jobsFilePath(home), "utf8")) as { jobs: JobRecord[] }).jobs;
  for (const id of ids) {
    const job = saved.find((j) => j.id === id);
    assert.equal(job?.status, "cancelled", id);
    assert.equal(job?.interrupted, undefined);
    assert.equal(job?.queuePosition, undefined);
  }
});

// ---------------------------------------------------------------------------- work that waits on other work

test("a heavy job that waits on outside work gives up its slot, so jobs that work starts are not stuck behind it", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  let innerId = "";
  const outer = jobs.start("p", "agent_run", async () => {
    trace.push("outer start");
    // Stands for an AI app that renders through the tools and waits for the render before it answers.
    await withoutHeavySlot(async () => {
      const inner = jobs.start("p", "render_plan", async () => {
        trace.push("inner run");
      });
      innerId = inner.id;
      assert.equal((await jobs.wait(inner.id, 2000)).status, "succeeded");
    });
    trace.push("outer resumes");
  });
  assert.equal((await jobs.wait(outer.id, 3000)).status, "succeeded");
  assert.deepEqual(trace, ["outer start", "inner run", "outer resumes"]);
  assert.equal(jobs.get(innerId)?.status, "succeeded");
});

test("a job that comes back from outside work takes the next free slot ahead of jobs that came later", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  let answer!: () => void;
  const asked = new Promise<void>((resolve) => (answer = resolve));
  const later = held(trace, "later"), last = held(trace, "last");
  const outer = jobs.start("p", "apply_cut_feedback", async (j) => {
    j.progress(5, "Asking the AI");
    await withoutHeavySlot(() => asked);
    trace.push("outer renders");
    assert.equal(j.job.queuePosition, undefined);
    assert.equal(j.job.stageLabel, "Asking the AI", "its own stage is back once it runs again");
  });
  await tick();
  const jLater = jobs.start("q", "first_cut", later.work);
  const jLast = jobs.start("r", "export_nle", last.work);
  await tick();
  // While the first job waits for its answer, the slot goes to the next in line.
  assert.deepEqual(trace, ["later start"]);
  answer();
  await tick();
  const waiting = jobs.get(outer.id);
  assert.equal(waiting?.status, "running");
  assert.equal(waiting?.stageLabel, "Waiting for 1 job to finish");
  assert.equal(jobs.get(jLast.id)?.queuePosition, 2);
  later.release();
  await jobs.wait(outer.id, 2000);
  await tick();
  assert.deepEqual(trace, ["later start", "later end", "outer renders", "last start"]);
  last.release();
  await Promise.all([jLater, jLast].map((j) => jobs.wait(j.id, 2000)));
});

test("a job cancelled while it waits to get its slot back stops without taking one", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  let answer!: () => void;
  const asked = new Promise<void>((resolve) => (answer = resolve));
  const other = held(trace, "other");
  const outer = jobs.start("p", "agent_run", async () => {
    await withoutHeavySlot(() => asked);
    trace.push("outer renders");
  });
  await tick();
  const jOther = jobs.start("q", "first_cut", other.work);
  await tick();
  answer();
  await tick();
  jobs.cancel(outer.id);
  assert.equal((await jobs.wait(outer.id, 2000)).status, "cancelled");
  assert.deepEqual(trace, ["other start"]);
  other.release();
  await jobs.wait(jOther.id, 2000);
  // The slot count is still right: one more heavy job runs, and only one.
  const x = held(trace, "x"), y = held(trace, "y");
  const jx = jobs.start("p", "video_op", x.work);
  const jy = jobs.start("p", "color_op", y.work);
  await tick();
  assert.deepEqual(trace.slice(2), ["x start"]);
  x.release();
  y.release();
  await Promise.all([jx, jy].map((j) => jobs.wait(j.id, 2000)));
});

test("outside work that fails is reported at once, not after the jobs that took the slot", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  let fail!: (e: Error) => void;
  const asked = new Promise<void>((_, reject) => (fail = reject));
  const other = held(trace, "other");
  const outer = jobs.start("p", "agent_run", () => withoutHeavySlot(() => asked));
  await tick();
  const jOther = jobs.start("q", "first_cut", other.work);
  await tick();
  fail(new Error("the AI app is not signed in"));
  const done = await jobs.wait(outer.id, 1000);
  assert.equal(done.status, "failed");
  assert.equal(done.error, "the AI app is not signed in");
  assert.equal(jobs.get(jOther.id)?.status, "running");
  other.release();
  await jobs.wait(jOther.id, 2000);
});

test("a setup job runs heavy work inline without a slot, so it never waits for a render", async () => {
  const jobs = new JobRunner({ env: {} });
  const trace: string[] = [];
  const render = held(trace, "render");
  const jr = jobs.start("p", "render_plan", render.work);
  await tick();
  // The one-command setup renders its sample cut inside the setup job, with no job of its own.
  const setup = jobs.start("setup", "setup_tool", async () => {
    trace.push("setup sample cut");
  });
  assert.equal((await jobs.wait(setup.id, 1000)).status, "succeeded");
  assert.deepEqual(trace, ["render start", "setup sample cut"]);
  render.release();
  await jobs.wait(jr.id, 2000);
});

// The stand-in AI app is a shell script that calls the server back, so this check runs where sh and curl exist.
test("an AI pass inside a heavy job can start a render through the server and wait for it", { skip: process.platform === "win32" }, async () => {
  const home = mkdtempSync(path.join(root, "pass-"));
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(home, ".claude.json"), "{}");
  // Wait for the job named in VIBE_TEST_INNER to finish, the way an AI app polls a render it started.
  writeFileSync(path.join(bin, "claude"), `#!/bin/sh
i=0
while [ $i -lt 100 ]; do
  if curl -s "$VIBE_TEST_URL/api/jobs/$(cat "$VIBE_TEST_INNER")" | grep -q '"status":"succeeded"'; then
    echo '{"type":"result","result":"inner done"}'
    exit 0
  fi
  i=$((i+1))
  sleep 0.1
done
echo '{"type":"result","result":"inner never ran"}'
`, { mode: 0o755 });
  const paths = resolvePaths({ home, userHome: home });
  const server = await startServer({ port: 0, paths, announce: false });
  const innerFile = path.join(home, "inner-id");
  process.env.VIBE_TEST_URL = server.url;
  process.env.VIBE_TEST_INNER = innerFile;
  try {
    const { jobs } = server.ctx;
    let reply = "";
    const outer = jobs.start("p", "agent_run", async (j) => {
      // The render the AI app asks for arrives while the outer job is still running.
      const inner = jobs.start("p", "render_plan", async () => undefined);
      writeFileSync(innerFile, inner.id);
      reply = await runAgent("claude", "revise", paths, { cwd: home, signal: j.signal, envPath: `${bin}${path.delimiter}/bin${path.delimiter}/usr/bin` });
    });
    const done = await jobs.wait(outer.id, 20_000);
    assert.equal(done.status, "succeeded", done.error);
    assert.equal(reply, "inner done");
  } finally {
    delete process.env.VIBE_TEST_URL;
    delete process.env.VIBE_TEST_INNER;
    await server.close();
  }
});
