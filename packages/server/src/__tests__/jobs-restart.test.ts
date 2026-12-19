import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { JobStatus } from "@vibe-edit/shared";
import { createApp, createContext } from "../app.js";
import { JobRunner } from "../jobs.js";
import { INTERRUPTED_MESSAGE, JobStore, jobsFilePath, readJobRecords, type JobRecord } from "../jobs-store.js";
import { resolvePaths } from "../paths.js";
import { startServer } from "../server.js";

const root = mkdtempSync(path.join(os.tmpdir(), "vibe-jobs-restart-"));
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const freshHome = (name: string) => mkdtempSync(path.join(root, `${name}-`));
const readFile = (home: string) => JSON.parse(readFileSync(jobsFilePath(home), "utf8")) as { version: number; jobs: JobRecord[] };
const quiet = () => undefined;

/** A pid that no process holds: a child that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid!;
}

function record(over: Partial<JobRecord>): JobRecord {
  return {
    id: "job-1", projectId: "demo", kind: "first_cut", status: "running", progressPct: 40, stageLabel: "Rendering",
    logs: ["one", "two"], startedAt: new Date(Date.now() - 60_000).toISOString(), ...over,
  };
}

function seed(home: string, jobs: JobRecord[]) {
  mkdirSync(home, { recursive: true });
  writeFileSync(jobsFilePath(home), JSON.stringify({ version: 1, jobs }));
}

test("a finished job is still known, with its result, after a restart", async () => {
  const home = freshHome("finished");
  const output = path.join(home, "final.mp4");
  writeFileSync(output, "x");
  const first = new JobRunner({ home });
  const started = first.start("demo", "export_nle", async (j) => {
    j.log("writing");
    j.progress(60, "Encoding");
    j.job.result = { outputPath: output, sizeBytes: 1 };
  });
  const done = await first.wait(started.id, 2000);
  assert.equal(done.status, "succeeded");

  const second = new JobRunner({ home });
  const again = second.get(started.id);
  assert.ok(again, "the new runner knows the job");
  assert.equal(again.status, "succeeded");
  assert.equal(again.kind, "export_nle");
  assert.equal(again.projectId, "demo");
  assert.equal(again.progressPct, 100);
  assert.deepEqual(again.result, { outputPath: output, sizeBytes: 1 });
  assert.equal(again.interrupted, undefined);
  assert.equal(again.outputMissing, undefined);
  assert.ok(again.finishedAt);
  assert.ok(again.logs.includes("writing"));
  assert.ok(second.list("demo").some((j) => j.id === started.id), "the list shows it too");
  assert.equal((await second.wait(started.id, 50)).status, "succeeded");
});

test("a restored result that names a missing file says so instead of pointing at it", async () => {
  const home = freshHome("missing");
  const output = path.join(home, "gone.mp4");
  writeFileSync(output, "x");
  const first = new JobRunner({ home });
  const started = first.start("demo", "export_nle", async (j) => {
    j.job.result = { outputPath: output, versionId: "v2" };
  });
  await first.wait(started.id, 2000);
  rmSync(output);

  const again = new JobRunner({ home }).get(started.id);
  assert.ok(again);
  assert.equal(again.status, "succeeded");
  assert.match(again.outputMissing ?? "", /no longer/);
  assert.ok(again.outputMissing?.includes(output));
  assert.deepEqual(again.result, { versionId: "v2" });
});

test("a job left running by a process that is gone comes back failed and interrupted", async () => {
  const home = freshHome("dead");
  seed(home, [
    record({ id: "was-running", owner: { pid: await deadPid(), token: "old" } }),
    record({ id: "was-queued", status: "queued", stageLabel: "Queued", owner: { pid: await deadPid(), token: "old" } }),
  ]);
  const runner = new JobRunner({ home });
  for (const id of ["was-running", "was-queued"]) {
    const job = runner.get(id);
    assert.ok(job);
    assert.equal(job.status, "failed");
    assert.equal(job.interrupted, true);
    assert.equal(job.error, INTERRUPTED_MESSAGE);
    assert.ok(job.finishedAt);
  }
  assert.match(INTERRUPTED_MESSAGE, /restarted while this was running/);
  // A wait returns at once instead of running out its time.
  const began = Date.now();
  assert.equal((await runner.wait("was-running", 5000)).interrupted, true);
  assert.ok(Date.now() - began < 500);
  // The new state is on disk, so the next process reads the same answer.
  const onDisk = readFile(home).jobs.find((j) => j.id === "was-running");
  assert.equal(onDisk?.status, "failed");
  assert.equal(onDisk?.interrupted, true);
});

test("a record from an earlier start of this same process id is interrupted too", () => {
  const home = freshHome("samepid");
  seed(home, [record({ owner: { pid: process.pid, token: "an-earlier-start" } })]);
  const job = new JobRunner({ home }).get("job-1");
  assert.equal(job?.status, "failed");
  assert.equal(job?.interrupted, true);
});

test("two processes share the file: a live owner's job is left alone until that owner is gone", async () => {
  const home = freshHome("shared");
  const jobsModule = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "jobs.js");
  const script = `
    import { JobRunner } from ${JSON.stringify(jobsModule)};
    const runner = new JobRunner({ home: ${JSON.stringify(home)} });
    const job = runner.start("demo", "first_cut", () => new Promise(() => undefined));
    setTimeout(() => console.log(job.id), 50);
    setInterval(() => undefined, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const otherId = await new Promise<string>((resolve, reject) => {
    child.stdout.setEncoding("utf8").once("data", (d: string) => resolve(d.trim()));
    child.once("exit", () => reject(new Error("the second process stopped early")));
  });

  const mine = new JobRunner({ home });
  const seen = mine.get(otherId);
  assert.equal(seen?.status, "running");
  assert.equal(seen?.interrupted, undefined);
  // Jobs this runner does not run are never listed as active: shutdown and edit guards act on the list.
  assert.equal(mine.list().some((j) => j.id === otherId), false);
  assert.throws(() => mine.cancel(otherId), /another Vibe Edit process/);

  // Writing from this process keeps the other process's record and does not corrupt the file.
  const own = mine.start("demo", "analysis", async () => undefined);
  await mine.wait(own.id, 2000);
  const file = readFile(home);
  assert.equal(file.jobs.find((j) => j.id === otherId)?.status, "running");
  assert.equal(file.jobs.find((j) => j.id === own.id)?.status, "succeeded");

  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  const after = mine.get(otherId);
  assert.equal(after?.status, "failed");
  assert.equal(after?.interrupted, true);
  assert.ok(mine.list().some((j) => j.id === otherId), "an interrupted job is listed");
});

test("two runners writing at once keep every record", async () => {
  const home = freshHome("both");
  const a = new JobRunner({ home });
  const b = new JobRunner({ home });
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    ids.push(a.start("p", "analysis", async () => undefined).id);
    ids.push(b.start("p", "analysis", async () => undefined).id);
  }
  await Promise.all(ids.map((id, i) => (i % 2 ? b : a).wait(id, 2000)));
  const onDisk = readFile(home).jobs;
  for (const id of ids) assert.equal(onDisk.find((j) => j.id === id)?.status, "succeeded");
  assert.equal(onDisk.some((j) => j.interrupted), false);
});

test("two processes writing at the same moment lose no record and leave valid JSON", async () => {
  const home = freshHome("race");
  const jobsModule = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "jobs.js");
  const each = 40;
  const script = `
    import { JobRunner } from ${JSON.stringify(jobsModule)};
    const runner = new JobRunner({ home: ${JSON.stringify(home)} });
    const ids = [];
    for (let i = 0; i < ${each}; i++) ids.push(runner.start(process.argv[1], "analysis", async (j) => j.progress(50, "Half")).id);
    for (const id of ids) await runner.wait(id, 20000);
  `;
  const run = (name: string) => new Promise<number | null>((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, name], { stdio: ["ignore", "ignore", "inherit"] });
    children.push(child);
    child.once("exit", resolve);
  });
  assert.deepEqual(await Promise.all([run("left"), run("right"), run("third")]), [0, 0, 0]);
  const onDisk = readFile(home).jobs;
  for (const name of ["left", "right", "third"]) {
    const mine = onDisk.filter((j) => j.projectId === name);
    assert.equal(mine.length, each, `${name} kept every record`);
    assert.ok(mine.every((j) => j.status === "succeeded"));
  }
  assert.equal(existsSync(`${jobsFilePath(home)}.lock`), false, "no lock is left behind");
});

test("a damaged file is ignored with one warning and replaced on the next write", async () => {
  const home = freshHome("damaged");
  mkdirSync(home, { recursive: true });
  writeFileSync(jobsFilePath(home), '{"version":1,"jobs":[{"id":"half');
  const warnings: string[] = [];
  const runner = new JobRunner({ home, warn: (m) => warnings.push(m) });
  assert.deepEqual(runner.list(), []);
  assert.equal(runner.get("half"), undefined);
  runner.list();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not be read/);

  const job = runner.start("p", "analysis", async () => undefined);
  await runner.wait(job.id, 2000);
  assert.equal(readFile(home).jobs.find((j) => j.id === job.id)?.status, "succeeded");
  assert.equal(warnings.length, 1);
});

test("the file keeps at most 200 jobs, drops the oldest finished first and forgets jobs older than 14 days", async () => {
  const home = freshHome("cap");
  const day = 24 * 60 * 60 * 1000;
  const at = (ms: number) => new Date(Date.now() - ms).toISOString();
  const old = Array.from({ length: 230 }, (_, i) => record({
    id: `old-${i}`, status: "succeeded", stageLabel: "Done", progressPct: 100,
    startedAt: at(2 * day - i * 1000), finishedAt: at(2 * day - i * 1000 - 500), owner: { pid: 1, token: "gone" },
  }));
  const ancient = record({ id: "ancient", status: "failed", startedAt: at(15 * day), finishedAt: at(15 * day), owner: { pid: 1, token: "gone" } });
  seed(home, [ancient, ...old]);
  assert.equal(readJobRecords(home).length, 200);
  assert.equal(new JobRunner({ home }).get("ancient"), undefined);
  const runner = new JobRunner({ home });
  const job = runner.start("p", "analysis", async () => undefined);
  await runner.wait(job.id, 2000);

  const onDisk = readFile(home).jobs;
  assert.equal(onDisk.length, 200);
  assert.equal(onDisk.some((j) => j.id === "ancient"), false, "older than 14 days");
  assert.ok(onDisk.some((j) => j.id === job.id), "the newest job is kept");
  assert.ok(onDisk.some((j) => j.id === "old-229"), "newer finished jobs are kept");
  assert.equal(onDisk.some((j) => j.id === "old-0"), false, "the oldest finished job goes first");
  assert.equal(runner.get("ancient"), undefined);
});

test("a write that fails never fails the job and warns once", async () => {
  const parent = freshHome("nowrite");
  const blocker = path.join(parent, "not-a-folder");
  writeFileSync(blocker, "x");
  const warnings: string[] = [];
  // The library path is a file, so the record can never be written.
  const runner = new JobRunner({ home: path.join(blocker, "library"), warn: (m) => warnings.push(m) });
  for (let i = 0; i < 3; i++) {
    const job = runner.start("p", "analysis", async (j) => j.progress(50, `Step ${i}`));
    assert.equal((await runner.wait(job.id, 2000)).status, "succeeded");
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not be saved/);
});

test("the file is written on state changes and at most once a second for stage changes, never per log line", async () => {
  const home = freshHome("writes");
  const runner = new JobRunner({ home });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const job = runner.start("p", "analysis", async (j) => {
    for (let i = 0; i < 200; i++) {
      j.log(`line ${i}`);
      j.progress(i / 4, `Stage ${i}`);
    }
    await held;
  });
  await delay(60);
  assert.equal(readFile(home).jobs.find((j) => j.id === job.id)?.status, "running");
  const early = runner.fileWrites;
  assert.ok(early <= 2, `started with ${early} writes`);
  await delay(1150);
  assert.equal(runner.fileWrites, early + 1, "one write for all the stage changes of that second");
  assert.equal(readFile(home).jobs.find((j) => j.id === job.id)?.stageLabel, "Stage 199");
  release();
  await runner.wait(job.id, 2000);
  assert.equal(runner.fileWrites, early + 2);
  const saved = readFile(home).jobs.find((j) => j.id === job.id);
  assert.equal(saved?.status, "succeeded");
  assert.ok((saved?.logs.length ?? 99) <= 6, "only the last few log lines are stored");
});

test("the job routes answer from the record after a restart, and an unknown id is still a 404", async () => {
  const home = freshHome("routes");
  seed(home, [
    record({ id: "lost", owner: { pid: await deadPid(), token: "old" } }),
    record({ id: "kept", status: "succeeded", stageLabel: "Done", progressPct: 100, finishedAt: new Date().toISOString(), result: { versionId: "v3" } }),
  ]);
  const app = createApp(createContext(resolvePaths({ home, userHome: home }), 0));

  const lost = await app.request("/api/jobs/lost");
  assert.equal(lost.status, 200);
  const { job } = (await lost.json()) as { job: JobStatus };
  assert.equal(job.status, "failed");
  assert.equal(job.interrupted, true);
  assert.equal(job.error, INTERRUPTED_MESSAGE);

  const kept = (await (await app.request("/api/jobs/kept")).json()) as { job: JobStatus };
  assert.deepEqual(kept.job.result, { versionId: "v3" });

  const list = (await (await app.request("/api/jobs?projectId=demo")).json()) as { jobs: JobStatus[] };
  assert.deepEqual(list.jobs.map((j) => j.id).sort(), ["kept", "lost"]);
  assert.deepEqual(((await (await app.request("/api/jobs?active=1")).json()) as { jobs: JobStatus[] }).jobs, []);

  const stopped = await app.request("/api/jobs/lost/cancel", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
  assert.equal(stopped.status, 200);
  assert.equal(((await stopped.json()) as { job: JobStatus }).job.interrupted, true);

  const unknown = await app.request("/api/jobs/never-existed");
  assert.equal(unknown.status, 404);
  const message = ((await unknown.json()) as { error: string }).error;
  assert.match(message, /not found/);
  assert.doesNotMatch(message, /restart/i);
});

test("a clean close records running jobs as cancelled, not interrupted", async () => {
  const home = freshHome("close");
  const server = await startServer({ port: 0, paths: resolvePaths({ home, userHome: home }), announce: false });
  const job = server.ctx.jobs.start("demo", "analysis", (j) => new Promise<void>((resolve, reject) => {
    j.signal.addEventListener("abort", () => reject(j.signal.reason));
  }));
  await delay(20);
  await server.close();
  assert.ok(existsSync(jobsFilePath(home)));
  const saved = readFile(home).jobs.find((j) => j.id === job.id);
  assert.equal(saved?.status, "cancelled");
  assert.equal(saved?.interrupted, undefined);

  const again = new JobRunner({ home }).get(job.id);
  assert.equal(again?.status, "cancelled");
  assert.equal(again?.interrupted, undefined);
});

test("list(projectId) checks output files only for the requested project and includes its live jobs", async (t) => {
  const home = freshHome("filter");
  const other = path.join(home, "other.mp4");
  seed(home, [
    record({ id: "mine", status: "succeeded", result: { outputPath: path.join(home, "mine.mp4") } }),
    record({ id: "other", projectId: "other", status: "succeeded", result: { outputPath: other } }),
  ]);
  const runner = new JobRunner({ home });
  const live = runner.start("demo", "inspect", async () => undefined);
  const unrelated = runner.start("other", "inspect", async () => undefined);
  const check = t.mock.method(fs, "existsSync");
  syncBuiltinESMExports();
  try {
    const jobs = runner.list("demo");
    assert.deepEqual(jobs.map((j) => j.id), ["mine", live.id]);
    assert.ok(jobs[0].outputMissing);
    assert.ok(!check.mock.calls.some((c) => c.arguments[0] === other));
  } finally {
    check.mock.restore();
    syncBuiltinESMExports();
  }
  await Promise.all([runner.wait(live.id), runner.wait(unrelated.id)]);
});

test("busy renames retry within bounds, preserve the last good file and clean up", (t) => {
  const home = freshHome("rename");
  const warnings: string[] = [];
  const job = record({});
  const store = new JobStore({ home, owner: { pid: process.pid, token: "rename" }, own: () => [job], warn: (m) => warnings.push(m) });
  const rename = fs.renameSync;
  let failures = ["EPERM", "EACCES", "EBUSY"];
  const swap = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const code = failures.shift();
    if (code) throw Object.assign(new Error(code), { code });
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.ok(store.save());
    assert.equal(swap.mock.callCount(), 4);
    assert.equal(warnings.length, 0);
    job.status = "succeeded";
    failures = Array(5).fill("EBUSY");
    assert.equal(store.save(), false);
    assert.equal(swap.mock.callCount(), 8);
    failures = ["EIO"];
    assert.equal(store.save(), false);
    assert.equal(swap.mock.callCount(), 9);
    assert.equal(warnings.length, 1);
    assert.deepEqual(fs.readdirSync(home), ["jobs.json"]);
    assert.equal(readFile(home).jobs[0].status, "running");
    assert.ok(store.save());
    assert.equal(readFile(home).jobs[0].status, "succeeded");
  } finally {
    swap.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a lock cleanup error warns without escaping the store", (t) => {
  const home = freshHome("cleanup");
  const warnings: string[] = [];
  const store = new JobStore({ home, owner: { pid: process.pid, token: "cleanup" }, own: () => [], warn: (m) => warnings.push(m) });
  const remove = t.mock.method(fs, "rmSync", () => { throw new Error("locked"); });
  syncBuiltinESMExports();
  try {
    assert.ok(store.save());
    assert.equal(warnings.length, 1);
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
  }
});
