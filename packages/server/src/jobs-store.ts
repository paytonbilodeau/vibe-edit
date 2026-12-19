import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { JobStatus } from "@vibe-edit/shared";
import { pidAlive } from "./live.js";

/**
 * The job record: one small file in the library folder, so a client that polls a job id after a
 * restart still learns how the job ended. Every process that runs jobs on this library writes its
 * own jobs here and keeps the records of the others as it finds them.
 */

/** What a client reads for a job that was queued or running when its process went away. */
export const INTERRUPTED_MESSAGE = "Vibe Edit restarted while this was running. Nothing was saved from it. Start it again.";

export const MAX_RECORDS = 200;
export const MAX_RECORD_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const RECORD_LOG_LINES = 6;
const MAX_LINE_CHARS = 300;
const MAX_ERROR_CHARS = 2000;
/** A result larger than this is cut down to its short top-level fields. */
const MAX_RESULT_CHARS = 20_000;
const MAX_FIELD_CHARS = 2000;
const LOCK_TRIES = 40;
const LOCK_WAIT_MS = 5;
/** The lock is held for a few milliseconds. One this old belongs to a process that died holding it. */
const LOCK_STALE_MS = 5000;
/** A reader on Windows can hold the file for a moment, which makes the rename fail. */
const RENAME_TRIES = 4;
const RENAME_WAIT_MS = 15;
const FILE_VERSION = 1;

/** The process that runs a job: its pid plus a token made new for every runner. */
export interface JobOwner {
  pid: number;
  token: string;
}

export interface JobRecord extends JobStatus {
  owner?: JobOwner;
}

export const jobsFilePath = (home: string) => path.join(home, "jobs.json");

const STATUSES = new Set<string>(["queued", "running", "succeeded", "failed", "cancelled"]);
export const isTerminal = (s: JobStatus["status"]) => s === "succeeded" || s === "failed" || s === "cancelled";

/** Runners alive in this process. A record with this pid and another token is from an earlier start that reused the pid. */
const LIVE_TOKENS = new Set<string>();

