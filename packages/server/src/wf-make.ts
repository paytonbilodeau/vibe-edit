import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CutLevel, JobStatus, MicProfile, ProjectState, QAReport } from "@vibe-edit/shared";
import { assertReadable } from "./folder-access.js";
import type { JobContext } from "./jobs.js";
import * as W from "./workflows.js";

/**
 * The short road: one recording in, one finished MP4 out. It runs the same steps a person runs by
 * hand (project, first cut, lock and master, export) as one background job, so the Studio, the
 * CLI and an agent all see the same progress and can cancel it in one place.
 */

export type MicChoice = MicProfile | "auto";
export type MakeStageId = "project" | "cut" | "master" | "export";
/** Where the road ends. "cut" stops after the first cut, "export" writes the MP4. */
export type MakeThrough = "cut" | "export";

export interface MakeOptions {
  level?: CutLevel;
  micProfile?: MicChoice;
  /** False exports the cut without mastering. */
  master?: boolean;
  /** Also copy the finished MP4 here. */
  out?: string;
  through?: MakeThrough;
}

export interface MakeInput extends MakeOptions {
  sourceVideoPath: string;
  name?: string;
}

export interface MakeStage {
  id: MakeStageId;
  label: string;
  index: number;
  count: number;
  status: "running" | "done" | "skipped";
  note?: string;
  sec?: number;
}

/** What the job carries while it runs, and after a failure (with failedStage). */
export interface MakeProgress {
  projectId: string;
  reused: boolean;
  stages: MakeStage[];
  failedStage?: MakeStageId;
}

export interface MakeResult extends MakeProgress {
  version: string | null;
  /** Null only when the road stops after the first cut. */
  outputPath: string | null;
  durationSec: number;
  removedSec: number;
  /** Repeated takes and fillers the cut kept for a person to decide. */
  proposals: number;
  reviewNotes: { atSec: number; note: string }[];
  qa: { passed: boolean; failed: string[] };
  micProfile: MicProfile | null;
  micReason: string;
}

/** The three long steps. Tests replace them; the real ones are the workflows every other route uses. */
export interface MakeSteps {
  firstCut(ctx: W.Ctx, id: string, job: JobContext): Promise<void>;
  lockCut(ctx: W.Ctx, id: string, job: JobContext, body: { micProfile?: MicProfile }): Promise<void>;
  exportMp4(ctx: W.Ctx, id: string, job: JobContext): Promise<string>;
}

const STEPS: MakeSteps = {
  firstCut: (ctx, id, job) => W.firstCut(ctx, id, job),
  lockCut: (ctx, id, job, body) => W.lockCut(ctx, id, job, body),
  exportMp4: (ctx, id, job) => W.exportDeliverable(ctx, id, job, "mp4", { source: "active" }),
};

const LABELS: Record<MakeStageId, string> = { project: "Project", cut: "Cutting", master: "Mastering", export: "Exporting" };
const FAILED: Record<MakeStageId, string> = {
  project: "The project could not be read", cut: "The first cut failed", master: "Mastering failed", export: "The export failed",
};

const round = (n: number, step = 0.01) => Math.round(n / step) * step;
const fixed = (n: number) => Number(round(n).toFixed(2));

/**
 * The mic profile the master uses. No measurement the engine takes today (loudness, room tone,
 * signal to noise, phrase levels) tells one microphone type from another, so "auto" does not guess:
 * it uses the profile the lock step would use anyway and says so.
 */
export function chooseMic(requested: MicChoice | undefined, p: ProjectState): { profile: MicProfile; body: { micProfile?: MicProfile }; reason: string } {
  if (requested && requested !== "auto") return { profile: requested, body: { micProfile: requested }, reason: "chosen for this run" };
  return {
    profile: p.config.micProfile,
    body: {},
    reason: "default profile: nothing measured on the recording identifies the microphone. Choose one to match your mic.",
  };
}

/**
 * May the same command run again in this project? Only when the project holds nothing but what
 * this road makes (one first cut, at most one master) and was made with the same settings.
 * Anything a person or an agent added later (notes, cut changes, plan edits, more versions)
 * means a new project, so that work is never touched.
 */
