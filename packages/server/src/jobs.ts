import { AsyncLocalStorage } from "node:async_hooks";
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

/**
 * Which jobs wait their turn. A heavy job encodes video or runs the speech model over the length of
 * a recording; two at once fight for the same processor and each takes several times longer, so they
 * run one at a time (VIBE_EDIT_MAX_HEAVY_JOBS raises that). A light job starts at once.
 */
const JOB_WEIGHT: Record<JobStatus["kind"], "heavy" | "light"> = {
  first_cut: "heavy", // transcribes with the speech model, then renders the cut
  apply_cut_feedback: "heavy", // renders the next cut; the slot is free while it asks an AI app
  master_audio_color: "heavy", // masters sound and colour over the whole cut and encodes the master
  render_motion: "heavy", // renders graphics (canvas, HTML, Blender) and composites them
  render_plan: "heavy", // edit plan previews and finals; a preview covers its edit plus padding, with no upper limit
  export_nle: "heavy", // MP4, ProRes and stem exports encode; the text formats share the kind and take seconds once started
  video_op: "heavy", // reframe, picture in picture, transitions, speed, burned captions, clips: each encodes
  color_op: "heavy", // a grade encodes the whole picture
  audio_op: "heavy", // ducking and even levels rewrite the whole file (sound encoded, picture copied)
  agent_run: "heavy", // asks an AI app (slot free meanwhile), then renders the revised graphics
  make: "heavy", // runs first cut, lock and master, and MP4 export inline in one job
  plan_beats: "light", // plans beats and may ask an AI app; nothing is encoded
  import_media: "light", // downloads and page captures: waits on the network
  generate_media: "light", // narration: one short speech clip
  setup_tool: "light", // installs and starter checks: network and disk, plus a three second test plate
  inspect: "light", // reads one file
  analysis: "light", // measures; done in seconds
};

export const isHeavyKind = (kind: JobStatus["kind"]): boolean => JOB_WEIGHT[kind] === "heavy";

export const MAX_HEAVY_JOBS_ENV = "VIBE_EDIT_MAX_HEAVY_JOBS";

/** How many heavy jobs run at once: VIBE_EDIT_MAX_HEAVY_JOBS, a whole number from 1 to 4. Anything else means 1, with a warning. */
export function heavyJobLimit(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = () => undefined): number {
  const raw = env[MAX_HEAVY_JOBS_ENV]?.trim();
  if (!raw) return 1;
  if (/^[1-4]$/.test(raw)) return Number(raw);
  warn(`${MAX_HEAVY_JOBS_ENV} is "${raw}". Use a whole number from 1 to 4. Running one heavy job at a time.`);
  return 1;
}

const waitingLabel = (ahead: number) => `Waiting for ${ahead} job${ahead === 1 ? "" : "s"} to finish`;

/** A job's hold on one heavy slot. */
interface Slot {
  job: JobStatus;
  holding: boolean;
}

/** Something waiting for a heavy slot: a job that has not started, or a running job coming back from outside work. */
interface Waiter {
  slot: Slot;
  /** True for a job that has not started yet. */
  fresh: boolean;
  grant: () => void;
  /** The stage the job showed before it began to wait. */
  stageBefore: string;
}

interface SlotHandle {
  holding(): boolean;
  release(): void;
  /** Take a slot again, ahead of jobs that have not started. Rejects when the job is cancelled meanwhile. */
  reacquire(): Promise<void>;
  /** Take a slot again only when one is free right now. */
  retake(): void;
}

const currentSlot = new AsyncLocalStorage<SlotHandle>();

/**
 * Run `fn` without holding a heavy slot. For the part of a job that only waits on work outside the
 * queue, such as an AI app answering: that app may start jobs of its own through the tools and wait
 * for them, and with the slot held they would never start. When `fn` returns, the job takes the next
 * free slot ahead of jobs that have not started. When `fn` fails, the error is reported at once.
 * Outside a heavy job this only calls `fn`.
 */
export async function withoutHeavySlot<T>(fn: () => Promise<T>): Promise<T> {
  const slot = currentSlot.getStore();
  if (!slot?.holding()) return fn();
  slot.release();
  let value: T;
  try {
    value = await fn();
  } catch (err) {
    slot.retake();
    throw err;
  }
  await slot.reacquire();
  return value;
}

export interface JobRunnerOptions {
  /** The library folder. With it, jobs are recorded in `<home>/jobs.json` and are still known after a restart. */
  home?: string;
  /** Where the runner reports a problem with the job record or its settings. Defaults to the server log. */
  warn?: (message: string) => void;
  /** Read VIBE_EDIT_MAX_HEAVY_JOBS from here instead of the process environment. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Job runner. Progress and batched logs are emitted as "job" so the WebSocket can broadcast it.
 * Jobs live in memory while they run. Given a library folder, their state is also kept in the job
 * record there (see jobs-store.ts), so a job id still answers after the server restarts.
 * Heavy jobs take turns, first come first served; light jobs start at once (see JOB_WEIGHT).
 */
export class JobRunner extends EventEmitter {
  private jobs = new Map<string, JobStatus>();
  private previewMixes = new Map<string, string>();
  private controllers = new Map<string, AbortController>();
  private closedFlag = false;
  private readonly store?: JobStore;
  private writeTimer?: NodeJS.Timeout;
  private readonly heavyLimit: number;
  /** Heavy slots in use. */
  private heavyActive = 0;
  /** Who gets the next free slot, in order. Empty whenever a slot is free. */
  private waiting: Waiter[] = [];

