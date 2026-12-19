import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { interruptedJobsNote, type JobStatus } from "@vibe-edit/shared";
import { jobsFilePath, readJobRecords } from "../jobs-store.js";

const root = mkdtempSync(path.join(os.tmpdir(), "vibe-jobs-notes-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const job = (over: Partial<JobStatus>): JobStatus => ({
  id: "j", projectId: "demo", kind: "first_cut", status: "failed", progressPct: 10, stageLabel: "Interrupted", logs: [],
  startedAt: new Date(Date.now() - 120_000).toISOString(), finishedAt: new Date().toISOString(), interrupted: true, ...over,
});

test("the interrupted note names each job in plain words and stays silent when there is nothing to say", () => {
  assert.equal(interruptedJobsNote([]), null);
  assert.equal(interruptedJobsNote([job({ interrupted: undefined, error: "disk full" })]), null);
  assert.equal(interruptedJobsNote([job({})]), "1 job was interrupted by a restart: first cut on demo. Start it again.");
  assert.equal(
    interruptedJobsNote([job({}), job({ id: "k", kind: "render_plan", projectId: "talk" })]),
    "2 jobs were interrupted by a restart: first cut on demo, render on talk. Start them again.",
  );
  // Setup jobs belong to no project.
  assert.equal(interruptedJobsNote([job({ kind: "setup_tool", projectId: "setup" })]), "1 job was interrupted by a restart: setup. Start it again.");
  const many = ["a", "b", "c", "d", "e"].map((id) => job({ id, kind: "export_nle", projectId: id }));
  assert.equal(interruptedJobsNote(many), "5 jobs were interrupted by a restart: export on a, export on b, export on c and 2 more. Start them again.");
  // Yesterday's news is dropped: only jobs found interrupted in the last 24 hours are named.
  const old = job({ finishedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
  assert.equal(interruptedJobsNote([old]), null);
});

/** A pid that no process holds: a child that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid!;
}

async function seededHome(name: string): Promise<string> {
  const home = mkdtempSync(path.join(root, `${name}-`));
  const owner = { pid: await deadPid(), token: "before-restart" };
  const base = { projectId: "demo", progressPct: 40, logs: [], startedAt: new Date(Date.now() - 60_000).toISOString(), owner };
  writeFileSync(jobsFilePath(home), JSON.stringify({ version: 1, jobs: [
    { ...base, id: "lost", kind: "first_cut", status: "running", stageLabel: "Transcribing" },
    { ...base, id: "fine", kind: "export_nle", status: "succeeded", stageLabel: "Done", finishedAt: new Date().toISOString() },
  ] }));
  return home;
}

test("reading the record for a report changes nothing on disk", async () => {
  const home = await seededHome("read");
  const before = readFileSync(jobsFilePath(home), "utf8");
  const jobs = readJobRecords(home);
  assert.deepEqual(jobs.map((j) => [j.id, j.status, j.interrupted ?? false]), [["lost", "failed", true], ["fine", "succeeded", false]]);
  assert.equal(readFileSync(jobsFilePath(home), "utf8"), before);
  assert.deepEqual(readJobRecords(path.join(root, "no-such-library")), []);
});

test("doctor says which jobs a restart interrupted, in text and in JSON", { skip: process.platform === "win32" && "POSIX shell only" }, async () => {
  const home = await seededHome("doctor");
  const userHome = path.join(home, "user");
  mkdirSync(userHome);
  const python = path.join(home, "fake-python");
  writeFileSync(python, `#!/bin/sh
echo '{"summary":{"ready":false,"state":"sound_only","nextFix":{"message":"No speech model.","command":"vibe-edit setup whisper --confirm"}},"tools":[],"groups":[],"encoders":[],"folders":{},"recommended":{"ids":[],"missing":[]},"platform":{},"aiPrompts":{}}'
`);
  chmodSync(python, 0o755);
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_USER_HOME: userHome, VIBE_EDIT_APP_DATA: path.join(home, "appdata"),
      VIBE_EDIT_NO_BROWSER: "1", HOME: userHome, VIBE_EDIT_PYTHON: python },
    encoding: "utf8",
  });
  const doctor = run(["doctor"]);
  assert.match(doctor.stdout, /^!! 1 job was interrupted by a restart: first cut on demo\. Start it again\.$/m);
  // The report still ends with its one fix line.
  assert.equal(doctor.stdout.match(/Fix:/g)?.length, 1);
  assert.match(doctor.stdout.trim(), /Fix: vibe-edit setup whisper --confirm$/);

  const report = JSON.parse(run(["doctor", "--json"]).stdout) as { interruptedJobs?: { note: string; jobs: Array<{ id: string; kind: string; projectId: string }> } };
  assert.equal(report.interruptedJobs?.note, "1 job was interrupted by a restart: first cut on demo. Start it again.");
  assert.deepEqual(report.interruptedJobs?.jobs.map((j) => [j.id, j.kind, j.projectId]), [["lost", "first_cut", "demo"]]);

  // A library with nothing interrupted says nothing about it.
  const clean = mkdtempSync(path.join(root, "clean-"));
  const quiet = spawnSync(process.execPath, [cli, "doctor"], {
    env: { ...process.env, VIBE_EDIT_HOME: clean, VIBE_EDIT_USER_HOME: userHome, VIBE_EDIT_APP_DATA: path.join(clean, "appdata"), VIBE_EDIT_NO_BROWSER: "1", HOME: userHome, VIBE_EDIT_PYTHON: python },
    encoding: "utf8",
  });
  assert.doesNotMatch(quiet.stdout, /interrupted/);
});