export function reuseVerdict(
  p: ProjectState,
  want: { level: CutLevel; mic: MicChoice; master: boolean },
): { ok: true } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  if (p.config.cutLevel !== want.level) return no("another cut level");
  if (p.cutsPending) return no("cut changes waiting for a render");
  if (p.notes.length) return no("review notes");
  if (p.beats?.length) return no("motion beats");
  if (p.reviewDismissals?.length) return no("dismissed review items");
  if (p.assets?.length || p.captionTracks?.length) return no("added media or captions");
  if (p.mixes?.some((m) => m.plan?.edits?.length)) return no("edits in the plan");
  const cuts = p.versions.filter((v) => v.stage === "first_cut");
  const masters = p.versions.filter((v) => v.stage === "locked_master");
  if (cuts.length + masters.length !== p.versions.length || cuts.length > 1 || masters.length > 1) return no("later versions");
  if (masters.length && (!cuts.length || p.versions[0].stage !== "first_cut")) return no("later versions");
  if (p.versions.length && p.activeVersionId !== p.versions.at(-1)!.id) return no("an older version is active");
  if (masters.length) {
    if (!want.master) return no("it is already mastered");
    const made = p.audioMetrics?.profile ?? p.config.micProfile;
    if (want.mic !== "auto" && want.mic !== made) return no("a master with another mic profile");
  }
  return { ok: true };
}

async function sameFile(a: string, b: string): Promise<boolean> {
  if (path.resolve(a) === path.resolve(b)) return true;
  const [ra, rb] = await Promise.all([fs.realpath(a).catch(() => null), fs.realpath(b).catch(() => null)]);
  return !!ra && ra === rb;
}

/** Where a copy of the MP4 goes. The recording is never written over. */
export async function checkOutputPath(out: string, source: string): Promise<string> {
  const file = path.resolve(out);
  if (!/\.mp4$/i.test(file)) throw new Error("The output file must end in .mp4. Choose a name like final.mp4.");
  const dir = await fs.stat(path.dirname(file)).catch(() => null);
  if (!dir?.isDirectory()) throw new Error(`The folder for the output file does not exist: ${path.dirname(file)}. Create it or choose another path.`);
  const [existing, recording] = await Promise.all([
    fs.stat(file, { bigint: true }).catch(() => null), fs.stat(source, { bigint: true }).catch(() => null),
  ]);
  if (existing?.isDirectory()) throw new Error(`The output path is a folder: ${file}. Add a file name ending in .mp4.`);
  if (existing && recording && existing.dev === recording.dev && existing.ino === recording.ino) {
    throw new Error("The output path points at the recording. Choose another file name.");
  }
  return file;
}

// One recording is prepared at a time, so two requests for it cannot both create a project.
let preparing: Promise<unknown> = Promise.resolve();

/** Find the project this recording already has, or create one. Nothing is rendered here. */
export function prepareMake(ctx: W.Ctx, input: MakeInput): Promise<{ project: ProjectState; reused: boolean; out?: string }> {
  const next = preparing.catch(() => undefined).then(async () => {
    const source = path.resolve(input.sourceVideoPath);
    await assertReadable(source);
    const st = await fs.stat(source).catch(() => null);
    if (!st) throw new Error(`The recording does not exist: ${source}. Check the path and try again.`);
    if (!st.isFile()) throw new Error(`${source} is not a file. Give the path of one recording.`);
    const out = input.out ? await checkOutputPath(input.out, source) : undefined;
    const want = { level: input.level ?? "balanced", mic: input.micProfile ?? "auto", master: input.master !== false };
    const identity = { size: st.size, mtimeMs: st.mtimeMs };
    const matches: ProjectState[] = [];
    for (const p of await ctx.store.list()) {
      if (!isDeepStrictEqual(p.sourceIdentity, identity) || !(await sameFile(p.sourceVideoPath, source))) continue;
      if (reuseVerdict(p, want).ok) matches.push(p);
    }
    matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (matches[0]) return { project: matches[0], reused: true, out };
    const project = await ctx.store.create({
      name: input.name ?? path.basename(source), sourceVideoPath: source, config: { cutLevel: want.level },
    });
    return { project, reused: false, out };
  });
  preparing = next;
  return next;
}

