import { pictureOptions } from "./media.js";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { JobStatus } from "@vibe-edit/shared";
import type { VibeApi } from "./client.js";
import type { ToolDef } from "./tools.js";

export const JOB_HINT = 'Use vibe_job { action: "wait", jobId } until the job finishes.';

/** A poll reply: the last log lines, and the times an agent needs to estimate what is left. */
export function slimJob({ id, projectId, kind, status, progressPct, stageLabel, startedAt, finishedAt, logs, result, error, exportWarning, interrupted, queuePosition, outputMissing, resultTrimmed }: JobStatus) {
  return { id, projectId, kind, status, progressPct, stageLabel, startedAt, finishedAt, logs: logs.slice(-3), result, error, exportWarning, interrupted, queuePosition, outputMissing, resultTrimmed };
}

export async function readJob(api: VibeApi, id: string) {
  const { job } = await api.request<{ job: JobStatus }>("GET", `/api/jobs/${encodeURIComponent(id)}`);
  return slimJob(job);
}

export const JOB_TOOLS: ToolDef[] = [{
  name: "vibe_job",
  description: "Wait for a job, check status, cancel it or list jobs. Repeat wait while running.",
  inputSchema: {
    ...pictureOptions,
    action: z.enum(["wait", "status", "cancel", "list"]),
    jobId: z.string().min(1).optional().describe("Required except for list"),
    timeoutSec: z.number().positive().max(240).optional().describe("Wait only, default 50 seconds"),
    projectId: z.string().min(1).optional().describe("List only"),
    active: z.boolean().optional().describe("List queued and running jobs only"),
  },
  annotations: { title: "Manage jobs", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  detail: ["includeImage", "fullSize"],
  handler: async (api, a) => {
    if (a.action !== "wait" && a.timeoutSec !== undefined) throw new Error("Use timeoutSec only with wait.");
    if (a.action === "list") {
      if (a.jobId) throw new Error("Use status with jobId or omit jobId to list jobs.");
      const query = new URLSearchParams();
      if (a.projectId) query.set("projectId", String(a.projectId));
      if (a.active) query.set("active", "1");
      const { jobs } = await api.request<{ jobs: JobStatus[] }>("GET", "/api/jobs" + (query.size ? "?" + query : ""));
      return { jobs: jobs.map(slimJob) };
    }
    if (a.projectId || a.active !== undefined) throw new Error("Use projectId and active only with list.");
    if (!a.jobId) throw new Error("Pass jobId from the job or use list.");
    const id = String(a.jobId);
    if (a.action === "cancel") {
      const { job } = await api.request<{ job: JobStatus }>("POST", `/api/jobs/${encodeURIComponent(id)}/cancel`, {});
      return { job: slimJob(job) };
    }
    if (a.action === "status") return { job: await readJob(api, id) };
    const budget = Number(a.timeoutSec ?? 50) * 1000;
    const end = performance.now() + budget;
    let job: Awaited<ReturnType<typeof readJob>> | undefined;
    const controller = new AbortController();
    const deadline = sleep(budget, undefined, { signal: controller.signal }).catch(() => undefined);
    try {
      while (performance.now() < end) {
        const latest = await Promise.race([readJob(api, id), deadline]);
        if (!latest) break;
        job = latest;
        if (job.status !== "queued" && job.status !== "running") return { job };
        await Promise.race([sleep(1000, undefined, { signal: controller.signal }).catch(() => undefined), deadline]);
      }
      return { job: job ?? { id }, next: job ? "Still running. Call vibe_job wait again." : "No status yet. Call vibe_job wait again." };
    } finally {
      controller.abort();
    }
  },
}];