/** Whether the process that owns a record can still finish it. A record without an owner cannot be finished by anyone. */
export function ownerAlive(owner?: JobOwner): boolean {
  if (!owner) return false;
  if (owner.pid === process.pid) return LIVE_TOKENS.has(owner.token);
  return pidAlive(owner.pid);
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}...` : text);

/** Keep a result a client can act on (paths, ids, messages) without storing bulk such as word lists. */
function slimResult(result: unknown): { result?: unknown; resultTrimmed?: true } {
  if (result === undefined) return {};
  let text: string | undefined;
  try {
    text = JSON.stringify(result);
  } catch {
    return { resultTrimmed: true };
  }
  if (text === undefined) return {};
  if (text.length <= MAX_RESULT_CHARS) return { result };
  if (!result || typeof result !== "object" || Array.isArray(result)) return { resultTrimmed: true };
  const kept: Record<string, unknown> = {};
  let used = 0;
  for (const [key, value] of Object.entries(result)) {
    const size = JSON.stringify(value)?.length ?? 0;
    if (!size || size > MAX_FIELD_CHARS || used + size > MAX_RESULT_CHARS) continue;
    kept[key] = value;
    used += size;
  }
  return { result: kept, resultTrimmed: true };
}

/** The part of a job that is stored: its state, the result fields a client needs and the last few log lines. */
export function toRecord(job: JobStatus, owner: JobOwner): JobRecord {
  return {
    id: job.id,
    projectId: job.projectId,
    kind: job.kind,
    status: job.status,
    progressPct: job.progressPct,
    stageLabel: clip(job.stageLabel, MAX_LINE_CHARS),
    logs: job.logs.slice(-RECORD_LOG_LINES).map((l) => clip(l, MAX_LINE_CHARS)),
    ...slimResult(job.result),
    ...(job.exportWarning ? { exportWarning: clip(job.exportWarning, MAX_ERROR_CHARS) } : {}),
    ...(job.error ? { error: clip(job.error, MAX_ERROR_CHARS) } : {}),
    startedAt: job.startedAt,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.interrupted ? { interrupted: true } : {}),
    ...(job.queuePosition ? { queuePosition: job.queuePosition } : {}),
    owner,
  };
}

function validRecord(r: unknown): r is JobRecord {
  if (!r || typeof r !== "object") return false;
  const j = r as Partial<JobRecord>;
  return typeof j.id === "string" && !!j.id && typeof j.kind === "string" && typeof j.projectId === "string" &&
    typeof j.status === "string" && STATUSES.has(j.status) && typeof j.startedAt === "string" &&
    typeof j.stageLabel === "string" && typeof j.progressPct === "number" && Array.isArray(j.logs) &&
    j.logs.every((l) => typeof l === "string");
}

/** Mark a record whose owner is gone. Returns the same record when nothing changes. */
function settle(record: JobRecord, now: number): JobRecord {
  if (isTerminal(record.status) || ownerAlive(record.owner)) return record;
  const { queuePosition: _queuePosition, ...rest } = record;
  return {
    ...rest,
    status: "failed",
    stageLabel: "Interrupted",
    error: INTERRUPTED_MESSAGE,
    interrupted: true,
    finishedAt: new Date(now).toISOString(),
    logs: [...record.logs.slice(-(RECORD_LOG_LINES - 1)), `ERROR ${INTERRUPTED_MESSAGE}`],
  };
}

const endTime = (r: JobRecord) => Date.parse(r.finishedAt ?? r.startedAt) || 0;

/** Drop finished records older than 14 days, then the oldest finished ones beyond the cap. A job still in progress is never dropped. */
export function pruneRecords(records: JobRecord[], now: number): JobRecord[] {
  const fresh = records.filter((r) => !isTerminal(r.status) || now - endTime(r) <= MAX_RECORD_AGE_MS);
  const extra = fresh.length - MAX_RECORDS;
  if (extra <= 0) return fresh;
  const drop = new Set(fresh.filter((r) => isTerminal(r.status)).sort((a, b) => endTime(a) - endTime(b)).slice(0, extra).map((r) => r.id));
  return fresh.filter((r) => !drop.has(r.id));
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface JobStoreOptions {
  home: string;
  owner: JobOwner;
  /** The runner's own jobs, read at every write. */
  own: () => JobStatus[];
  warn: (message: string) => void;
}

export class JobStore {
  readonly file: string;
  private readonly lock: string;
  /** Records of other runners, as last read from the file. */
  private others: JobRecord[] = [];
  private stamp = "";
  private warnedRead = false;
  private warnedWrite = false;
  /** Records of this runner's finished jobs. A finished job no longer changes, so its record is built once. */
  private finished = new WeakMap<JobStatus, JobRecord>();
  /** How many times this store has written the file. */
  writes = 0;

  constructor(private readonly opts: JobStoreOptions) {
    this.file = jobsFilePath(opts.home);
    this.lock = `${this.file}.lock`;
    LIVE_TOKENS.add(opts.owner.token);
    // Jobs a stopped process left behind are settled once, here, so every later reader agrees.
    if (this.refresh()) this.save();
  }

  private fileStamp(): string {
    try {
      const s = statSync(this.file);
      return `${s.mtimeMs}:${s.size}:${s.ino}`;
    } catch {
      return "";
    }
  }

  /** Records in the file that this runner does not own. A file that cannot be read counts as empty. */
  private load(): JobRecord[] {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.warnRead();
      return [];
    }
    try {
      const data = JSON.parse(text) as { jobs?: unknown };
      if (!data || !Array.isArray(data.jobs)) throw new Error("no job list");
      return data.jobs.filter(validRecord).filter((r) => r.owner?.token !== this.opts.owner.token);
    } catch {
      this.warnRead();
      return [];
    }
  }

  private warnRead(): void {
    if (this.warnedRead) return;
    this.warnedRead = true;
    this.opts.warn("The job record file could not be read. Vibe Edit starts a new one; earlier jobs are no longer listed.");
  }

  /** Bring `others` up to date. True when a record changed in a way the file does not show yet. */
  private refresh(): boolean {
    const stamp = this.fileStamp();
    if (stamp !== this.stamp) {
      this.stamp = stamp;
      this.others = stamp ? this.load() : [];
    }
    const now = Date.now();
    let changed = false;
    this.others = this.others.map((r) => {
      const next = settle(r, now);
      changed ||= next !== r;
      return next;
    });
    const kept = pruneRecords(this.others, now);
    changed ||= kept.length !== this.others.length;
    this.others = kept;
    return changed;
  }

  /** Jobs of other runners: finished ones, interrupted ones and the jobs another live process is running. */
  read(): JobRecord[] {
    if (this.refresh()) this.save();
    return this.others;
  }

  private recordOf(job: JobStatus): JobRecord {
    if (!isTerminal(job.status)) return toRecord(job, this.opts.owner);
    let record = this.finished.get(job);
    if (!record) this.finished.set(job, (record = toRecord(job, this.opts.owner)));
    return record;
  }

  private acquire(): boolean {
    for (let i = 0; i < LOCK_TRIES; i++) {
      try {
        closeSync(openSync(this.lock, "wx"));
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
        try {
          if (Date.now() - statSync(this.lock).mtimeMs > LOCK_STALE_MS) rmSync(this.lock, { force: true });
        } catch {
          /* released in between: try again */
        }
        pause(LOCK_WAIT_MS);
      }
    }
    return false;
  }

  /**
   * Write this runner's jobs beside everyone else's: take the lock, read the file as it is now, replace
   * this runner's records, write a temp file and rename it over. Never throws. False when nothing was written.
   */
  save(): boolean {
    let locked = false;
    try {
      mkdirSync(this.opts.home, { recursive: true });
      locked = this.acquire();
      if (!locked) throw new Error("the job record file is busy");
      const now = Date.now();
      const others = this.load().map((r) => settle(r, now));
      const own = this.opts.own().map((j) => this.recordOf(j));
      const jobs = pruneRecords([...others, ...own], now).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const tmp = `${this.file}.${process.pid}.${this.opts.owner.token.slice(0, 8)}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify({ version: FILE_VERSION, jobs }) + "\n", { mode: 0o600 });
        for (let i = 1; ; i++) {
          try {
            renameSync(tmp, this.file);
            break;
          } catch (err) {
            if (i >= RENAME_TRIES || !["EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
            pause(RENAME_WAIT_MS);
          }
        }
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      const mine = this.opts.owner.token;
      this.others = jobs.filter((r) => r.owner?.token !== mine);
      this.stamp = this.fileStamp();
      this.writes++;
      this.warnedWrite = false;
      this.warnedRead = false;
      return true;
    } catch (err) {
      if (!this.warnedWrite) {
        this.warnedWrite = true;
        this.opts.warn(`The job record could not be saved (${err instanceof Error ? err.message : String(err)}). Jobs still run; they may not be listed after a restart.`);
      }
      return false;
    } finally {
      if (locked) {
        try {
          rmSync(this.lock, { force: true });
        } catch {
          this.opts.warn("The job record lock could not be removed. If saves keep failing, check library permissions.");
        }
      }
    }
  }
}