/** Run the road inside one job. The job's result lists the stages as they start and finish. */
export async function runMake(
  ctx: W.Ctx,
  id: string,
  job: JobContext,
  opts: MakeOptions,
  info: { reused: boolean },
  steps: MakeSteps = STEPS,
): Promise<void> {
  const master = opts.master !== false && opts.through !== "cut";
  const plan: MakeStageId[] = opts.through === "cut" ? ["project", "cut"] : master ? ["project", "cut", "master", "export"] : ["project", "cut", "export"];
  // Share of the job's progress each stage owns: the cut and the master are the long ones.
  const ends: Record<MakeStageId, number> = { project: 2, cut: master ? 55 : plan.includes("export") ? 88 : 99, master: 92, export: 99 };
  const stages: MakeStage[] = [];
  const publish = (extra: Partial<MakeProgress> = {}) => {
    job.job.result = { projectId: id, reused: info.reused, stages: stages.map((s) => ({ ...s })), ...extra } satisfies MakeProgress;
  };
  let reached = 0;

  /** One stage: a line in the result, its share of the progress bar and a plain error that names it. */
  const stage = async (sid: MakeStageId, skip: string | null, work: (sub: JobContext) => Promise<void>): Promise<JobStatus | null> => {
    const index = plan.indexOf(sid) + 1;
    const head = `${LABELS[sid]} ${index} of ${plan.length}`;
    const from = reached;
    const to = (reached = ends[sid]);
    const entry: MakeStage = { id: sid, label: LABELS[sid], index, count: plan.length, status: skip ? "skipped" : "running", ...(skip ? { note: skip } : {}) };
    stages.push(entry);
    publish();
    job.progress(skip ? to : from, skip ? `${head}: ${skip}` : head);
    if (skip) return null;
    const started = Date.now();
    // The steps write their own result on the job they are given. Keep this job's result for the road.
    const shadow: JobStatus = { ...job.job, result: undefined, exportWarning: undefined };
    const sub: JobContext = {
      job: shadow,
      signal: job.signal,
      log: job.log,
      progress: (pct, label) => job.progress(from + ((to - from) * Math.max(0, Math.min(100, pct))) / 100, label ? `${head}: ${label}` : undefined),
    };
    try {
      await work(sub);
      job.signal.throwIfAborted();
    } catch (err) {
      if (job.signal.aborted) throw err;
      publish({ failedStage: sid });
      throw new Error(`${FAILED[sid]}: ${err instanceof Error ? err.message : String(err)}`);
    }
    entry.status = "done";
    entry.sec = Number(round((Date.now() - started) / 1000, 0.1).toFixed(1));
    publish();
    return shadow;
  };

  let p!: ProjectState;
  await stage("project", null, async () => {
    p = await W.mustGet(ctx, id);
  });
  stages[0].note = info.reused ? "using the project this recording already has" : "new project";
  publish();

  await stage("cut", p.versions.some((v) => v.stage === "first_cut") ? "already made" : null, (sub) => steps.firstCut(ctx, id, sub));

  let mic: ReturnType<typeof chooseMic> | null = null;
  if (master) {
    p = await W.mustGet(ctx, id);
    const locked = p.cutLocked && p.versions.find((v) => v.id === p.activeVersionId)?.stage === "locked_master";
    mic = locked
      ? { profile: p.audioMetrics?.profile ?? p.config.micProfile, body: {}, reason: "the master this project already has" }
      : chooseMic(opts.micProfile, p);
    const chosen = mic;
    await stage("master", locked ? "already made" : null, async (sub) => {
      sub.log(`Mic profile ${chosen.profile}: ${chosen.reason}`);
      await steps.lockCut(ctx, id, sub, chosen.body);
    });
  }

  const made: { path: string | null; qa?: QAReport } = { path: null };
  if (plan.includes("export")) {
    const done = await stage("export", null, async (sub) => {
      const dest = await steps.exportMp4(ctx, id, sub);
      made.path = dest;
      if (opts.out) {
        sub.progress(97, "Copying to the output file");
        // Stage next to the destination so a stop never leaves half a file under the final name.
        const part = path.join(path.dirname(opts.out), `.${path.basename(opts.out)}.${randomUUID().slice(0, 8)}.part`);
        try {
          await fs.copyFile(dest, part, fs.constants.COPYFILE_FICLONE);
          sub.signal.throwIfAborted();
          await fs.rename(part, opts.out);
        } finally {
          await fs.rm(part, { force: true });
        }
        made.path = opts.out;
      }
    });
    made.qa = ((done?.result ?? {}) as { qa?: QAReport }).qa;
    if (done?.exportWarning) job.job.exportWarning = done.exportWarning;
  }

  p = await W.mustGet(ctx, id);
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  const { path: outputPath, qa } = made;
  const result: MakeResult = {
    projectId: id,
    reused: info.reused,
    stages: stages.map((s) => ({ ...s })),
    version: active?.id ?? null,
    outputPath,
    durationSec: fixed(active?.durationSec ?? 0),
    removedSec: fixed(Math.max(0, p.sourceDurationSec - (active?.durationSec ?? p.sourceDurationSec))),
    proposals: p.cutRanges.filter((r) => r.kept && r.proposed).length,
    reviewNotes: p.cutRanges.filter((r) => !r.kept && r.reviewNote).map((r) => ({ atSec: fixed(r.srcStart), note: r.reviewNote! })),
    qa: { passed: qa ? qa.passed : true, failed: qa && !qa.passed ? (qa.failures?.length ? qa.failures : qa.notes) : [] },
    micProfile: mic ? (p.audioMetrics?.profile ?? mic.profile) : null,
    micReason: mic ? mic.reason : "not mastered",
  };
  job.job.result = result;
  if (outputPath) job.log(`OUTPUT ${outputPath}`);
  job.progress(100, outputPath ? (result.qa.passed ? "Video ready" : "Video saved · needs a fix") : "First cut ready");
}
