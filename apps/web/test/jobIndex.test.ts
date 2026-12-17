import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobStatus } from "@vibe-edit/shared";
import { acceptWarning, activeJobs, checkRunningWork, indexJob, installRequest, restartWarning, unconfirmed, type RestartWarning } from "../src/jobIndex.ts";

const job = (id: string, status: JobStatus["status"], progressPct = 0): JobStatus => ({
  id, projectId: "p1", kind: "export_nle", status, progressPct, stageLabel: status, logs: [], startedAt: "2026-01-01T00:00:00Z",
});

test("two jobs on one project are both kept, so a restart still sees the second", () => {
  let all = indexJob({}, job("a", "running", 10));
  all = indexJob(all, job("b", "running", 5));
  all = indexJob(all, job("a", "succeeded", 100));
  assert.deepEqual(activeJobs(all).map((j) => j.id), ["b"]);
});

test("a late poll cannot revive a finished job or step a job backward", () => {
  let all = indexJob({}, job("a", "running", 60));
  all = indexJob(all, job("a", "running", 40));
  assert.equal(all.a.progressPct, 60);
  all = indexJob(all, job("a", "cancelled", 60));
  all = indexJob(all, job("a", "running", 70));
  assert.equal(all.a.status, "cancelled");
  assert.deepEqual(activeJobs(all), []);
});

test("old finished jobs are dropped and running ones are always kept", () => {
  let all = indexJob({}, job("keep", "running"));
  for (let i = 0; i < 150; i++) all = indexJob(all, job(`done${i}`, "succeeded", 100));
  assert.ok(all.keep);
  assert.ok(Object.keys(all).length <= 101);
});

test("restart asks again for work that started after the person confirmed", () => {
  assert.deepEqual(unconfirmed(["a", "b"], ["a", "b"]), []);
  assert.deepEqual(unconfirmed(["a", "c"], ["a", "b"]), ["c"]);
  assert.deepEqual(unconfirmed(["a"], []), ["a"]);
});

test("a failed or slow check of running work is never read as no work", async () => {
  assert.deepEqual(await checkRunningWork(async () => [job("a", "running"), job("b", "succeeded")]), ["a"]);
  assert.deepEqual(await checkRunningWork(async () => []), []);
  assert.equal(await checkRunningWork(async () => { throw new Error("Local service returned 500 for jobs?active=1"); }), null);
  assert.equal(await checkRunningWork(() => new Promise(() => undefined), 20), null);
  assert.equal(await checkRunningWork(async () => ({ error: "not found" }) as unknown as JobStatus[]), null);
});

test("restart asks first when running work could not be checked", () => {
  const unchecked = { jobs: [], checked: false };
  assert.deepEqual(restartWarning(null, null, false), unchecked);
  // Even after the person agreed to interrupt known jobs, a failed check asks again.
  assert.deepEqual(restartWarning(null, { jobs: ["a"], checked: true }, false), unchecked);
  // Restart anyway on that warning goes ahead without a list.
  assert.equal(restartWarning(null, unchecked, false), null);
  // A later successful check still asks about work it finds.
  assert.deepEqual(restartWarning(["a"], unchecked, false), { jobs: ["a"], checked: true });
  assert.equal(restartWarning([], unchecked, false), null);
  assert.deepEqual(restartWarning([], null, true), { jobs: [], checked: true });
  assert.equal(restartWarning([], null, false), null);
  assert.equal(restartWarning(["a"], { jobs: ["a"], checked: true }, true), null);
  assert.deepEqual(restartWarning(["a", "b"], { jobs: ["a"], checked: true }, false), { jobs: ["a", "b"], checked: true });
});

test("Restart anyway on the unchecked warning reaches the app even when the Studio's next check succeeds", () => {
  // The app's own check keeps timing out, so it answers each install with the unchecked warning.
  const unchecked = { jobs: [], checked: false };
  let accepted = acceptWarning(null, unchecked);
  // The Studio's next check works and finds nothing running: the install goes ahead with that acceptance.
  assert.equal(restartWarning([], accepted, false), null);
  assert.deepEqual(installRequest([], accepted), { confirmed: [], unchecked: true });
  // Agreeing to a known job and then to the unchecked warning keeps both answers.
  accepted = acceptWarning(acceptWarning(null, { jobs: ["a"], checked: true }), unchecked);
  assert.equal(restartWarning(["a"], accepted, false), null);
  assert.deepEqual(installRequest(["a"], accepted), { confirmed: ["a"], unchecked: true });
  // A job found later still asks again.
  assert.deepEqual(restartWarning(["a", "b"], accepted, false), { jobs: ["a", "b"], checked: true });
  // A plain Restart has nothing accepted yet.
  assert.deepEqual(installRequest([], null), { confirmed: [], unchecked: false });
  assert.deepEqual(installRequest(["a"], { jobs: ["a"], checked: true }), { confirmed: ["a"], unchecked: false });
});

test("a job only the app can see is asked about once, and Restart anyway on it goes ahead", () => {
  // The Studio cannot check its jobs, and the app keeps finding job a until the request lists it.
  const app = (req: { confirmed: string[]; unchecked: boolean }) =>
    req.confirmed.includes("a") ? null : { jobs: ["a"], checked: true };
  // Restart: the Studio asks first because it could not check.
  let accepted: RestartWarning | null = null;
  const unchecked = restartWarning(null, accepted, false)!;
  assert.deepEqual(unchecked, { jobs: [], checked: false });
  // Restart anyway: the app finds job a and asks about it.
  accepted = acceptWarning(accepted, unchecked);
  assert.equal(restartWarning(null, accepted, false), null);
  const blocked = app(installRequest(null, accepted))!;
  assert.deepEqual(blocked, { jobs: ["a"], checked: true });
  // Restart anyway on job a: the restart goes ahead, whether the Studio's check fails or finds nothing.
  accepted = acceptWarning(accepted, blocked);
  assert.equal(restartWarning(null, accepted, false), null);
  assert.deepEqual(installRequest(null, accepted), { confirmed: ["a"], unchecked: true });
  assert.equal(app(installRequest(null, accepted)), null);
  assert.equal(restartWarning([], accepted, false), null);
  assert.equal(app(installRequest([], accepted)), null);
  // A job found after that still asks, and a fresh Restart starts with nothing accepted.
  assert.deepEqual(restartWarning(["a", "b"], accepted, false), { jobs: ["a", "b"], checked: true });
  assert.deepEqual(installRequest(null, null), { confirmed: [], unchecked: true });
});