/** Top-level result fields that name a file on this computer. */
function namedFiles(result: unknown): Array<[string, string]> {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  return Object.entries(result).filter((e): e is [string, string] =>
    typeof e[1] === "string" && /(^p|P)ath$/.test(e[0]) && path.isAbsolute(e[1]));
}

/** A stored record as a client reads it: no owner, and no path to an output file that is gone. */
export function recordToJob(record: JobRecord): JobStatus {
  const { owner: _owner, ...job } = record;
  if (job.status !== "succeeded") return job;
  const missing = namedFiles(job.result).filter(([, file]) => !existsSync(file));
  if (!missing.length) return job;
  const result = { ...(job.result as Record<string, unknown>) };
  for (const [key] of missing) delete result[key];
  const names = missing.map(([, file]) => file).join(", ");
  return {
    ...job,
    result,
    outputMissing: `${missing.length === 1 ? "The file this job made is" : "Files this job made are"} no longer on disk: ${names}. Run the job again to make ${missing.length === 1 ? "it" : "them"}.`,
  };
}

/**
 * Every recorded job as a client would read it, for a report. Read only: nothing is written, so a job
 * whose process is gone is shown as interrupted here and recorded as such by the next server start.
 */
export function readJobRecords(home: string): JobStatus[] {
  try {
    const data = JSON.parse(readFileSync(jobsFilePath(home), "utf8")) as { jobs?: unknown };
    if (!Array.isArray(data?.jobs)) return [];
    const now = Date.now();
    return pruneRecords(data.jobs.filter(validRecord).map((r) => settle(r, now)), now).map(recordToJob);
  } catch {
    return [];
  }
}
