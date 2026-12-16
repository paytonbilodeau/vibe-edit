import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobStatus } from "@vibe-edit/shared";
import { activeJobs, indexJob, unconfirmed } from "../src/jobIndex.ts";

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