  constructor(opts: JobRunnerOptions = {}) {
    super();
    const warn = opts.warn ?? ((message: string) => console.error(`jobs: ${message}`));
    this.heavyLimit = heavyJobLimit(opts.env, warn);
    if (opts.home) {
      this.store = new JobStore({
        home: opts.home,
        owner: { pid: process.pid, token: randomUUID() },
        own: () => [...this.jobs.values()],
        warn,
      });
    }
  }

  /** Give free slots to those waiting, in order, then tell the rest how many jobs are ahead of them. */
  private admit(): void {
    while (this.heavyActive < this.heavyLimit && this.waiting.length) {
      const next = this.waiting.shift()!;
      next.slot.holding = true;
      this.heavyActive++;
      delete next.slot.job.queuePosition;
      if (!next.fresh) next.slot.job.stageLabel = next.stageBefore;
      next.grant();
    }
    this.waiting.forEach((w, i) => {
      const job = w.slot.job;
      const label = waitingLabel(i + 1);
      if (job.queuePosition === i + 1 && job.stageLabel === label) return;
      job.queuePosition = i + 1;
      job.stageLabel = label;
      this.persistSoon();
      this.emit("job", { ...job, logs: job.logs.slice(-6) });
    });
  }

  private release(slot: Slot): void {
    if (!slot.holding) return;
    slot.holding = false;
    this.heavyActive--;
    this.admit();
  }

  /** End a job that never started: no work runs and no slot changes hands. */
  private cancelWaiting(waiter: Waiter): void {
    const job = waiter.slot.job;
    this.waiting.splice(this.waiting.indexOf(waiter), 1);
    this.controllers.get(job.id)?.abort(new Error("Job cancelled"));
    this.controllers.delete(job.id);
    this.previewMixes.delete(job.id);
    job.status = "cancelled";
    job.stageLabel = "Stopped";
    delete job.queuePosition;
    job.logs.push("Stopped by user");
    job.finishedAt = new Date().toISOString();
    this.persist();
    this.emit("job", { ...job, logs: [...job.logs] });
    this.admit();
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

  /**
   * Stop admitting jobs. Call before taking the list of jobs to cancel, so none starts in between.
   * Jobs still waiting for their turn are cancelled here: they must not start while the rest stop.
   */
  close(): void {
    this.closedFlag = true;
    for (const waiter of this.waiting.filter((w) => w.fresh)) this.cancelWaiting(waiter);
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
    const wanted = (j: JobStatus) => !projectId || j.projectId === projectId;
    const past = (this.store?.read() ?? []).filter((r) => isTerminal(r.status) && wanted(r) && !this.jobs.has(r.id)).map(recordToJob);
    return [...past, ...[...this.jobs.values()].filter(wanted)];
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
    const waiter = this.waiting.find((w) => w.fresh && w.slot.job === job);
    if (waiter) {
      this.cancelWaiting(waiter);
      return { ...job };
    }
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

  /**
   * Create a job and run `work` in the background. Returns the queued job immediately. A heavy job
   * that has to wait stays queued, with a stage that says how many jobs are ahead of it.
   */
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
    const slot: Slot = { job, holding: false };
    const handle: SlotHandle = {
      holding: () => slot.holding,
      release: () => this.release(slot),
      retake: () => {
        if (this.heavyActive >= this.heavyLimit) return;
        slot.holding = true;
        this.heavyActive++;
      },
      reacquire: () => new Promise<void>((resolve, reject) => {
        if (ctrl.signal.aborted) return reject(ctrl.signal.reason);
        if (this.heavyActive < this.heavyLimit) {
          handle.retake();
          return resolve();
        }
        const onAbort = () => {
          this.waiting.splice(this.waiting.indexOf(waiter), 1);
          delete job.queuePosition;
          this.admit();
          reject(ctrl.signal.reason);
        };
        const waiter: Waiter = {
          slot, fresh: false, stageBefore: job.stageLabel,
          grant: () => {
            ctrl.signal.removeEventListener("abort", onAbort);
            this.emit("job", { ...job, logs: job.logs.slice(-6) });
            resolve();
          },
        };
        ctrl.signal.addEventListener("abort", onAbort, { once: true });
        // It started before every job that has not run yet, so it goes ahead of them.
        const firstFresh = this.waiting.findIndex((w) => w.fresh);
        this.waiting.splice(firstFresh < 0 ? this.waiting.length : firstFresh, 0, waiter);
        this.admit();
      }),
    };
    const run = async () => {
      job.status = "running";
      if (!ctrl.signal.aborted) job.stageLabel = "Starting";
      this.persist();
      this.emit("job", { ...job });
      try {
        ctrl.signal.throwIfAborted();
        await currentSlot.run(handle, () => work(ctx));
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
      delete job.queuePosition;
      job.finishedAt = new Date().toISOString();
      try {
        // On disk before anything that waits for the job resumes, so a process that exits next leaves the final state.
        this.persist();
        this.emit("job", { ...job, logs: [...job.logs] });
      } finally {
        // After the job has reported its end, so the next one starts on a free machine.
        this.release(slot);
      }
    };
    if (!isHeavyKind(kind)) queueMicrotask(run);
    else if (this.heavyActive < this.heavyLimit) {
      slot.holding = true;
      this.heavyActive++;
      queueMicrotask(run);
    } else {
      this.waiting.push({ slot, fresh: true, stageBefore: job.stageLabel, grant: () => void run() });
      this.admit();
      // A waiting job is on record at once: it may wait a long time.
      this.persist();
    }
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
