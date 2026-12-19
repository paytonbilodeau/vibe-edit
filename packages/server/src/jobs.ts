import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { JobStatus } from "@vibe-edit/shared";
import { isTerminal, JobStore, recordToJob, type JobRecord } from "./jobs-store.js";

const MAX_LOG_LINES = 400;
const MAX_STORED_JOBS = 200;
/** Stage changes reach the job record at most this often. State changes are written at once. */
const STAGE_WRITE_MS = 1000;
/** After a failed write, try again this much later. */
const RETRY_WRITE_MS = 1000;
/** How often a wait looks at a job that another process is running. */
const FOREIGN_POLL_MS = 1000;

export interface JobContext {
  log(line: string): void;
  progress(pct: number, label?: string): void;
  signal: AbortSignal;
  job: JobStatus;
}

/** The refusal for work started while the server shuts down. */
export const CLOSING_MESSAGE = "Vibe Edit is closing. Start this again after it reopens.";

export interface JobRunnerOptions {
  /** The library folder. With it, jobs are recorded in `<home>/jobs.json` and are still known after a restart. */
  home?: string;
  /** Where the runner reports a problem with the job record. Defaults to the server log. */
  warn?: (message: string) => void;
}

/**
 * Job runner. Progress and batched logs are emitted as "job" so the WebSocket can broadcast it.
 * Jobs live in memory while they run. Given a library folder, their state is also kept in the job
 * record there (see jobs-store.ts), so a job id still answers after the server restarts.
 */
export class JobRunner extends EventEmitter {
  private jobs = new Map<string, JobStatus>();
  private previewMixes = new Map<string, string>();
  private controllers = new Map<string, AbortController>();
  private closedFlag = false;
  private readonly store?: JobStore;
  private writeTimer?: NodeJS.Timeout;

  constructor(opts: JobRunnerOptions = {}) {
    super();
    if (opts.home) {
      this.store = new JobStore({
        home: opts.home,
        owner: { pid: process.pid, token: randomUUID() },
        own: () => [...this.jobs.values()],
        warn: opts.warn ?? ((message) => console.error(`jobs: ${message}`)),
      });
    }
  }

  /** How many times this runner has written the job record (tests). */
  get fileWrites(): number {
    return this.store?.writes ?? 0;
  }

  /** Write the job record now. A failed write is retried later and never reaches the job. */
  private persist(): void {
    if (!this.store) return;
    clearTimeout(this.writeTimer);
    this.writeTimer = undefined;
    if (!this.store.save()) this.persistSoon(RETRY_WRITE_MS);
  }

  /** Write the job record within a second: stage changes are frequent, so they share one write. */
  private persistSoon(ms = STAGE_WRITE_MS): void {
    if (!this.store || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      // A retry with nothing in progress would only repeat the failure; the next job writes again.
      if (!this.store!.save() && [...this.jobs.values()].some((j) => !isTerminal(j.status))) this.persistSoon(RETRY_WRITE_MS);
    }, ms);
    this.writeTimer.unref();
  }

  /** A job this runner does not run: one from before a restart, or one another process holds. */
  private recorded(id: string): JobRecord | undefined {
    return this.store?.read().find((r) => r.id === id);
  }

  /** True once shutdown has begun. No job starts after that. */
  get closed(): boolean {
    return this.closedFlag;
  }

  /** Stop admitting jobs. Call before taking the list of jobs to cancel, so none starts in between. */
  close(): void {
    this.closedFlag = true;
  }

  /** A job by id: one this runner runs, or one from the job record (finished, interrupted, or running in another process). */
  get(id: string): JobStatus | undefined {
    const own = this.jobs.get(id);
    if (own) return own;
    const record = this.recorded(id);
    return record && recordToJob(record);
  }

  /**
   * Finished and interrupted jobs from the job record, then this runner's own jobs. A job that another
   * process is still running is answered by `get` only: callers stop, cancel and guard on this list.
   */
  list(projectId?: string): JobStatus[] {
    const past = (this.store?.read() ?? []).filter((r) => isTerminal(r.status) && !this.jobs.has(r.id)).map(recordToJob);
    return [...past, ...this.jobs.values()].filter((j) => !projectId || j.projectId === projectId);
  }

  activeWrite(projectId: string, kind: JobStatus["kind"], previewMix?: string): JobStatus | undefined {
    if (!projectId || kind === "inspect" || kind === "analysis" || kind === "setup_tool") return;
    // Different mix previews publish independent files. A final still owns the whole project.
    return [...this.jobs.values()].find((job) => job.projectId === projectId && job.kind === kind && !isTerminal(job.status) &&
      (!previewMix || !this.previewMixes.has(job.id) || this.previewMixes.get(job.id) === previewMix));
  }

  /** Cancel a queued or running job and abort any active child process cleanly. */
  cancel(id: string): JobStatus | null {
    const job = this.jobs.get(id);
    if (!job) {
      const record = this.recorded(id);
      if (!record) return null;
      if (!isTerminal(record.status)) throw new Error("This job runs in another Vibe Edit process. Stop it from the app or command that started it.");
      return recordToJob(record);
    }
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
          this.persistSoon();
          this.emit("job", { ...job, logs: job.logs.slice(-6) });
        } else scheduleLog();
      },
    };
    queueMicrotask(async () => {
      job.status = "running";
      if (!ctrl.signal.aborted) job.stageLabel = "Starting";
      this.persist();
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
      // On disk before anything that waits for the job resumes, so a process that exits next leaves the final state.
      this.persist();
      this.emit("job", { ...job, logs: [...job.logs] });
    });
    return { ...job };
  }

  /** Resolve when the job leaves queued/running (used by CLI and tests). A finished or interrupted job from the record resolves at once. */
  wait(id: string, timeoutMs = 600_000): Promise<JobStatus> {
    return new Promise((resolve, reject) => {
      const done = (j: JobStatus) => isTerminal(j.status);
      const current = this.jobs.get(id);
      if (current && done(current)) return resolve({ ...current });
      const record = current ? undefined : this.recorded(id);
      if (record && done(record)) return resolve(recordToJob(record));
      const finish = () => {
        clearTimeout(timer);
        clearInterval(poll);
        this.off("job", onJob);
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error(`job ${id} timed out`));
      }, timeoutMs);
      // A job another process runs sends no event here: read its record until it ends.
      const poll = record ? setInterval(() => {
        const latest = this.recorded(id);
        if (latest && !done(latest)) return;
        finish();
        if (latest) resolve(recordToJob(latest));
        else reject(new Error(`job ${id} is no longer recorded`));
      }, FOREIGN_POLL_MS) : undefined;
      const onJob = (j: JobStatus) => {
        if (j.id === id && done(j)) {
          finish();
          resolve(j);
        }
      };
      this.on("job", onJob);
    });
  }
}
