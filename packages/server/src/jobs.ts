import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { JobStatus } from "@vibe-edit/shared";

const MAX_LOG_LINES = 400;
const MAX_STORED_JOBS = 200;

export interface JobContext {
  log(line: string): void;
  progress(pct: number, label?: string): void;
  signal: AbortSignal;
  job: JobStatus;
}

const isTerminal = (s: JobStatus["status"]) => s === "succeeded" || s === "failed" || s === "cancelled";

/** The refusal for work started while the server shuts down. */
export const CLOSING_MESSAGE = "Vibe Edit is closing. Start this again after it reopens.";

/** In-memory job runner. Progress and batched logs are emitted as "job" so the WebSocket can broadcast it. */
export class JobRunner extends EventEmitter {
  private jobs = new Map<string, JobStatus>();
  private previewMixes = new Map<string, string>();
  private controllers = new Map<string, AbortController>();
  private closedFlag = false;

  /** True once shutdown has begun. No job starts after that. */
  get closed(): boolean {
    return this.closedFlag;
  }

  /** Stop admitting jobs. Call before taking the list of jobs to cancel, so none starts in between. */
  close(): void {
    this.closedFlag = true;
  }

  get(id: string): JobStatus | undefined {
    return this.jobs.get(id);
  }

  list(projectId?: string): JobStatus[] {
    return [...this.jobs.values()].filter((j) => !projectId || j.projectId === projectId);
  }

  activeWrite(projectId: string, kind: JobStatus["kind"], previewMix?: string): JobStatus | undefined {
    if (!projectId || kind === "inspect" || kind === "analysis" || kind === "setup_tool") return;
    // Different mix previews publish independent files. A final still owns the whole project.
    return this.list(projectId).find((job) => job.kind === kind && !isTerminal(job.status) &&
      (!previewMix || !this.previewMixes.has(job.id) || this.previewMixes.get(job.id) === previewMix));
  }

  /** Cancel a queued or running job and abort any active child process cleanly. */
  cancel(id: string): JobStatus | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (isTerminal(job.status)) return { ...job };
    const ctrl = this.controllers.get(id);
    if (ctrl && !ctrl.signal.aborted) {
      job.stageLabel = "Stopping...";
      ctrl.abort(new Error("Job cancelled"));
      this.emit("job", { ...job, logs: [...job.logs] });
    }
    return { ...job };
  }

  private prune(): void {
    if (this.jobs.size <= MAX_STORED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_STORED_JOBS) break;
      if (isTerminal(job.status)) this.jobs.delete(id);
    }
  }

  /** Create a job and run `work` in the background. Returns the queued job immediately. */
  start(projectId: string, kind: JobStatus["kind"], work: (ctx: JobContext) => Promise<void>, previewMix?: string): JobStatus {
    if (this.closedFlag) throw new Error(CLOSING_MESSAGE);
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
    const ctrl = new AbortController();
    this.jobs.set(job.id, job);
    if (previewMix) this.previewMixes.set(job.id, previewMix);
    this.controllers.set(job.id, ctrl);
    this.prune();
    this.emit("job", { ...job });
    let logTimer: NodeJS.Timeout | undefined;
    const scheduleLog = () => {
      logTimer ??= setTimeout(() => {
        logTimer = undefined;
        this.emit("job", { ...job, logs: job.logs.slice(-6) });
      }, 250);
    };
    const ctx: JobContext = {
      job,
      signal: ctrl.signal,
      log: (line) => {
        if (ctrl.signal.aborted) return;
        job.logs.push(line);
        if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
        scheduleLog();
      },
      progress: (pct, label) => {
        if (ctrl.signal.aborted) return;
        job.progressPct = Math.max(job.progressPct, Math.min(100, Math.round(pct)));
        // Local listeners use stage changes to coordinate work. Keep those synchronous.
        if (label && label !== job.stageLabel) {
          job.stageLabel = label;
          this.emit("job", { ...job, logs: job.logs.slice(-6) });
        } else scheduleLog();
      },
    };
    queueMicrotask(async () => {
      job.status = "running";
      if (!ctrl.signal.aborted) job.stageLabel = "Starting";
      this.emit("job", { ...job });
      try {
        ctrl.signal.throwIfAborted();
        await work(ctx);
        ctrl.signal.throwIfAborted();
        job.status = "succeeded";
        job.progressPct = 100;
        if (job.stageLabel === "Starting") job.stageLabel = "Done";
      } catch (err) {
        if (ctrl.signal.aborted) {
          job.status = "cancelled";
          job.stageLabel = "Stopped";
          job.logs.push("Stopped by user");
        } else {
          job.status = "failed";
          job.error = err instanceof Error ? err.message : String(err);
          job.stageLabel = "Failed";
          job.logs.push(`ERROR ${job.error}`);
        }
      } finally {
        clearTimeout(logTimer);
        this.previewMixes.delete(job.id);
        this.controllers.delete(job.id);
      }
      job.finishedAt = new Date().toISOString();
      this.emit("job", { ...job, logs: [...job.logs] });
    });
    return { ...job };
  }

  /** Resolve when the job leaves queued/running (used by CLI and tests). */
  wait(id: string, timeoutMs = 600_000): Promise<JobStatus> {
    return new Promise((resolve, reject) => {
      const done = (j: JobStatus) => isTerminal(j.status);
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
