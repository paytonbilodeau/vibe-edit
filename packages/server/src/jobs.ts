import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { JobStatus } from "@vibe-edit/shared";

const MAX_LOG_LINES = 400;

export interface JobContext {
  log(line: string): void;
  progress(pct: number, label?: string): void;
  job: JobStatus;
}

/** In-memory job runner. Every change is emitted as "job" so the WebSocket can broadcast it. */
export class JobRunner extends EventEmitter {
  private jobs = new Map<string, JobStatus>();

  get(id: string): JobStatus | undefined {
    return this.jobs.get(id);
  }

  list(projectId?: string): JobStatus[] {
    return [...this.jobs.values()].filter((j) => !projectId || j.projectId === projectId);
  }

  /** Create a job and run `work` in the background. Returns the queued job immediately. */
  start(projectId: string, kind: JobStatus["kind"], work: (ctx: JobContext) => Promise<void>): JobStatus {
    const job: JobStatus = {
      id: randomUUID(),
      projectId,
      kind,
      status: "queued",
      progressPct: 0,
      stageLabel: "Queued",
      logs: [],
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.emit("job", { ...job });
    const ctx: JobContext = {
      job,
      log: (line) => {
        job.logs.push(line);
        if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
        this.emit("job", { ...job, logs: [...job.logs] });
      },
      progress: (pct, label) => {
        job.progressPct = Math.max(job.progressPct, Math.min(100, Math.round(pct)));
        if (label) job.stageLabel = label;
        this.emit("job", { ...job, logs: [...job.logs] });
      },
    };
    queueMicrotask(async () => {
      job.status = "running";
      job.stageLabel = "Starting";
      this.emit("job", { ...job });
      try {
        await work(ctx);
        job.status = "succeeded";
        job.progressPct = 100;
        if (job.stageLabel === "Starting") job.stageLabel = "Done";
      } catch (err) {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        job.stageLabel = "Failed";
        job.logs.push(`ERROR ${job.error}`);
      }
      job.finishedAt = new Date().toISOString();
      this.emit("job", { ...job, logs: [...job.logs] });
    });
    return { ...job };
  }

  /** Resolve when the job leaves queued/running (used by CLI and tests). */
  wait(id: string, timeoutMs = 600_000): Promise<JobStatus> {
    return new Promise((resolve, reject) => {
      const done = (j: JobStatus) => j.status === "succeeded" || j.status === "failed";
      const current = this.jobs.get(id);
      if (current && done(current)) return resolve({ ...current });
      const timer = setTimeout(() => {
        this.off("job", onJob);
        reject(new Error(`job ${id} timed out`));
      }, timeoutMs);
      const onJob = (j: JobStatus) => {
        if (j.id === id && done(j)) {
          clearTimeout(timer);
          this.off("job", onJob);
          resolve(j);
        }
      };
      this.on("job", onJob);
    });
  }
}
