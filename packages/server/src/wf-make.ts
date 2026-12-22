import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CutLevel, JobStatus, MicProfile, ProjectState, QAReport } from "@vibe-edit/shared";
import { assertReadable } from "./folder-access.js";
import type { JobContext } from "./jobs.js";
import type { PreferenceProject } from "./preferences.js";
import { linkUnsupported } from "./setup-files.js";
import { sourceChanged } from "./store.js";
import * as W from "./workflows.js";

/** A local dialogue draft. The CLI and agent share one cancellable job. */

export type MicChoice = MicProfile | "auto";
export type MakeStageId = "project" | "cut" | "master" | "export";
/** Where the road ends. "cut" stops after the first cut, "export" writes the MP4. */
export type MakeThrough = "cut" | "export";

export interface MakeOptions {
  level?: CutLevel;
  micProfile?: MicChoice;
  /** False exports the cut without mastering. */
  master?: boolean;
  /** Also copy the MP4 to a new file here. */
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
  reviewNotes: { atSec: number; endSec?: number; note: string }[];
  qa: { checked: boolean; checks?: string[]; skipped?: string[]; passed: boolean; failed: string[]; notes?: string[] };
  speech: { timedWords: number; transcriber?: string; transcriberReason?: string; notes?: string[] };
  learningReview?: Awaited<ReturnType<typeof import("./learning.js").recordEditReview>>;
  next: string[];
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
  p: PreferenceProject,
  want: { level: CutLevel; mic: MicChoice; master: boolean },
): { ok: true } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  if (p.config.cutLevel !== want.level) return no("another cut level");
  if (p.cutsPending) return no("cut changes waiting for a render");
  if (p.notes.length) return no("review notes");
  if (p.rules?.length || p.preferenceContext || p.inactiveRules?.length || p.preferenceWarning) return no("saved preferences or context");
  if (p.watchFolder || p.audioSync || p.audioTrack !== undefined || p.ownedUpload) return no("linked media");
  if (p.beats?.length) return no("motion beats");
  if (p.reviewDismissals?.length) return no("dismissed review items");
  if (p.assets?.length || p.captionTracks?.length) return no("added media or captions");
  if (p.mixes?.length) return no("an edit plan");
  const cuts = p.versions.filter((v) => v.stage === "first_cut");
  const masters = p.versions.filter((v) => v.stage === "locked_master");
  if (cuts.length + masters.length !== p.versions.length || cuts.length > 1 || masters.length > 1) return no("later versions");
  if (masters.length && (!cuts.length || p.versions[0].stage !== "first_cut")) return no("later versions");
  if (p.versions.length && p.activeVersionId !== p.versions.at(-1)!.id) return no("an older version is active");
  if (masters.length) {
    if (!p.cutLocked) return no("unlocked master");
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

// A matching source alone cannot establish ownership. Bind each completed step to the
// exact files it left. Looking at link metadata also catches a replaced or linked log.
const RECEIPT = "make-state.json";

async function revision(ctx: W.Ctx, id: string) {
  const dir = ctx.store.dir(id);
  if (ctx.store.damage.has(id) || !(await fs.lstat(dir)).isDirectory()) throw new Error("Cannot safely resume this project.");
  const files = await Promise.all(["project.json", "review-decisions.md", "learning.json"].map(async name => {
    const stat = await fs.lstat(path.join(dir, name), { bigint: true }).catch(error => {
      if (name === "learning.json" && error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error(`Cannot safely resume with a linked ${name}.`);
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  }));
  return { id, files };
}

async function unchanged(ctx: W.Ctx, id: string): Promise<boolean> {
  try {
    const file = await fs.lstat(path.join(ctx.store.dir(id), RECEIPT));
    if (!file.isFile() || file.nlink !== 1) return false;
    const saved = await ctx.store.readSide(id, RECEIPT, null);
    return isDeepStrictEqual(saved, await revision(ctx, id));
  } catch {
    return false;
  }
}

async function checkpoint(ctx: W.Ctx, id: string) {
  await ctx.store.writeSide(id, RECEIPT, await revision(ctx, id));
}

const outputExists = (file: string) => new Error(`The output file already exists: ${file}. Choose a new file name.`);

/** Reject occupied names early, including dangling links. The final publish enforces this again. */
export async function checkOutputPath(out: string, source: string, label = "The output path"): Promise<string> {
  const file = path.resolve(out);
  if (!/\.mp4$/i.test(file)) throw new Error("The output file must end in .mp4. Choose a name like final.mp4.");
  const dir = await fs.stat(path.dirname(file)).catch(() => null);
  if (!dir?.isDirectory()) throw new Error(`The folder for the output file does not exist: ${path.dirname(file)}. Create it or choose another path.`);
  const existing = await fs.lstat(file, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!existing) return file;
  if (existing.isDirectory()) throw new Error(`The output path is a folder: ${file}. Add a file name ending in .mp4.`);
  const recording = await fs.stat(source, { bigint: true });
  if ((existing.dev === recording.dev && existing.ino === recording.ino) || await sameFile(file, source)) {
    throw new Error(`${label} points at the recording. Choose another file name.`);
  }
  throw outputExists(file);
}

/** On volumes without hard links, keep the exclusive handle open through verification and cleanup. */
async function streamOutput(source: string, out: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = await fs.open(out, "wx+", 0o600);
  const ownsOutput = async () => {
    const made = await file.stat({ bigint: true });
    const now = await fs.lstat(out, { bigint: true });
    return now.isFile() && now.dev === made.dev && now.ino === made.ino;
  };
  try {
    const chunkSize = 1024 * 1024;
    const sourceSize = (await fs.stat(source)).size;
    const expected = createHash("sha256");
    for await (const chunk of createReadStream(source, { signal, highWaterMark: chunkSize })) {
      expected.update(chunk);
      await file.writeFile(chunk, { signal });
    }
    signal.throwIfAborted();
    await file.sync();
    const actual = createHash("sha256");
    const buffer = Buffer.allocUnsafe(chunkSize);
    let offset = 0;
    while (true) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, chunkSize, offset);
      if (!bytesRead) break;
      actual.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (!offset || offset !== sourceSize || !actual.digest().equals(expected.digest())) throw new Error("checksum mismatch");
    if (!await ownsOutput()) throw new Error("output replaced during copy");
    signal.throwIfAborted();
  } catch (error) {
    if (await ownsOutput().catch(() => false)) await fs.unlink(out).catch(() => undefined);
    throw error;
  } finally {
    await file.close();
  }
}

async function tryLink(from: string, to: string): Promise<boolean> {
  try {
    await fs.link(from, to);
    return true;
  } catch (error) {
    if (linkUnsupported(error)) return false;
    throw error;
  }
}

async function copyOutput(source: string, out: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const dir = await fs.mkdtemp(path.join(path.dirname(out), ".vibe-make-"));
    try {
      // Probe with an empty file so a drive without hard links never has to copy a large export twice.
      const probe = path.join(dir, "probe");
      await fs.writeFile(probe, "", { flag: "wx" });
      if (await tryLink(probe, path.join(dir, "link"))) {
        const part = path.join(dir, "copy.mp4");
        signal.throwIfAborted();
        await fs.copyFile(source, part, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
        signal.throwIfAborted();
        // A hard link publishes the finished file at once without replacing another writer's file.
        if (await tryLink(part, out)) return;
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    await streamOutput(source, out, signal);
  } catch (error) {
    signal.throwIfAborted();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new Error(`${outputExists(out).message} The project copy is at ${source}.`);
    throw new Error(`Could not safely create ${out} (${code ?? (error as Error).message}). The project copy is at ${source}.`);
  }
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
    const want = { level: input.level ?? "balanced", mic: input.micProfile ?? "auto", master: input.master !== false && input.through !== "cut" };
    const identity = { size: st.size, mtimeMs: st.mtimeMs };
    // The store lists the most recently updated projects first. Read effective rules only for a candidate.
    for (const p of await ctx.store.list()) {
      if (input.name && input.name !== p.name) continue;
      if (!isDeepStrictEqual(p.sourceIdentity, identity) || !(await sameFile(p.sourceVideoPath, source))) continue;
      if (!await unchanged(ctx, p.id) || !reuseVerdict(p, want).ok) continue;
      const project = await ctx.store.get(p.id);
      if (project && reuseVerdict(project, want).ok) return { project, reused: true, out };
    }
    const project = await ctx.store.create({
      name: input.name ?? path.basename(source), sourceVideoPath: source, config: { cutLevel: want.level },
    });
    await checkpoint(ctx, project.id);
    return { project, reused: false, out };
  });
  preparing = next;
  return next;
}

/** A repeated line is one decision, even if several of its takes span multiple ranges. */
function pendingProposals(p: ProjectState) {
  const groups = new Set(p.takeGroups?.filter(g => g.proposed && !g.rejected).map(g => g.id));
  let singles = 0;
  for (const r of p.cutRanges) {
    if (!r.kept || !r.proposed) continue;
    if (r.takeGroupId) groups.add(r.takeGroupId);
    else singles++;
  }
  return { groups: groups.size, singles };
}

function makeQA(report: QAReport | undefined, master: boolean): MakeResult["qa"] {
  if (!report) return { checked: false, passed: false, failed: [] };
  // Keep the boolean for existing CLI callers and carry the actual check names separately.
  const checks = report.checked && [...new Set(report.checked)];
  const checked = !checks || checks.length > 0;
  const skipped = [...new Set(report.skipped)];
  const notes = [...new Set(report.notes)];
  if (!master && ![...(checks ?? []), ...skipped, ...notes].some(n => /loudness/i.test(n))) {
    const warning = "Loudness and true peak were skipped for this unmastered cut.";
    skipped.push(warning);
    notes.push(warning);
  }
  const missing = skipped.filter(reason => !notes.some(n => n.includes(reason)));
  if (missing.length) notes.push("Not checked: " + missing.join(" "));
  const failed = !checked || report.passed ? [] : report.failures?.length ? [...new Set(report.failures)]
    : notes.filter(n => !n.startsWith("Not checked:") && !skipped.includes(n));
  const warnings = notes.filter(n => !failed.includes(n));
  return {
    checked, passed: checked && report.passed === true, failed,
    ...(checks && { checks }),
    ...(skipped.length || report.skipped ? { skipped } : {}),
    ...(warnings.length ? { notes: warnings } : {}),
  };
}

function reviewSteps(r: MakeResult, pending: ReturnType<typeof pendingProposals>): string[] {
  const steps: string[] = [];
  if (!r.outputPath) steps.push("First cut only. Review it before mastering and export.");
  else if (r.qa.checks?.length === 0) steps.push("Export QA was skipped. Run vibe_run_qa on this version.");
  else if (!r.qa.checked) steps.push("Draft saved without an export QA report. Run vibe_run_qa on this version.");
  else if (!r.qa.passed) steps.push("Draft needs fixes. Address qa.failed, render again and run vibe_run_qa before exporting.");
  else if (r.qa.skipped?.length) steps.push("Some QA checks were skipped. The remaining checks passed. Review picture, sound and pacing before delivery.");
  else steps.push("Draft passed technical QA. Check picture, sound and pacing before delivery.");
  if (r.qa.notes?.length) steps.push("Check qa.notes for limitations.");
  if (!r.speech.timedWords) steps.push("No timed words. Listen for repeats and missed speech. Run vibe_setup_check before word edits or captions.");
  if (pending.groups) steps.push('Read vibe_get_project with include ["takeGroups"]. Use vibe_select_take for a chosen take or vibe_reject_take to keep all.');
  if (pending.singles) steps.push('Review kept proposals in vibe_get_project with include ["cutRanges"]. Use vibe_toggle_cut_range only for confirmed cuts.');
  if (r.reviewNotes.length) steps.push('Check reviewNotes in source time. Inspect each removed pause with vibe_contact_sheet using versionId "source", startSec = atSec and endSec. Restore needed action or thinking time with vibe_cut_span before delivery.');
  steps.push("Run vibe_review_cut and listen around flagged joins. Review notes use source seconds. Capture feedback with vibe_add_note.");
  if (r.learningReview?.warning) steps.push(r.learningReview.warning);
  steps.push('Read vibe_get_project with include ["rules"] for preferences and learning suggestions. Confirm with the creator before saving a new rule.');
  return steps;
}

/** Run the edit inside one job. The job's result lists the stages as they start and finish. */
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
    // Each step writes a separate result. Keep the outer job's progress intact.
    const shadow: JobStatus = { ...job.job, result: undefined, exportWarning: undefined };
    const sub: JobContext = {
      job: shadow,
      signal: job.signal,
      log: job.log,
      progress: (pct, label) => job.progress(from + ((to - from) * Math.max(0, Math.min(100, pct))) / 100, label ? `${head}: ${label}` : undefined),
    };
    try {
      if (sid !== "project" && !await unchanged(ctx, id)) throw new Error("The project changed. Review the current edit before continuing.");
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
    const want = { level: opts.level ?? "balanced", mic: opts.micProfile ?? "auto", master };
    if (!await unchanged(ctx, id) || await sourceChanged(p) || (info.reused && !reuseVerdict(p, want).ok)) {
      throw new Error("The project or recording changed while waiting. Run make again to start a separate edit.");
    }
  });
  stages[0].note = info.reused ? "using the project this recording already has" : "new project";
  publish();

  const cut = await stage("cut", p.versions.some((v) => v.stage === "first_cut") ? "already made" : null, async sub => {
    await steps.firstCut(ctx, id, sub);
    await checkpoint(ctx, id);
  });
  const speech = (cut?.result ?? {}) as Partial<MakeResult["speech"]>;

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
      await checkpoint(ctx, id);
    });
  }

  p = await W.mustGet(ctx, id);
  let outputPath: string | null = null;
  let qa: QAReport | undefined;
  let learningReview: MakeResult["learningReview"];
  if (plan.includes("export")) {
    const done = await stage("export", null, async (sub) => {
      const dest = await steps.exportMp4(ctx, id, sub);
      const result = sub.job.result as { qa?: QAReport; learningReview?: MakeResult["learningReview"] } | undefined;
      qa = result?.qa;
      learningReview = result?.learningReview;
      if (learningReview?.status === "recorded") await checkpoint(ctx, id);
      if (opts.out) {
        sub.progress(97, "Copying to the output file");
        await copyOutput(dest, opts.out, sub.signal);
      }
      outputPath = opts.out ?? dest;
    });
    if (done?.exportWarning) job.job.exportWarning = done.exportWarning;
  }

  const active = p.versions.find((v) => v.id === p.activeVersionId);
  const pending = pendingProposals(p);
  // A breath can split a single removed pause across several rows. Show its entire source interval.
  const decisionEnds = new Map<string, number>();
  for (const r of p.cutRanges) if (!r.kept && r.decisionId) decisionEnds.set(r.decisionId, r.srcEnd);
  const result: MakeResult = {
    projectId: id,
    reused: info.reused,
    stages: stages.map((s) => ({ ...s })),
    version: active?.id ?? null,
    outputPath,
    durationSec: fixed(active?.durationSec ?? 0),
    removedSec: fixed(Math.max(0, p.sourceDurationSec - (active?.durationSec ?? p.sourceDurationSec))),
    proposals: pending.groups + pending.singles,
    reviewNotes: p.cutRanges.filter((r) => !r.kept && r.reviewNote).map((r) => ({
      atSec: r.srcStart, endSec: decisionEnds.get(r.decisionId ?? "") ?? r.srcEnd, note: r.reviewNote!,
    })),
    qa: makeQA(qa, master),
    speech: {
      timedWords: p.words.filter(w => w.word.trim()).length,
      transcriber: speech.transcriber, transcriberReason: speech.transcriberReason, notes: speech.notes,
    },
    ...(learningReview ? { learningReview } : {}),
    next: [],
    micProfile: mic ? (p.audioMetrics?.profile ?? mic.profile) : null,
    micReason: mic ? mic.reason : "not mastered",
  };
  result.next = reviewSteps(result, pending);
  job.job.result = result;
  if (outputPath) job.log(`OUTPUT ${outputPath}`);
  const label = !outputPath ? "First cut ready"
    : !qa ? "Draft saved without QA"
    : !result.qa.checked ? "Draft saved, QA skipped"
    : !result.qa.passed ? "Draft needs a fix"
    : result.qa.skipped?.length ? "Draft saved, some QA checks skipped"
    : "Draft passed technical QA";
  job.progress(100, label);
}
