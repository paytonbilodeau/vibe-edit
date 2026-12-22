import { recordEditReview } from "./learning.js";
import { NotFoundError } from "./errors.js";
import { createHash, randomUUID } from "node:crypto";
import { probeMedia } from "./media.js";
import { checkProjectTimes, checkTimes } from "./time-input.js";
import { mediaTool } from "./toolchain.js";
import { keptRangeForWord, MIN_WORD_OVERLAP_SEC, notesForVersion } from "@vibe-edit/shared";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { hostname, uptime } from "node:os";
import { pidAlive } from "./live.js";
import type {
  AgentRuntimeId,
  AudioMetrics,
  ColorLook,
  ColorMetrics,
  CutRange,
  JoinMetrics,
  MotionBeat,
  MotionTemplate,
  ProjectState,
  QAReport,
  StyleTokens,
  TakeGroup,
  WordTiming,
} from "@vibe-edit/shared";
import { assignDecisions, decideRange, edgeAfter, edgeBefore, edgeFrame, splitAt } from "./cut-span.js";
import { runEngine } from "./engine.js";
import type { JobContext } from "./jobs.js";
import type { Library } from "./library.js";
import type { Paths } from "./paths.js";
import { agentUnavailable, extractJson, pickAgent, runAgent } from "./runners.js";
import { cutPatch, motionBeatPatch } from "./schemas.js";
import { applyRepeatDismissals, liveJoinDismissals, sameJoin, type RepeatItem } from "./review-dismiss.js";
import { wordsForCheck } from "./transcript.js";
import { nextStep, assertEditCurrent, lockedMaster, sha256File, sourceChanged, sourceIdentity, SOURCE_CHANGED, type ProjectStore } from "./store.js";

export interface Ctx {
  paths: Paths;
  store: ProjectStore;
  library: Library;
}

interface CutResult {
  words: WordTiming[];
  cutRanges: CutRange[];
  takeGroups?: TakeGroup[];
  joinMetrics?: JoinMetrics;
  removedSpans: { atOriginalSec: number; removedSec: number; outputSec: number }[];
  outputPath: string;
  outputWavPath?: string;
  language?: string;
  languageDetected?: boolean;
  notes?: string[];
  transcriber?: string;
  transcriptCached?: boolean;
  transcriberReason?: string;
}

// One result per open store. Never trust a report loaded from a project file.
const lastQA = new WeakMap<ProjectStore, {
  sha256: string; settings: string; report: QAReport; filename: string;
}>();

function joinDismissalKey(p: Pick<ProjectState, "reviewDismissals" | "cutRanges">): string {
  return JSON.stringify(
    liveJoinDismissals(p, p.cutRanges).map((d) => [d.srcOutSec, d.srcInSec, d.reason]),
  );
}

/**
 * The cached verdict includes a join audit on the source, transcript and cut, and the joins a
 * person dismissed with their reasons: a dismiss, an undo or a new reason checks again. It also
 * names the media the blank and silence checks compared against (`--source`).
 */
function qaSettings(p: ProjectState, profile: string | undefined, denoiser: string, layoutHash: string | undefined, source: string): string {
  const joinMarks = (p.reviewDismissals ?? []).filter((d) => d.kind === "join").map((d) => [d.srcOutSec, d.srcInSec, d.reason]);
  return createHash("sha256").update(JSON.stringify([
    profile, denoiser, ...qaTarget(p), p.sourceVideoPath, p.words, p.cutRanges, layoutHash, joinMarks, source,
  ])).digest("hex");
}

/**
 * The media a delivery check compares a blank picture or silence against: the locked master for a
 * file made on it, as a final render does, otherwise the recording. The lock, final and export
 * checks agree on it, so an export only reuses a report from the check it would run itself.
 */
export function qaSourceFor(p: ProjectState, sha256: string): string {
  let master: ReturnType<typeof lockedMaster> | undefined;
  try {
    master = lockedMaster(p);
  } catch {
    master = undefined;
  }
  return master && master.sha256 !== sha256 ? master.videoPath : p.sourceVideoPath;
}

/** Cache only the measured report. Each export folds in its own plan problems. */
export function rememberFinalQA(ctx: Ctx, p: ProjectState, sha256: string, layoutHash: string, report: QAReport, file: string, source: string) {
  const settings = qaSettings(p, p.audioMetrics?.profile ?? p.config.micProfile, p.audioMetrics?.denoiser ?? "bypass", layoutHash, source);
  lastQA.set(ctx.store, { sha256, settings, report, filename: path.basename(file) });
}

type Stems = Record<string, string>;

export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

const MIN_RENDER_FREE_BYTES = 250 * 1024 * 1024;

/** Pre-flight disk-space guard so heavy renders never corrupt exports on a nearly full drive. */
export async function ensureDiskSpace(dir: string, minBytes = MIN_RENDER_FREE_BYTES): Promise<void> {
  if (typeof fs.statfs !== "function") return;
  try {
    await fs.mkdir(dir, { recursive: true });
    const stats = await fs.statfs(dir);
    const avail = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(avail) && avail < minBytes) {
      const mb = Math.max(0, Math.round(avail / (1024 * 1024)));
      const needMb = Math.round(minBytes / (1024 * 1024));
      throw new Error(`Not enough free disk space (${mb} MB available, need at least ${needMb} MB)`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Not enough free disk space")) throw err;
    /* Ignore filesystems that do not expose statfs */
  }
}

export async function workDir(ctx: Ctx, id: string, label: string): Promise<string> {
  const dir = path.join(ctx.store.dir(id), "work");
  await fs.mkdir(dir, { recursive: true });
  return fs.mkdtemp(path.join(dir, `${label}-${stamp()}-`));
}

const ownerFile = ".version-work.json";

/** Only version jobs move all durable outputs out of their work directory. */
async function versionWork(ctx: Ctx, id: string, label: string) {
  const dir = await workDir(ctx, id, label);
  await fs.writeFile(path.join(dir, ownerFile), JSON.stringify({ pid: process.pid, host: hostname() }), { flag: "wx" });
  return {
    dir,
    async [Symbol.asyncDispose]() {
      // A busy file on Windows can outlive the engine. Leave it for the next startup sweep.
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/** A killed server can leave detached encoders behind. Only reclaim marked work from an earlier boot. */
export async function cleanStaleWork(ctx: Ctx): Promise<void> {
  const root = ctx.paths.projectsDir;
  const beforeBoot = Date.now() - uptime() * 1000 - 60_000;
  const projects = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const work = path.join(root, project.name, "work");
    if (!(await fs.lstat(work).catch(() => null))?.isDirectory()) continue;
    const entries = await fs.readdir(work, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^(first-cut|recut|lock|sample|motion)-\d{4}-.*-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      const dir = path.join(work, entry.name);
      try {
        const marker = path.join(dir, ownerFile);
        const stat = await fs.lstat(marker);
        if (!stat.isFile() || stat.mtimeMs >= beforeBoot || stat.size > 1024) continue;
        const { pid, host } = JSON.parse(await fs.readFile(marker, "utf8"));
        if (host !== hostname() || !Number.isSafeInteger(pid) || pid <= 0 || pidAlive(pid)) continue;
        const info = await fs.lstat(dir);
        if (!info.isDirectory() || info.mtimeMs >= beforeBoot) continue;
        await fs.rm(dir, { recursive: true, force: true });
      } catch {
        // Unmarked legacy folders can still hold the only copy of a cut stem.
      }
    }
  }
}

export function engineLogger(job: JobContext, from = 0, to = 100) {
  return (line: string, p?: { pct: number; label: string }) => {
    if (p) job.progress(from + ((to - from) * p.pct) / 100, p.label);
    else job.log(line);
  };
}

export async function mustGet(ctx: Ctx, id: string): Promise<ProjectState> {
  const p = await ctx.store.get(id);
  if (!p) throw new NotFoundError(`project ${id} not found`);
  return p;
}

async function saveCut(ctx: Ctx, source: ProjectState, res: CutResult, title: string, prompt: string, resolves: string[], fresh?: ProjectState["sourceIdentity"]) {
  // A source with no sound gets no WAV, even when the engine names one.
  const wav = res.outputWavPath && existsSync(res.outputWavPath) ? res.outputWavPath : undefined;
  const stem = wav ? path.join(ctx.store.dir(source.id), "versions", "objects", `stem-${randomUUID()}.wav`) : undefined;
  return ctx.store.addVersion(source.id, {
    source,
    stem,
    onCommit: async (project) => {
      if (fresh) {
        project.sourceIdentity = fresh;
        project.language = res.language;
        project.languageDetected = res.languageDetected;
      }
      if (await sourceChanged(project)) throw new Error(SOURCE_CHANGED);
      if (fresh) {
        const info = await probeMedia(project.sourceVideoPath);
        project.sourceWidth = info.width;
        project.sourceHeight = info.height;
        project.sourceDurationSec = info.durationSec;
        project.sourceFps = info.fps;
      }
      // Move only after the store accepts the source revision, before it records the stem.
      if (wav && stem) await fs.rename(wav, stem);
    },
    filePath: res.outputPath,
    stage: "first_cut",
    title,
    prompt,
    cutMap: { removedSpans: res.removedSpans },
    cut: { words: res.words, cutRanges: res.cutRanges, takeGroups: res.takeGroups ?? source.takeGroups ?? [], joinMetrics: res.joinMetrics },
    resolvesNoteIds: resolves,
    move: true,
  });
}

// ---------------------------------------------------------------------------- Tab 1/2: cutting

export async function firstCut(ctx: Ctx, id: string, job: JobContext): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const identity = await sourceIdentity(p.sourceVideoPath);
  await using scratch = await versionWork(ctx, id, "first-cut");
  const out = scratch.dir;
  job.log(`Cut level: ${p.config.cutLevel}`);
  const extraFlags: string[] = ["--language", p.config.language ?? "auto"];
  if (p.config.autoRetakes === false) extraFlags.push("--no-auto-retakes");
  // Fillers are removed only when asked; otherwise the pace decides (listed for review, or kept as said).
  if (p.config.removeFillers === true) extraFlags.push("--remove-fillers");
  if (p.config.keepRepeats === true) extraFlags.push("--keep-repeats");
  if (p.config.joinFadeMs !== undefined) extraFlags.push("--fade-ms", String(p.config.joinFadeMs));
  const res = await runEngine<CutResult>(
    ctx.paths,
    "cut_engine",
    ["cut", p.sourceVideoPath, "--level", p.config.cutLevel, "--out", out, "--markers", p.config.spokenMarkers.join(","), ...extraFlags],
    engineLogger(job, 0, 90),
    {},
    job.signal,
  );
  const takes = res.takeGroups?.length ?? 0;
  job.log(`Transcriber: ${res.transcriber ?? "unknown"}; ${res.cutRanges.filter((r) => !r.kept).length} cuts${takes ? `; ${takes} take group(s)` : ""}`);
  job.signal.throwIfAborted();
  await saveCut(ctx, p, res, `First cut (${p.config.cutLevel})`, "", [], identity);
  job.job.result = { language: res.language, languageDetected: res.languageDetected, notes: res.notes,
    transcriber: res.transcriber, transcriptCached: res.transcriptCached, transcriberReason: res.transcriberReason };
  job.progress(100, "First cut ready");
}

/** Swap which take is kept within a detected multi-take group (non-destructive). */
export function selectTakeInState(p: ProjectState, groupId: string, takeIndex: number): { cutRanges: CutRange[]; takeGroups: TakeGroup[] } {
  const groups = (p.takeGroups ?? []).map((g) => ({ ...g, takes: g.takes.map((t) => ({ ...t })) }));
  const group = groups.find((g) => g.id === groupId);
  if (!group) throw new NotFoundError(`take group ${groupId} not found`);
  const chosen = group.takes.find((t) => t.takeIndex === takeIndex);
  if (!chosen) throw new NotFoundError(`take ${takeIndex} not found in group ${groupId}`);

  group.selectedIndex = takeIndex;
  group.selectedTake = takeIndex;
  delete group.proposed;
  for (const t of group.takes) t.selected = t.takeIndex === takeIndex;

  let ranges = p.cutRanges.map((r) => ({ ...r }));
  const words = [...(p.words ?? [])].sort((a, b) => a.start - b.start);
  for (const t of group.takes) {
    if (ranges.some((r) => r.takeGroupId === groupId && r.takeIndex === t.takeIndex)) continue;
    // No range of its own yet: split one out in the quiet around the take's words.
    // Use word centres so an overlapping neighbour does not join this take.
    const first = words.findIndex((w) => (w.start + w.end) / 2 >= t.start);
    let last = -1;
    words.forEach((w, k) => {
      if ((w.start + w.end) / 2 < t.end) last = k;
    });
    const a = first >= 0 && words[first].start <= t.start + 0.05 ? edgeBefore(words, first) : t.start;
    const b = last >= 0 && words[last].end >= t.end - 0.05 ? edgeAfter(words, last) : t.end;
    ranges = splitAt(ranges, [a, b], words);
    for (const r of ranges) {
      if (r.srcStart >= a - 1e-4 && r.srcEnd <= b + 1e-4 && (r.kept || r.reason === "retake" || r.reason === "mistake")) {
        Object.assign(r, { takeGroupId: groupId, takeIndex: t.takeIndex, takeCount: group.takes.length, takeScore: t.score });
      }
    }
  }
  for (const r of ranges) {
    if (r.takeGroupId !== groupId || r.takeIndex === undefined) continue;
    const keepThis = r.takeIndex === takeIndex;
    decideRange(r, keepThis);
    r.reason = keepThis ? "speech" : "retake";
    delete r.reviewNote;
  }
  let rec = 0;
  for (const r of ranges) {
    r.duration = Number((r.srcEnd - r.srcStart).toFixed(6));
    r.recStart = Number(rec.toFixed(6));
    if (r.kept) rec += r.duration;
  }
  if (!ranges.some((r) => r.kept)) throw new Error("At least one range must remain kept.");
  return { cutRanges: assignDecisions(ranges), takeGroups: groups };
}

/** Apply a handle trim or put-it-back toggle to one range; ranges stay contiguous. */
export function applyRangePatch(ranges: CutRange[], rangeId: string, patch: { kept?: boolean; srcStart?: number; srcEnd?: number }, fps = 0): CutRange[] {
  const parsed = cutPatch.parse(patch);
  const list = ranges.map((r) => ({ ...r }));
  const i = list.findIndex((r) => r.id === rangeId);
  if (i < 0) throw new NotFoundError(`range ${rangeId} not found`);
  const r = list[i];
  if ((!i && parsed.srcStart !== undefined && parsed.srcStart !== r.srcStart) ||
      (i === list.length - 1 && parsed.srcEnd !== undefined && parsed.srcEnd !== r.srcEnd))
    throw new Error("The outer edges of the source are fixed. Adjust an interior cut instead.");
  if (parsed.kept !== undefined) decideRange(r, parsed.kept);
  if (Number.isFinite(fps) && fps > 1) {
    if (i > 0 && parsed.srcStart !== undefined) parsed.srcStart = edgeFrame(parsed.srcStart, fps, r.kept) / fps;
    if (i + 1 < list.length && parsed.srcEnd !== undefined) parsed.srcEnd = edgeFrame(parsed.srcEnd, fps, !r.kept) / fps;
  }
  const used = new Set(list.map((x) => x.id));
  // Trimming a kept range next to another kept range opens a cut between them: the neighbour never
  // grows into the trimmed part.
  const trimmed = (a: number, b: number, side: string): CutRange => {
    let n = 1;
    while (used.has(`${r.id}-${side}${n}`)) n++;
    used.add(`${r.id}-${side}${n}`);
    return { id: `${r.id}-${side}${n}`, srcStart: a, srcEnd: b, recStart: 0, duration: 0, kept: false, reason: "trim" };
  };
  let before: CutRange | null = null;
  let after: CutRange | null = null;
  if (parsed.srcStart !== undefined) {
    const lo = i > 0 ? list[i - 1].srcStart : 0;
    const old = r.srcStart;
    r.srcStart = Math.min(Math.max(parsed.srcStart, lo), r.srcEnd);
    if (i > 0 && r.kept && list[i - 1].kept && r.srcStart > old) before = trimmed(old, r.srcStart, "t");
    else if (i > 0) list[i - 1].srcEnd = r.srcStart;
  }
  if (parsed.srcEnd !== undefined) {
    const hi = i + 1 < list.length ? list[i + 1].srcEnd : r.srcEnd;
    const old = r.srcEnd;
    r.srcEnd = Math.max(Math.min(parsed.srcEnd, hi), r.srcStart);
    if (i + 1 < list.length && r.kept && list[i + 1].kept && r.srcEnd < old) after = trimmed(r.srcEnd, old, "u");
    else if (i + 1 < list.length) list[i + 1].srcStart = r.srcEnd;
  }
  if (after) list.splice(i + 1, 0, after);
  if (before) list.splice(i, 0, before);
  const cleaned = list.filter((x) => x.srcEnd - x.srcStart > 1e-4);
  let rec = 0;
  for (const x of cleaned) {
    x.duration = Number((x.srcEnd - x.srcStart).toFixed(6));
    x.recStart = Number(rec.toFixed(6));
    if (x.kept) rec += x.duration;
  }
  return assignDecisions(cleaned);
}

function cutPrompt(p: ProjectState, notes: ProjectState["notes"], extra?: string): string {
  const ranges = p.cutRanges.map((r) => ({ id: r.id, srcStart: r.srcStart, srcEnd: r.srcEnd, kept: r.kept, reason: r.reason, text: r.text, recStart: r.recStart, duration: r.duration }));
  return [
    "You are editing a talking-head video cut in Vibe Edit. Each range is a span of the SOURCE video; kept ranges play in order.",
    "Feedback notes use OUTPUT time of the reviewed version; a kept range starting at recStart plays from recStart to recStart+duration.",
    `Ranges: ${JSON.stringify(ranges)}`,
    `Notes: ${JSON.stringify(notes.map((n) => ({ id: n.id, at: n.timestampSec, end: n.endTimestampSec, quote: n.spokenQuote, text: n.text })))}`,
    `Durable rules: ${JSON.stringify(p.rules.map((r) => r.rule))}`,
    extra ? `Extra instruction: ${extra}` : "",
    'Reply with JSON only: {"edits":[{"rangeId":"r0003","kept":true},{"rangeId":"r0007","srcEnd":12.34}],"summary":"..."}',
  ].join("\n");
}

export async function applyCutFeedback(
  ctx: Ctx,
  id: string,
  job: JobContext,
  body: { noteIds?: string[]; prompt?: string; agent?: AgentRuntimeId; timeoutMs?: number },
): Promise<void> {
  const p = await mustGet(ctx, id);
  let ranges = p.cutRanges;
  if (!p.cutRanges.length) throw new Error("run the first cut before applying feedback");
  const requested = new Set(body.noteIds);
  const queued = notesForVersion(p, p.activeVersionId, "review");
  const notes = queued.filter(n => requested.has(n.id));
  if (notes.length !== requested.size) throw new Error("Review open notes on this version before applying feedback.");
  let resolved: string[] = [];
  if (notes.length || body.prompt) {
    // A saved preference, including "auto" on a migrated project, never
    // authorizes forwarding notes or transcripts to another AI.
    const agent = body.agent ? await pickAgent(body.agent, ctx.paths, undefined, true) : null;
    if (!agent?.signedIn && (!p.cutsPending || body.prompt || (body.agent && body.agent !== "manual"))) {
      throw new Error("Make the range edits in this chat, then run vibe_apply_cut_feedback with just projectId. Review the new cut before resolving notes.");
    }
    if (agent?.signedIn) {
      job.progress(5, `Asking ${agent.name}`);
      const reply = await runAgent(agent.id, cutPrompt(p, notes, body.prompt), ctx.paths, {
        cwd: ctx.store.dir(id), signal: job.signal, timeoutMs: body.timeoutMs,
        onLine: (l) => job.log(l),
      });
      const parsed = extractJson<{ edits?: Array<{ rangeId: string; kept?: boolean; srcStart?: number; srcEnd?: number }>; summary?: string }>(reply);
      if (!parsed?.edits) throw new Error("agent reply had no edits JSON");
      for (const { rangeId, ...patch } of parsed.edits) ranges = applyRangePatch(ranges, rangeId, patch, p.sourceFps);
      resolved = notes.map((n) => n.id);
      job.log(`Agent: ${parsed.summary ?? `${parsed.edits.length} edits`}`);
    }
  }
  await ensureDiskSpace(ctx.store.dir(id));
  await using scratch = await versionWork(ctx, id, "recut");
  const out = scratch.dir;
  const rangesFile = path.join(out, "ranges.json");
  await fs.writeFile(rangesFile, JSON.stringify({ cutRanges: ranges, words: p.words }));
  const res = await runEngine<CutResult>(
    ctx.paths,
    "cut_engine",
    ["render", p.sourceVideoPath, "--ranges", rangesFile, "--out", out, ...(p.config.joinFadeMs !== undefined ? ["--fade-ms", String(p.config.joinFadeMs)] : [])],
    engineLogger(job, 20, 95),
    {},
    job.signal,
  );
  job.signal.throwIfAborted();
  const { version } = await saveCut(ctx, p, { ...res, words: p.words }, resolved.length ? `Cut feedback (${resolved.length} notes)` : "Re-cut with range edits", body.prompt ?? "", resolved);
  const open = queued.filter(n => !resolved.includes(n.id));
  const hint = notes.length && !resolved.length ? " Apply the remaining edits in chat and check the new cut." : "";
  const message = open.length
    ? `Cut ${version.id} rendered. ${open.length} note${open.length === 1 ? " stays" : "s stay"} open on ${p.activeVersionId}.${hint}`
    : "New cut ready";
  // Return the committed record. The project may have advanced by the time a caller reads it again.
  job.job.result = {
    versionId: version.id, outputPath: version.videoPath, durationSec: version.durationSec,
    reviewedVersionId: p.activeVersionId, openNoteIds: open.map(n => n.id), message,
  };
  if (open.length) job.log(message);
  job.progress(100, message);
}

// ---------------------------------------------------------------------------- lock: audio + colour

interface MasterResult extends AudioMetrics {
  outputPath: string;
  passed: boolean;
}

export async function lockCut(
  ctx: Ctx,
  id: string,
  job: JobContext,
  body: {
    micProfile?: ProjectState["config"]["micProfile"];
    colorGrade?: ProjectState["config"]["colorGrade"];
    customLutPath?: string;
    colorPreset?: string | null;
    colorLook?: ColorLook | null;
    fromLog?: string | null;
    targetLufs?: number;
    declick?: boolean;
    dereverb?: boolean;
  },
): Promise<void> {
  // MCP callers can lock directly after changing ranges. Never master the stale preview.
  if ((await mustGet(ctx, id)).cutsPending) {
    await applyCutFeedback(ctx, id, job, {});
    job.signal.throwIfAborted();
  }
  const source = await mustGet(ctx, id);
  if (source.cutsPending) throw new Error("The cut changed during rendering. Review and try again.");
  const { declick, dereverb, ...configPatch } = body;
  const p = { ...source, config: { ...source.config, ...configPatch } };
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  if (!active) throw new Error("no version to lock; run the first cut");
  await ensureDiskSpace(ctx.store.dir(id));
  await using scratch = await versionWork(ctx, id, "lock");
  const out = scratch.dir;
  const graded = path.join(out, "graded.mp4");
  const gradeArgs: string[] = [active.videoPath, "--level", p.config.colorGrade, "--out", graded, "--intermediate"];
  if ((p.config.colorGrade === "heavy" || p.config.colorGrade === "custom") && p.config.customLutPath) {
    gradeArgs.push("--lut", p.config.customLutPath);
  }
  if (p.config.colorPreset) gradeArgs.push("--preset", p.config.colorPreset);
  if (p.config.colorLook && Object.keys(p.config.colorLook).length) gradeArgs.push("--look", JSON.stringify(p.config.colorLook));
  if (p.config.fromLog) gradeArgs.push("--from-log", p.config.fromLog);
  const stems = await ctx.store.readSide<Stems>(id, "stems.json", {});
  const audioSrc = stems[active.id] ?? active.videoPath;
  const final = path.join(out, "locked_master.mp4");
  const track = path.join(out, "master.m4a");
  const audioArgs: string[] = [audioSrc, "--mic", p.config.micProfile, "--out", track];
  if (p.config.targetLufs !== undefined) audioArgs.push("--target", String(p.config.targetLufs));
  if (p.config.useAuphonicIfConfigured) audioArgs.push("--use-auphonic");
  if (declick) audioArgs.push("--declick");
  if (dereverb) audioArgs.push("--dereverb");
  const controller = new AbortController();
  const signal = AbortSignal.any([job.signal, controller.signal]);
  const progress = { picture: 0, sound: 0 };
  const logger = (part: keyof typeof progress) => (line: string, update?: { pct: number; label: string }) => {
    if (!update) return job.log(line);
    progress[part] = update.pct;
    job.progress((progress.picture + progress.sound) * 0.4, update.label);
  };
  const engines = [
    runEngine<ColorMetrics & { outputPath: string }>(ctx.paths, "color_grade", gradeArgs, logger("picture"), {}, signal),
    runEngine<MasterResult>(ctx.paths, "audio_master", audioArgs, logger("sound"), {}, signal),
  ] as const;
  const [color, audio] = await Promise.all(engines).catch(async error => {
    controller.abort();
    await Promise.allSettled(engines);
    throw error;
  });
  job.progress(82, "Joining picture and mastered sound");
  await runEngine(ctx.paths, "audio_master", [track, "--mux-only", "--video", graded, "--out", final], undefined, {}, job.signal);
  job.progress(88, "Delivery QA");
  const qa = await runEngine<QAReport>(ctx.paths, "qa_checks", [
    final, "--source", p.sourceVideoPath, "--mic", p.config.micProfile, "--denoiser", audio.denoiser, ...qaTarget(p),
  ], undefined, {}, job.signal);
  foldJoinContacts(qa, await joinContacts(ctx, p, job.signal));
  const audioMetrics: AudioMetrics = {
    integratedLufs: qa.audioMetrics?.integratedLufs ?? audio.integratedLufs,
    truePeakDbtp: qa.audioMetrics?.truePeakDbtp ?? audio.truePeakDbtp,
    sampleRate: audio.sampleRate,
    channels: audio.channels,
    profile: audio.profile,
    denoiser: audio.denoiser,
    ...(audio.humNotchHz !== undefined ? { humNotchHz: audio.humNotchHz } : {}),
    ...(audio.noiseFloorDbfs !== undefined ? { noiseFloorDbfs: audio.noiseFloorDbfs } : {}),
    ...(audio.postNoiseFloorDbfs !== undefined ? { postNoiseFloorDbfs: audio.postNoiseFloorDbfs } : {}),
    ...(audio.postHissFloorDbfs !== undefined ? { postHissFloorDbfs: audio.postHissFloorDbfs } : {}),
    ...(audio.snrDb !== undefined ? { snrDb: audio.snrDb } : {}),
  };
  job.signal.throwIfAborted();
  const { version } = await ctx.store.addVersion(id, {
    source,
    master: {
      audioMetrics,
      colorMetrics: {
        detectedLog: color.detectedLog,
        detectedLogCurve: color.detectedLogCurve ?? null,
        detectedHdr: color.detectedHdr ?? null,
        hdrApplied: color.hdrApplied ?? false,
        level: color.level,
        preset: color.preset ?? null,
        look: color.look ?? null,
        lutPath: color.lutPath ?? null,
        meanLumaDelta: color.meanLumaDelta,
      },
      config: configPatch,
    },
    filePath: final,
    stage: "locked_master",
    title: `Locked master (${p.config.micProfile}, ${p.config.colorPreset || p.config.colorGrade} grade)`,
    qa,
    move: true,
  });
  lastQA.set(ctx.store, {
    sha256: version.sha256, settings: qaSettings(p, p.config.micProfile, audio.denoiser, undefined, p.sourceVideoPath),
    report: qa, filename: path.basename(final),
  });
  job.log(`Master ${audioMetrics.integratedLufs} LUFS / ${audioMetrics.truePeakDbtp} dBTP via ${audio.denoiser}; QA ${qa.passed ? "passed" : "flagged"}`);
  job.progress(100, "Cut locked and mastered");
}

// ---------------------------------------------------------------------------- Tab 3: motion

/**
 * The kept range a source word belongs to: the midpoint first, otherwise the range with the largest
 * overlap if at least MIN_WORD_OVERLAP_SEC of the word is kept. The same rule as the engine, MCP and
 * the Studio (keptRangeForWord in the shared package).
 */
export { MIN_WORD_OVERLAP_SEC };
export const rangeForWord = keptRangeForWord;

/** QA judges loudness against the project's own target (lock_cut_and_master targetLufs), not a fixed -16. */
export function qaTarget(p: ProjectState): string[] {
  return p.config.targetLufs !== undefined ? ["--target", String(p.config.targetLufs)] : [];
}

/** Cuts and words in output seconds of the current cut, for placing a punch-in. */
export function punchSnapData(p: ProjectState): { joins: number[]; words: WordTiming[] } {
  const joins: number[] = [];
  let lastEnd: number | null = null;
  for (const r of p.cutRanges) {
    if (!r.kept) continue;
    if (lastEnd !== null && Math.abs(r.srcStart - lastEnd) > 1e-4) joins.push(Number(r.recStart.toFixed(3)));
    lastEnd = r.srcEnd;
  }
  return { joins, words: outputWords(p) };
}

export function outputWords(p: ProjectState): WordTiming[] {
  const kept = p.cutRanges.filter((r) => r.kept);
  if (!kept.length) return p.cutRanges.length ? [] : p.words;
  const out: WordTiming[] = [];
  for (const w of p.words) {
    const r = rangeForWord(kept, w);
    if (!r) continue;
    const shift = r.recStart - r.srcStart;
    out.push({ ...w, start: Math.max(r.recStart, w.start + shift), end: Math.min(r.recStart + r.duration, w.end + shift) });
  }
  return out;
}

const LEAD_FILLER = new Set(["so", "and", "but", "okay", "ok", "now", "well", "um", "uh", "like", "basically", "actually"]);
const WEAK_END = new Set([
  "a", "an", "the", "to", "of", "and", "or", "but", "if", "for", "with", "in", "on", "at", "by", "from", "that", "this",
  "is", "are", "was", "be", "get", "got", "you", "you're", "your", "my", "i", "i'm", "we", "it", "it's", "so", "just", "can",
  "more", "most", "very", "really",
]);

/** A short on-screen line from a spoken sentence: no leading filler, cut at a clause, never ending on a small word. */
export function beatHeadline(text: string, maxWords = 7): string {
  const words = text.replace(/[.?!]+$/, "").split(/\s+/).filter(Boolean);
  while (words.length > 2 && LEAD_FILLER.has(words[0].toLowerCase().replace(/[,.]/g, ""))) words.shift();
  const clause = words.findIndex((w) => /[,;:]$/.test(w));
  let out = clause >= 1 && clause < maxWords ? words.slice(0, clause + 1) : words.slice(0, maxWords);
  while (out.length > 2 && WEAK_END.has(out[out.length - 1].toLowerCase().replace(/[,;:]$/, ""))) out = out.slice(0, -1);
  let line = out.join(" ").replace(/[,;:]$/, "");
  line = line.charAt(0).toUpperCase() + line.slice(1);
  return out.length < words.length ? `${line}...` : line;
}

const CATEGORY_RULES: Array<[MotionTemplate["category"], RegExp]> = [
  ["data", /(\d|percent|%|\$|million|billion|thousand|double|half|twice)/i],
  ["compare", /\b(vs\.?|versus|instead of|compared|better than|worse than|before and after)\b/i],
  ["process", /\b(first|second|third|step|then|next|finally)\b/i],
  ["ui", /\b(click|open|tap|button|settings|menu|screen|app|dashboard)\b/i],
];

/**
 * Deterministic beat plan: sentences from the locked cut, the hook first, then data, comparisons,
 * steps and UI moments get graphics, with the style's pacing rules (max consecutive animations,
 * minimum hold) enforced. Everything else stays on the speaker.
 */
export function planBeatsFor(p: ProjectState, templates: MotionTemplate[], style: StyleTokens | null, sixtySecondTest = false): MotionBeat[] {
  const words = outputWords(p);
  const sentences: WordTiming[][] = [];
  for (const w of words) {
    const cur = sentences[sentences.length - 1];
    if (!cur || /[.?!]$/.test(cur[cur.length - 1].word) || w.start - cur[cur.length - 1].end > 0.7) sentences.push([w]);
    else cur.push(w);
  }
  const usable = templates.filter((t) => t.curation !== "cut" && t.aspects.includes(p.config.aspectRatio));
  const pick = (cat: MotionTemplate["category"]) =>
    usable.filter((t) => t.category === cat).sort((a, b) => Number(b.curation === "keep") - Number(a.curation === "keep"))[0] ?? null;
  const maxRun = style?.pacingRules.maxConsecutiveAnimations ?? 2;
  const minHold = style?.pacingRules.minHoldSec ?? 1.2;
  const beats: MotionBeat[] = [];
  let run = 0;
  sentences.forEach((s, i) => {
    const start = s[0].start;
    const end = Math.max(s[s.length - 1].end, start + minHold);
    if (sixtySecondTest && start >= 60) return;
    const text = s.map((w) => w.word).join(" ");
    const cat = i === 0 ? "hook" : CATEGORY_RULES.find(([, re]) => re.test(text))?.[0];
    const template = cat && run < maxRun ? pick(cat) : null;
    run = template ? run + 1 : 0;
    const number = /(\$?\d[\d,.]*\s?(%|x|k|m|percent)?)/i.exec(text)?.[1];
    beats.push({
      id: `b${String(beats.length + 1).padStart(3, "0")}`,
      startSec: Number(start.toFixed(3)),
      endSec: Number(end.toFixed(3)),
      spokenText: text,
      templateSlug: template?.slug ?? null,
      shotType: template ? (cat === "hook" ? "text_behind" : cat === "ui" ? "screen_zoom" : "split") : "a_roll",
      props: template ? { text: number ?? beatHeadline(text), subtext: number ? beatHeadline(text) : "" } : {},
      sfxCue: template ? (cat === "hook" ? "soft-whoosh" : "subtle-click") : undefined,
      status: "planned",
    });
  });
  return beats;
}

export async function planBeats(ctx: Ctx, id: string, job: JobContext, body: { styleId?: string; prompt?: string; agent?: AgentRuntimeId; sixtySecondTest?: boolean; timeoutMs?: number }): Promise<void> {
  const p = await mustGet(ctx, id);
  lockedMaster(p);
  if (!p.words.length) throw new Error("no transcript words: beat planning needs Whisper (run `vibe-edit doctor`) or an agent");
  const styleId = body.styleId ?? p.config.activeStyleId;
  const style = styleId ? await ctx.library.getStyle(styleId) : null;
  const templates = await ctx.library.templates();
  job.progress(20, "Planning beats");
  let beats = planBeatsFor(p, templates, style, body.sixtySecondTest);
  if (body.prompt) {
    if (!body.agent || body.agent === "manual") throw new Error("Plan local beats without prompt, then refine the plan in this chat.");
    const agent = await pickAgent(body.agent, ctx.paths, undefined, true);
    if (!agent) throw new Error(agentUnavailable(body.agent, true));
    if (!agent.signedIn) throw new Error("Runner sign-in unconfirmed. Plan local beats without prompt and refine them in this chat.");
    job.progress(40, `Refining with ${agent.name}`);
    const reply = await runAgent(agent.id, motionPrompt(beats, templates, style, body.prompt), ctx.paths, {
      cwd: ctx.store.dir(id), signal: job.signal, timeoutMs: body.timeoutMs,
      onLine: (l) => job.log(l),
    });
    beats = mergeBeats(beats, extractJson(reply), templates);
  }
  job.signal.throwIfAborted();
  await ctx.store.update(id, (proj) => {
    assertEditCurrent(proj, p);
    proj.beats = beats;
    if (styleId) proj.config.activeStyleId = styleId;
    proj.currentTab = "motion";
  });
  const summary = beatPlanSummary(beats, outputWords(p).at(-1)?.end ?? 0, Boolean(body.sixtySecondTest));
  job.log(`${summary.graphicBeats} graphic beats of ${summary.beats}`);
  if (summary.note) job.log(summary.note);
  job.job.result = summary;
  job.progress(100, "Beats planned");
}

/** What a beat plan covers, with a note when the 60 second test left the rest of the video unplanned. */
export function beatPlanSummary(beats: MotionBeat[], videoSec: number, sixtySecondTest: boolean) {
  const partial = sixtySecondTest && videoSec > 60;
  return {
    beats: beats.length,
    graphicBeats: beats.filter((b) => b.templateSlug).length,
    plannedUntilSec: partial ? 60 : Number(videoSec.toFixed(3)),
    ...(partial ? { note: `Planned the first 60 seconds of ${Math.round(videoSec)}. Turn off the 60 second test to plan the rest.` } : {}),
  };
}

function motionPrompt(beats: MotionBeat[], templates: MotionTemplate[], style: StyleTokens | null, instruction: string): string {
  return [
    "You plan motion-graphic beats for a talking-head video in Vibe Edit.",
    `Templates: ${JSON.stringify(templates.map((t) => ({ slug: t.slug, category: t.category, whenToUse: t.whenToUse, props: t.propsSchema })))}`,
    style ? `Locked style: ${JSON.stringify(style)}` : "No locked style.",
    `Current beats: ${JSON.stringify(beats)}`,
    `Instruction: ${instruction}`,
    'Reply with JSON only: {"beats":[{"id":"b001","templateSlug":"slug-or-null","shotType":"split","props":{},"sfxCue":"subtle-click"}]}',
  ].join("\n");
}

function mergeBeats(beats: MotionBeat[], reply: unknown, templates: MotionTemplate[]): MotionBeat[] {
  const list = (reply as { beats?: unknown[] } | null)?.beats;
  if (!Array.isArray(list)) throw new Error("agent reply had no beats JSON");
  const slugs = new Set(templates.map((t) => t.slug));
  return beats.map((b) => {
    const raw = list.find((x) => (x as { id?: string })?.id === b.id);
    if (!raw) return b;
    const patch = motionBeatPatch.parse(raw);
    if (patch.templateSlug && !slugs.has(patch.templateSlug)) delete patch.templateSlug;
    return { ...b, ...patch, status: "planned" } as MotionBeat;
  });
}

type RenderSelection = { beatIds?: string[]; engine?: ProjectState["config"]["preferredEngine"] };

export async function renderMotion(ctx: Ctx, id: string, job: JobContext, body: RenderSelection): Promise<void> {
  const p = await mustGet(ctx, id);
  await renderDraft(ctx, p, job, body, p.beats);
}

async function renderDraft(ctx: Ctx, p: ProjectState, job: JobContext, body: RenderSelection, plan: MotionBeat[], resolvesNoteIds?: string[]): Promise<void> {
  const { id } = p;
  const base = lockedMaster(p);
  const templates = await ctx.library.templates();
  const style = p.config.activeStyleId ? await ctx.library.getStyle(p.config.activeStyleId) : null;
  await ensureDiskSpace(ctx.store.dir(id));
  await using scratch = await versionWork(ctx, id, "motion");
  const out = scratch.dir;
  // A template picked on an A-roll beat renders too, as a full graphic, and the log says so.
  const chosen = plan.filter((b) => b.templateSlug && (!body.beatIds || body.beatIds.includes(b.id)));
  for (const b of chosen) {
    if (b.shotType === "a_roll") job.log(`${b.id}: a template on an A-roll beat renders as a full graphic. Use a mix overlay to keep the speaker in view.`);
  }
  const scenes = [];
  for (const b of chosen) {
    if (!/^[\w-]+$/.test(b.id)) throw new Error("Invalid graphic beat ID.");
    const t = templates.find((x) => x.slug === b.templateSlug);
    const engine = body.engine ?? t?.engine ?? p.config.preferredEngine;
    const dir = t ? await ctx.library.templateDir(t.slug) : null;
    let project: string | undefined;
    if (dir && engine === "hyperframes") {
      project = path.join(out, "beats", b.id);
      await fs.cp(dir, project, { recursive: true });
      // HyperFrames renders the folder's index.html; library templates may ship viewer.html as their page.
      if (!existsSync(path.join(project, "index.html")) && existsSync(path.join(project, "viewer.html"))) {
        await fs.copyFile(path.join(project, "viewer.html"), path.join(project, "index.html"));
      }
      await fs.writeFile(path.join(project, "props.json"), JSON.stringify({ ...b.props, style }, null, 2));
    }
    scenes.push({ id: b.id, start: b.startSec, end: b.endSec, kind: "graphic", engine, project, text: b.props.text ?? b.spokenText, subtext: b.props.subtext ?? "", props: b.props });
  }
  const doc = { width: base.width, height: base.height, fps: base.fps || 30, base: base.videoPath, audio: base.videoPath, style: style ?? undefined, scenes };
  const scenesFile = path.join(out, "scenes.json");
  await fs.writeFile(scenesFile, JSON.stringify(doc, null, 2));
  const res = await runEngine<{ outputPath: string; slices: Array<{ sceneId?: string; engine: string }> }>(
    ctx.paths, "motion_render", ["render", scenesFile, "--out", path.join(out, "motion.mp4")], engineLogger(job, 0, 85), {}, job.signal,
  );
  const fallbacks: string[] = [];
  for (const s of res.slices) {
    if (!s.sceneId) continue;
    job.log(`${s.sceneId}: ${s.engine}`);
    if (s.engine.includes("fallback")) fallbacks.push(s.sceneId);
  }
  if (fallbacks.length) {
    job.job.exportWarning = `${fallbacks.length} beat(s) used the built-in text card because their template could not render: ${fallbacks.join(", ")}.`;
  }
  const stillsDir = path.join(ctx.store.dir(id), "stills", path.basename(out));
  await fs.mkdir(stillsDir, { recursive: true });
  const stills: Record<string, string> = {};
  for (const b of chosen) {
    job.signal.throwIfAborted();
    const still = path.join(stillsDir, `${b.id}.jpg`);
    await runEngineStill(res.outputPath, (b.startSec + b.endSec) / 2, still).then(() => (stills[b.id] = ctx.store.mediaUrl(id, still))).catch(() => undefined);
  }
  job.signal.throwIfAborted();
  const beats = plan.map((b): MotionBeat => {
    if (chosen.some((c) => c.id === b.id)) return { ...b, status: "rendered", previewStillUrl: stills[b.id] };
    return { ...b, status: b.status === "rendered" ? "planned" : b.status, previewStillUrl: undefined };
  });
  const { version } = await ctx.store.addVersion(id, {
    source: p, beats, resolvesNoteIds, filePath: res.outputPath, stage: "motion_draft", title: `Motion draft (${chosen.length} beats)`, move: true,
  });
  const message = `Motion draft saved as ${version.id}. Open it in Video & feedback to watch it.`;
  job.job.result = { versionId: version.id, outputPath: version.videoPath, beats: chosen.length, message };
  job.log(message);
  job.progress(100, "Motion draft ready");
}

async function runEngineStill(video: string, at: number, out: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => {
    const c = spawn(mediaTool("ffmpeg"), ["-hide_banner", "-y", "-ss", at.toFixed(3), "-i", video, "-frames:v", "1", "-q:v", "3", out]);
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve() : reject(new Error("still failed"))));
  });
}

export async function applyMotionFeedback(
  ctx: Ctx,
  id: string,
  job: JobContext,
  body: { noteIds: string[]; prompt?: string; agent?: AgentRuntimeId; timeoutMs?: number },
): Promise<void> {
  const p = await mustGet(ctx, id);
  lockedMaster(p);
  if (!body.agent || body.agent === "manual") throw new Error("Apply the motion notes in this chat or explicitly name an authorized runner for this request.");
  const agent = await pickAgent(body.agent, ctx.paths, undefined, true);
  if (!agent) throw new Error(agentUnavailable(body.agent, true));
  if (!agent.signedIn) throw new Error("Runner sign-in unconfirmed. Apply the motion notes in this chat.");
  const requested = new Set(body.noteIds);
  const notes = notesForVersion(p, p.activeVersionId, "motion").filter(n => requested.has(n.id));
  if (notes.length !== requested.size) throw new Error("Review open notes on this version before applying feedback.");
  const templates = await ctx.library.templates();
  const style = p.config.activeStyleId ? await ctx.library.getStyle(p.config.activeStyleId) : null;
  const instruction = [
    ...notes.map((n) => `At ${n.timestampSec.toFixed(2)}s: ${n.text}${n.bikeMethod ? ` (rule: ${n.bikeMethod.invariantRule})` : ""}`),
    body.prompt ?? "",
    ...p.rules.map((r) => `Rule: ${r.rule}`),
  ].filter(Boolean).join("\n");
  job.progress(10, `Asking ${agent.name}`);
  const reply = await runAgent(agent.id, motionPrompt(p.beats, templates, style, instruction), ctx.paths, { cwd: ctx.store.dir(id), signal: job.signal, timeoutMs: body.timeoutMs, onLine: (l) => job.log(l) });
  const beats = mergeBeats(p.beats, extractJson(reply), templates);
  job.signal.throwIfAborted();
  job.progress(40, "Rendering revised beats");
  await renderDraft(ctx, p, job, {}, beats, notes.map((n) => n.id));
}

// ---------------------------------------------------------------------------- sample project & exports

// A deterministic first edit. Titles match the on-screen text, with no speech model required.
export async function createSampleProject(ctx: Ctx): Promise<ProjectState> {
  const samples = path.join(ctx.paths.home, "samples");
  await fs.mkdir(samples, { recursive: true });
  const file = path.join(samples, "field-notes-v1.mp4");
  await fs.copyFile(path.join(ctx.paths.repoRoot, "assets", "field-notes.mp4"), file, fs.constants.COPYFILE_EXCL)
    .catch((e) => { if (e.code !== "EEXIST") throw e; });
  const p = await ctx.store.create({
    name: "Field Notes", sourceVideoPath: file,
    config: { micProfile: "off", cutLevel: "tight", colorGrade: "off" },
  });
  const titles = ["After the rain", "The long way", "Home again"];
  const words = [0, 3.6, 7].flatMap((start, i) =>
    ("Field Notes " + titles[i]).split(" ").map((word, j) => ({
      word, start: start + j * 0.44, end: start + (j + 1) * 0.44,
    })));
  const bounds = [0, 2.65, 3.6, 6.2, 7, 9.5];
  const cutRanges = bounds.slice(1).map((end, i) => ({
    srcStart: bounds[i], srcEnd: end, kept: i % 2 === 0, reason: i % 2 ? "silence" : "speech",
  }));
  await using scratch = await versionWork(ctx, p.id, "sample");
  const out = scratch.dir;
  const ranges = path.join(out, "ranges.json");
  await fs.writeFile(ranges, JSON.stringify({ words, cutRanges }));
  const res = await runEngine<CutResult>(ctx.paths, "cut_engine", ["render", file, "--ranges", ranges, "--out", out]);
  await saveCut(ctx, p, { ...res, words }, "Two pauses trimmed", "", []);
  return mustGet(ctx, p.id);
}

/** Single allowlist for staging, the export browser and direct attachment links. */
export async function inspectDeliverable(file: string) {
  if (!/^[^.].*(\.(mp4|mov|wav|otio|fcpxml|xml|edl|srt|vtt|cube)|-(chapters|description)\.txt)$/i.test(path.basename(file))) return null;
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || !stat.size) return null;
  if (/\.(srt|vtt)$/i.test(file)) {
    // Also hide empty/header-only captions left behind by older releases.
    const handle = await fs.open(file, "r");
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
      const head = buffer.toString("utf8", 0, bytesRead);
      if (!/--> [\d:.,]+\r?\n[^\S\r\n]*\S/.test(head)) return null;
    } finally {
      await handle.close();
    }
  }
  return stat;
}

/** A hook may render the file or just guard the normal export against stale inputs. */
export type ExportHook = (
  ctx: Ctx, p: ProjectState, format: string, output: string, job: JobContext, channels?: "mono" | "stereo", source?: "active" | "plan", mixId?: string,
) => Promise<{
  video?: { videoPath: string; sha256: string };
  label?: string; warning?: string; qa?: QAReport; loudness?: unknown;
  layout?: string; problems?: string[];
  assertCurrent?: (current: ProjectState) => void | Promise<void>;
} | null>;
export const EXPORT_HOOKS: ExportHook[] = [];

export async function exportDeliverable(
  ctx: Ctx,
  id: string,
  job: JobContext,
  format: "mp4" | "prores_alpha_plates" | "fcpxml" | "otio" | "edl" | "srt" | "vtt" | "wav_stem",
  opts: { channels?: "mono" | "stereo"; preset?: "review" | "phone"; source?: "active" | "plan"; mixId?: string } = {},
): Promise<string> {
  const { signal } = job;
  signal.throwIfAborted();
  const p = await mustGet(ctx, id);
  if (p.cutsPending) throw new Error("Render or reset the pending cut changes before exporting.");
  if (opts.mixId !== undefined && (format !== "mp4" || opts.source || !opts.mixId)) throw new Error("Choose MP4 and omit source to export a mix.");
  const initialJoinDismissals = joinDismissalKey(p);
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  const dir = path.join(ctx.store.dir(id), "exports");
  await ensureDiskSpace(dir);
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error("The export folder must be a local directory.");
  // Outside the project's media routes, on the same volume as the final destination.
  const stage = await fs.mkdtemp(path.join(ctx.paths.home, ".export-"));
  const base = `${p.id}-${stamp()}-${path.basename(stage).slice(-6)}`;
  const suffix = opts.preset ? `-${opts.preset}.mp4` : format === "wav_stem" ? "-master.wav" : format === "prores_alpha_plates" ? "-plates" : `.${format}`;
  let dest = path.join(dir, base + suffix);
  const output = path.join(stage, base + suffix);
  let label = EXPORT_LABELS[format];
  let qaReport: QAReport | undefined;
  let loudness: unknown;
  let channelCount: number | undefined;
  let copy: { audioOnly: boolean; channelCount: number; width: number | null; height: number | null; fps: number | null } | undefined;
  const runExport = (...args: string[]) => runEngine<{
    channels?: number; cues?: number; clips?: number; verification?: { ok: boolean; clips: number };
  }>(ctx.paths, "motion_render", ["export", "--format", format, ...args, "--out", output], engineLogger(job, 0, 95), {}, signal);
  try {
    let hooked: Awaited<ReturnType<ExportHook>> = null;
    for (const hook of EXPORT_HOOKS) if ((hooked = await hook(ctx, p, format, output, job, opts.channels, opts.source, opts.mixId))) break;
    if (opts.mixId && !hooked?.video) throw new Error("Could not load the mix for export.");
    if (hooked?.video) {
      // Keep the render name at the end so notes on this copy identify its timeline.
      dest = path.join(dir, `${base}${opts.preset ? "-" + opts.preset : ""}-${path.basename(hooked.video.videoPath)}`);
    }
    if (hooked?.label) {
      label = hooked.label;
      qaReport = hooked.qa;
      loudness = hooked.loudness;
      if (hooked.warning) job.job.exportWarning = hooked.warning;
    } else if (format === "mp4") {
      const video = hooked?.video ?? active;
      if (!video) throw new Error("Render a version before exporting MP4.");
      job.progress(10, "Staging MP4");
      const staged = opts.channels ? path.join(stage, "input.mp4") : output;
      signal.throwIfAborted();
      await fs.copyFile(video.videoPath, staged, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
      signal.throwIfAborted();
      if (await sha256File(staged) !== video.sha256) throw new Error("qa_checks: checksum mismatch. Restore or render the version again.");
      if (opts.channels) {
        await runEngine(ctx.paths, "video_ops", ["channels", staged, "--out", output, "--channels", opts.channels],
          undefined, {}, signal);
      }
      const sha256 = opts.channels ? await sha256File(output) : video.sha256;
      signal.throwIfAborted();
      const profile = p.audioMetrics?.profile ?? (hooked?.layout ? p.config.micProfile : undefined);
      const denoiser = p.audioMetrics?.denoiser ?? "bypass";
      const layout = hooked?.layout;
      // The version decides the comparison, so a copy with other channels compares like the version.
      const qaSource = qaSourceFor(p, video.sha256);
      const settings = qaSettings(p, profile, denoiser, layout ? await sha256File(layout) : undefined, qaSource);
      let checked = lastQA.get(ctx.store);
      if (checked?.sha256 === sha256 && checked.settings === settings) {
        job.log("Reused QA for identical MP4, audio settings, words and cuts");
      } else {
        job.progress(60, "Checking picture and sound");
        const report = await runEngine<QAReport>(ctx.paths, "qa_checks", [
          output, "--source", qaSource, ...(layout ? ["--layout", layout] : []),
          ...(profile ? ["--mic", profile, "--denoiser", denoiser, ...qaTarget(p)] : ["--skip-loudness"]),
        ], undefined, {}, signal);
        foldJoinContacts(report, await joinContacts(ctx, p, signal));
        checked = { sha256, settings, report, filename: path.basename(output) };
        lastQA.set(ctx.store, checked);
      }
      const { report, filename } = checked;
      // Never mutate the cached measurements. A trim may legitimately lack the
      // master or layout needed to check loudness and title placement.
      const baseReport = withPlanProblems(report, hooked?.problems);
      const verified = ["flash frames", "blank picture and silence", "audio and video drift"];
      const skipped: string[] = [];
      if (profile && report.audioMetrics) verified.push("loudness and true peak");
      else skipped.push("loudness and true peak: no measured master for this export.");
      if (report.safeZonesChecked) verified.push("caption and title safe zones");
      else skipped.push("caption and title safe zones: no verified layout for this export.");
      if (report.notes.some(n => n.includes("join edge check could not run"))) skipped.push("join edges: audio analysis unavailable.");
      else if (p.cutRanges.length) verified.push("join edges in sound");
      const qa = skipped.length ? { ...baseReport, checked: verified, skipped,
        notes: [...baseReport.notes, "Not checked: " + skipped.join(" ")] } : baseReport;
      qaReport = qa;
      const blank = qa.blankFirstFrames.map((note) => note.replace(`${filename}: `, ""));
      const issues = [...baseReport.notes, ...blank, ...qa.safeZoneViolations, ...qa.notes.slice(baseReport.notes.length)];
      if (qa.flashFrames.length) issues.push(`${qa.flashFrames.length} possible flash frames`);
      if (!qa.passed) {
        label = "MP4 saved · needs a fix";
        job.job.exportWarning = issues.join("; ") || "Review the picture and sound.";
      }
      job.log(`QA ${qa.passed ? "passed" : "flagged"}: ${issues.join("; ") || "no notes"}`);
    } else if (format === "wav_stem") {
      const stem = await runExport("--source", active?.videoPath ?? p.sourceVideoPath, ...(opts.channels ? ["--channels", opts.channels] : []));
      channelCount = stem.channels;
    } else if (format === "prores_alpha_plates") {
      const scenes = p.beats.filter((b) => b.templateSlug && b.shotType !== "a_roll")
        .map((b) => ({ id: b.id, start: b.startSec, end: b.endSec, text: b.props.text ?? b.spokenText, subtext: b.props.subtext ?? "" }));
      if (!scenes.length) throw new Error("Add a graphic beat before exporting alpha plates.");
      if (scenes.some((scene) => !/^[\w-]+$/.test(scene.id))) throw new Error("Invalid graphic beat ID.");
      const style = p.config.activeStyleId ? await ctx.library.getStyle(p.config.activeStyleId) : null;
      const scenesFile = path.join(stage, "scenes.json");
      await fs.writeFile(scenesFile, JSON.stringify({ width: active?.width ?? p.sourceWidth, height: active?.height ?? p.sourceHeight, fps: active?.fps || p.sourceFps || 30, style: style ?? undefined, scenes }));
      await runExport("--scenes", scenesFile);
      for (const scene of scenes) {
        if (!await inspectDeliverable(path.join(output, `${scene.id}.mov`))) throw new Error("An alpha plate was missing or empty.");
      }
    } else {
      const captions = format === "srt" || format === "vtt";
      const words = captions ? p.words.filter((w) => w.word.trim().length > 0) : [];
      const noCaptions = "No timed words in this cut. Keep a spoken range or rerun the first cut with transcription.";
      if (captions && !words.length) throw new Error(noCaptions);
      if (!p.cutRanges.some((r) => r.kept)) throw new Error("Keep at least one range before exporting a timeline.");
      const cutFile = path.join(stage, "cut.json");
      await fs.writeFile(cutFile, JSON.stringify({ cutRanges: p.cutRanges, words }));
      const result = await runExport("--cut", cutFile, "--source", p.sourceVideoPath, "--fps", String(p.sourceFps || 30));
      if (captions && !(result.cues && result.cues > 0)) throw new Error(noCaptions);
      if (format === "fcpxml" && (!result.verification?.ok || !result.verification.clips)) throw new Error("FCPXML timeline check failed.");
      if ((format === "otio" || format === "edl") && !result.clips) throw new Error("The timeline has no clips.");
    }
    if (opts.preset) {
      const original = path.join(stage, "original.mp4");
      await fs.rename(output, original);
      const name = opts.preset === "review" ? "Review copy" : "Phone copy";
      job.progress(95, name);
      copy = await runEngine<NonNullable<typeof copy>>(ctx.paths, "review_copy",
        [original, "--out", output, "--preset", opts.preset], line => job.log(line), {}, signal);
      channelCount = copy.channelCount;
      label = name + (copy.audioOnly ? " (audio only)" : "") + (qaReport?.passed === false ? " needs a fix" : " saved");
    }
    if (format !== "prores_alpha_plates" && !await inspectDeliverable(output)) throw new Error("The export was empty.");
    channelCount ??= qaReport?.audioMetrics?.channels;
    await ctx.store.withProjectLock(id, async (current) => {
      assertEditCurrent(current, p);
      if (format === "mp4" && joinDismissalKey(current) !== initialJoinDismissals) {
        throw new Error("Review dismissals changed while this export was running. Export again.");
      }
      await hooked?.assertCurrent?.(current);
      signal.throwIfAborted();
      await fs.rename(output, dest);
    });
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  if (signal.aborted) {
    await fs.rm(dest, { recursive: true, force: true });
    signal.throwIfAborted();
  }
  const size = await fs.stat(dest).then((st) => (st.isFile() ? st.size : null)).catch(() => null);
  // Only a final video contributes evidence. A render never signals creator approval.
  const review = format === "mp4" && !opts.preset && qaReport?.passed !== false
    ? await recordEditReview(ctx.store, id, p.activeVersionId ?? "source") : undefined;
  if (review?.warning) job.log(review.warning);
  job.job.result = {
    outputPath: dest, filename: path.basename(dest), format, label, sizeBytes: size,
    ...(review ? { learningReview: review } : {}),
    ...(opts.mixId ? { mixId: opts.mixId } : {}),
    ...(copy ? { ...copy, preset: opts.preset, qaScope: "original" } : {}),
    ...(channelCount !== undefined ? { channelCount } : {}),
    ...(channelCount === 1 || channelCount === 2 ? { channels: channelCount === 1 ? "mono" : "stereo" }
      : opts.channels && channelCount === undefined ? { channels: opts.channels } : {}),
    ...(loudness ? { loudness } : {}),
    ...(qaReport ? { qa: qaReport, nextStep: nextStep(qaReport), needsFix: qaReport.passed ? null : (qaReport.failures ?? qaReport.notes) } : {}),
  };
  job.log(`OUTPUT ${dest}`);
  job.progress(100, label);
  return dest;
}

const EXPORT_LABELS: Record<string, string> = {
  mp4: "MP4 saved", prores_alpha_plates: "ProRes alpha plates saved", fcpxml: "FCPXML timeline saved",
  otio: "OpenTimelineIO timeline saved", edl: "EDL saved", srt: "SRT captions saved", vtt: "WebVTT captions saved",
  wav_stem: "WAV stem saved",
};


// ---------------------------------------------------------------------------- v2 Pro Editing Suite workflows

export function targetVideoPath(p: ProjectState, versionId?: string): string {
  if (versionId === "source") return p.sourceVideoPath;
  if (versionId) {
    const v = p.versions.find((x) => x.id === versionId);
    if (!v) throw new NotFoundError(`version ${versionId} not found`);
    return v.videoPath;
  }
  const active = p.versions.find((x) => x.id === p.activeVersionId);
  return active?.videoPath ?? p.sourceVideoPath;
}

export async function exportPath(ctx: Ctx, id: string, filename: string): Promise<string> {
  const dir = path.join(ctx.store.dir(id), "exports");
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, filename);
}

export async function auditJoins(ctx: Ctx, id: string, signal?: AbortSignal): Promise<unknown> {
  const p = await mustGet(ctx, id);
  if (!p.cutRanges.length) throw new Error("run the first cut before auditing joins");
  const dir = await workDir(ctx, id, "audit");
  const rf = path.join(dir, "ranges.json");
  await fs.writeFile(rf, JSON.stringify({ cutRanges: p.cutRanges, words: p.words }));
  return runEngine(ctx.paths, "cut_engine", ["audit", p.sourceVideoPath, "--ranges", rf], undefined, {}, signal);
}

/** Transcript problems that would show in captions (hidden characters, empty words, missing periods at cuts). */
export async function checkTranscript(ctx: Ctx, id: string): Promise<TranscriptCheck> {
  const p = await mustGet(ctx, id);
  if (!p.words.length) return { count: 0, kinds: {}, issues: [], truncated: false };
  const dir = await workDir(ctx, id, "transcript-check");
  const wf = path.join(dir, "words.json");
  const rf = path.join(dir, "ranges.json");
  // A dismissal of a word next to a cut holds only while the cut there is the one it was checked on.
  await fs.writeFile(wf, JSON.stringify({ words: wordsForCheck(p.words, p.cutRanges) }));
  await fs.writeFile(rf, JSON.stringify({ cutRanges: p.cutRanges }));
  try {
    // The source's sound lets the check flag kept words nobody hears; without it the check still runs.
    const media = p.sourceVideoPath && existsSync(p.sourceVideoPath)
      ? ["--media", p.sourceVideoPath, "--cache", path.join(ctx.store.dir(id), "work", "sound-levels")] : [];
    return await runEngine<TranscriptCheck>(ctx.paths, "captions",
      ["check", "--words", wf, ...(p.cutRanges.length ? ["--ranges", rf] : []), ...media]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface TranscriptCheck {
  count: number;
  kinds: Record<string, number>;
  issues: { index: number; word: string; startSec: number; kind: string; message: string; fix: string }[];
  truncated: boolean;
}

export async function checkRepeats(ctx: Ctx, id: string, minSilence = 1.5, minClip = 0.45, signal?: AbortSignal) {
  const p = await mustGet(ctx, id);
  if (!p.cutRanges.length) throw new Error("run the first cut before checking repeats");
  const dir = await workDir(ctx, id, "repeats");
  const rf = path.join(dir, "ranges.json");
  await fs.writeFile(rf, JSON.stringify({ cutRanges: p.cutRanges, words: p.words }));
  const res = await runEngine<{ repeats?: RepeatItem[]; shortClips?: unknown[] }>(ctx.paths, "cut_engine",
    ["check-repeats", "--ranges", rf, "--min-silence", String(minSilence), "--min-clip", String(minClip)], undefined, {}, signal);
  // Repeats a person dismissed are listed apart and no longer fail the check.
  return applyRepeatDismissals(res, p);
}

export async function analyzeColor(
  ctx: Ctx,
  id: string,
  opts: { atSec?: number; versionId?: string; sourcePath?: string; area?: [number, number, number, number]; scopes?: boolean; skin?: boolean },
): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const media = opts.sourcePath ? path.resolve(opts.sourcePath) : targetVideoPath(p, opts.versionId);
  const args = [media, "--analyze"];
  if (opts.atSec !== undefined) args.push("--at", String(opts.atSec));
  if (opts.area) args.push("--area", opts.area.join(","));
  if (opts.scopes !== false) args.push("--scopes");
  if (opts.skin !== false) args.push("--skin");
  return runEngine(ctx.paths, "color_grade", args);
}

export async function matchColor(
  ctx: Ctx,
  id: string,
  opts: { referencePath: string; atSec?: number; refAtSec?: number; versionId?: string; saveLut?: boolean },
): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const media = targetVideoPath(p, opts.versionId);
  const args = [media, "--match", path.resolve(opts.referencePath)];
  if (opts.atSec !== undefined) args.push("--at", String(opts.atSec));
  if (opts.refAtSec !== undefined) args.push("--ref-at", String(opts.refAtSec));
  if (opts.saveLut !== false) {
    const lutOut = await exportPath(ctx, id, `match-${stamp()}.cube`);
    args.push("--out-lut", lutOut);
  }
  return runEngine(ctx.paths, "color_grade", args);
}

export async function createLut(
  ctx: Ctx,
  id: string,
  opts: { name: string; preset?: string; look?: ColorLook; fromLog?: string; filename?: string },
): Promise<unknown> {
  await mustGet(ctx, id);
  const safeName = (opts.filename || opts.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "look").replace(/\.cube$/i, "");
  const out = await exportPath(ctx, id, `${safeName}-${stamp()}.cube`);
  const args = ["--create-lut", "--name", opts.name, "--out", out];
  if (opts.preset) args.push("--preset", opts.preset);
  if (opts.look && Object.keys(opts.look).length) args.push("--look", JSON.stringify(opts.look));
  if (opts.fromLog) args.push("--from-log", opts.fromLog);
  return runEngine(ctx.paths, "color_grade", args);
}

export async function applyGrade(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { level: string; preset?: string; look?: ColorLook; lutPath?: string; fromLog?: string; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const media = targetVideoPath(p, opts.versionId);
  const out = await exportPath(ctx, id, `${p.id}-grade-${stamp()}.mp4`);
  const args = [media, "--level", opts.level, "--out", out];
  if (opts.lutPath) args.push("--lut", path.resolve(opts.lutPath));
  if (opts.preset) args.push("--preset", opts.preset);
  if (opts.look && Object.keys(opts.look).length) args.push("--look", JSON.stringify(opts.look));
  if (opts.fromLog) args.push("--from-log", opts.fromLog);
  const res = await runEngine<ColorMetrics & { outputPath: string }>(ctx.paths, "color_grade", args, engineLogger(job, 0, 95), {}, job.signal);
  job.job.result = res;
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, "Color grade ready");
}

export async function analyzeLoudness(ctx: Ctx, id: string, versionId?: string): Promise<unknown> {
  const p = await mustGet(ctx, id);
  return runEngine(ctx.paths, "audio_tools", ["loudness", targetVideoPath(p, versionId)]);
}

export async function syncAudio(ctx: Ctx, id: string, secondaryPath: string, referencePath?: string): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const ref = referencePath ? path.resolve(referencePath) : p.sourceVideoPath;
  return runEngine(ctx.paths, "audio_tools", ["sync", ref, path.resolve(secondaryPath)]);
}

export async function duckMusic(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { musicPath: string; depthDb: number; fadeDownSec: number; fadeUpSec: number; minGapSec: number; musicGainDb: number; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const media = targetVideoPath(p, opts.versionId);
  const out = await exportPath(ctx, id, `${p.id}-music-mix-${stamp()}.mp4`);
  const args = [
    "duck", media, path.resolve(opts.musicPath), "--out", out,
    "--depth", String(opts.depthDb),
    "--fade-down", String(opts.fadeDownSec),
    "--fade-up", String(opts.fadeUpSec),
    "--min-gap", String(opts.minGapSec),
    "--music-gain", String(opts.musicGainDb),
  ];
  const words = outputWords(p);
  if (words.length) {
    const dir = await workDir(ctx, id, "duck");
    const wf = path.join(dir, "words.json");
    await fs.writeFile(wf, JSON.stringify({ words }));
    args.push("--words", wf);
  }
  const res = await runEngine<{ outputPath: string }>(ctx.paths, "audio_tools", args, engineLogger(job, 0, 95), {}, job.signal);
  job.job.result = res;
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, "Music mix ready");
}

export async function detectBeats(ctx: Ctx, id: string, opts: { audioPath?: string; minBpm: number; maxBpm: number }): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const media = opts.audioPath ? path.resolve(opts.audioPath) : targetVideoPath(p);
  return runEngine(ctx.paths, "audio_tools", ["beats", media, "--min-bpm", String(opts.minBpm), "--max-bpm", String(opts.maxBpm)]);
}

export async function extractAudioClip(ctx: Ctx, id: string, opts: { startSec: number; endSec: number; versionId?: string }): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const out = await exportPath(ctx, id, `audio-clip-${stamp()}.wav`);
  return runEngine(ctx.paths, "audio_tools", [
    "clip", targetVideoPath(p, opts.versionId), "--start", String(opts.startSec), "--end", String(opts.endSec), "--out", out,
  ]);
}

async function reviewVideoPath(p: ProjectState, opts: Parameters<typeof checkProjectTimes>[1] & { mixId?: string }) {
  if (opts.mixId === undefined) {
    checkProjectTimes(p, opts);
    return targetVideoPath(p, opts.versionId);
  }
  if (opts.versionId !== undefined) throw new Error("Choose either mixId or versionId.");
  const mix = p.mixes?.find(m => m.id === opts.mixId);
  if (!mix) throw new NotFoundError("Mix not found. Choose a mix from vibe_mix_list.");
  const file = mix.lastRender?.path;
  if (!file || !existsSync(file)) throw new Error("No render found for this mix. Run vibe_render_plan first.");
  checkTimes(opts, (await probeMedia(file)).durationSec);
  return file;
}

export async function contactSheet(
  ctx: Ctx,
  id: string,
  opts: { startSec: number; endSec?: number; count: number; mode: string; focusSec?: number; columns: number; versionId?: string; mixId?: string; includeBase64: boolean },
  signal?: AbortSignal,
): Promise<unknown> {
  const media = await reviewVideoPath(await mustGet(ctx, id), opts);
  const dir = await workDir(ctx, id, "sheet");
  const out = path.join(dir, "sheet.jpg");
  const args = [
    "sheet", media, "--out", out,
    "--start", String(opts.startSec), "--count", String(opts.count),
    "--mode", opts.mode, "--columns", String(opts.columns),
  ];
  if (opts.endSec !== undefined) args.push("--end", String(opts.endSec));
  if (opts.focusSec !== undefined) args.push("--focus", String(opts.focusSec));
  if (opts.includeBase64) args.push("--base64");
  return runEngine(ctx.paths, "inspect_media", args, undefined, {}, signal);
}

export async function extractFrame(
  ctx: Ctx,
  id: string,
  opts: { atSec: number; crop?: [number, number, number, number]; maxWidth: number; versionId?: string; mixId?: string; includeBase64: boolean },
  signal?: AbortSignal,
): Promise<unknown> {
  const media = await reviewVideoPath(await mustGet(ctx, id), opts);
  const dir = await workDir(ctx, id, "frame");
  const out = path.join(dir, "frame.jpg");
  const args = ["frame", media, "--at", String(opts.atSec), "--out", out, "--max-width", String(opts.maxWidth)];
  if (opts.crop) args.push("--crop", opts.crop.join(","));
  if (opts.includeBase64) args.push("--base64");
  return runEngine(ctx.paths, "inspect_media", args, undefined, {}, signal);
}

export async function soundPicture(
  ctx: Ctx,
  id: string,
  opts: { atSec: number; windowSec: number; count: number; versionId?: string; mixId?: string },
  signal?: AbortSignal,
): Promise<unknown> {
  const media = await reviewVideoPath(await mustGet(ctx, id), opts);
  const dir = await workDir(ctx, id, "soundpic");
  const out = path.join(dir, "sound-picture.jpg");
  return runEngine(ctx.paths, "inspect_media", [
    "sound-picture", media, "--at", String(opts.atSec),
    "--window", String(opts.windowSec), "--count", String(opts.count), "--out", out,
  ], undefined, {}, signal);
}

export async function detectFaces(ctx: Ctx, id: string, atSec?: number, versionId?: string, signal?: AbortSignal): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const args = ["faces", targetVideoPath(p, versionId)];
  if (atSec !== undefined) args.push("--at", String(atSec));
  return runEngine(ctx.paths, "inspect_media", args, undefined, {}, signal);
}

export async function detectScreenActivity(
  ctx: Ctx,
  id: string,
  opts: { startSec?: number; endSec?: number; threshold?: number; versionId?: string },
  signal?: AbortSignal,
): Promise<unknown> {
  const p = await mustGet(ctx, id);
  const args = ["screen-activity", targetVideoPath(p, opts.versionId), "--start", String(opts.startSec ?? 0), "--threshold", String(opts.threshold ?? 24)];
  if (opts.endSec !== undefined) args.push("--end", String(opts.endSec));
  return runEngine(ctx.paths, "inspect_media", args, undefined, {}, signal);
}

export async function checkLipSync(ctx: Ctx, id: string, versionId?: string, signal?: AbortSignal): Promise<unknown> {
  const p = await mustGet(ctx, id);
  return runEngine(ctx.paths, "inspect_media", ["lip-sync", targetVideoPath(p, versionId)], undefined, {}, signal);
}

/**
 * QA on a version: the checks the lock runs (loudness with the microphone and denoiser it was mastered
 * with, join edges in sound) plus caption and title safe zones when the render left a layout record.
 * The reply lists what it checked and each check it skipped, with the reason.
 */
export async function runQa(ctx: Ctx, id: string, versionId?: string, signal?: AbortSignal): Promise<QAReport & { checked: string[]; skipped: string[] }> {
  const p = await mustGet(ctx, id);
  const media = targetVideoPath(p, versionId);
  const which = versionId === "source" ? undefined : p.versions.find((v) => v.id === (versionId ?? p.activeVersionId));
  const metrics = which?.qa?.audioMetrics ?? p.audioMetrics;
  const profile = metrics?.profile ?? p.audioMetrics?.profile;
  const checked = ["flash frames", "blank picture and silence", "audio and video drift"];
  const skipped: string[] = [];
  const args = [media];
  if (profile) {
    args.push("--mic", profile, "--denoiser", metrics?.denoiser ?? p.audioMetrics?.denoiser ?? "bypass", ...qaTarget(p));
    checked.push("loudness and true peak");
  } else {
    args.push("--skip-loudness");
    skipped.push("loudness: no microphone profile yet. vibe_lock_cut_and_master measures it.");
  }
  const layout = media.replace(/\.[^./\\]+$/, "") + ".layout.json";
  if (existsSync(layout)) {
    args.push("--layout", layout);
    checked.push("caption and title safe zones");
  } else {
    skipped.push("caption and title safe zones: this file has no layout record. vibe_render_plan in final mode checks them.");
  }
  const qa = await runEngine<QAReport>(ctx.paths, "qa_checks", args, undefined, {}, signal);
  if (versionId === "source" || !which) {
    skipped.push("join edges: the source has no cuts.");
  } else if (versionId && versionId !== p.activeVersionId) {
    skipped.push("join edges: they are checked on the active version only.");
  } else if (p.cutRanges.length) {
    foldJoinContacts(qa, await joinContacts(ctx, p, signal));
    checked.push("join edges in sound");
  }
  if (skipped.length) qa.notes.push(`Not checked: ${skipped.join(" ")}`);
  return { ...qa, checked, skipped };
}

export async function reframePunchIn(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { aspect?: string; zoom?: number; startSec?: number; endSec?: number; anchorX?: number; anchorY?: number; autoFace: boolean; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await exportPath(ctx, id, `${p.id}-reframe-${stamp()}.mp4`);
  const args = ["punch-in", targetVideoPath(p, opts.versionId), "--out", out];
  if (opts.zoom !== undefined) args.push("--zoom", String(opts.zoom));
  // A timed punch-in on the current cut lands on its cuts and phrase edges.
  if ((opts.startSec !== undefined || opts.endSec !== undefined) && !opts.versionId && p.cutRanges.length) {
    const snapFile = path.join(await workDir(ctx, id, "punch-in"), "snap.json");
    await fs.writeFile(snapFile, JSON.stringify(punchSnapData(p)));
    args.push("--snap-json", snapFile);
  }
  if (opts.aspect) args.push("--aspect", opts.aspect);
  if (opts.startSec !== undefined) args.push("--start", String(opts.startSec));
  if (opts.endSec !== undefined) args.push("--end", String(opts.endSec));
  if (opts.anchorX !== undefined) args.push("--anchor-x", String(opts.anchorX));
  if (opts.anchorY !== undefined) args.push("--anchor-y", String(opts.anchorY));
  if (!opts.autoFace) args.push("--no-face");
  const res = await runEngine<{ outputPath: string; zoom?: number }>(ctx.paths, "video_ops", args, engineLogger(job, 0, 92), {}, job.signal);
  if (opts.zoom === undefined) opts.zoom = res.zoom;
  const saved = await chainVersion(ctx, id, p, res.outputPath, "Reframe", `Punch-in ${opts.zoom}x${opts.aspect ? `, ${opts.aspect}` : ""}`, job, opts.versionId);
  const { versionId } = saved;
  job.job.result = { ...res, ...saved };
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, versionId ? `Reframe ready as ${versionId}` : "Reframe ready");
}

/** Skipped edits and caption errors cannot be detected by measuring the encoded MP4. */
export function withPlanProblems(qa: QAReport, problems?: string[]): QAReport {
  if (!problems?.length) return qa;
  return { ...qa, passed: false, failures: [...new Set([...(qa.failures ?? []), ...problems])], notes: [...qa.notes, ...problems] };
}

/** Measure the encoded file, even when the master already has a report. */
export async function checkFinal(ctx: Ctx, p: ProjectState, file: string, job: JobContext, source: string, layout?: string) {
  job.progress(90, "Checking picture and sound");
  const qa = await runEngine<QAReport>(ctx.paths, "qa_checks", [
    file, "--source", source, "--target", String(p.config.targetLufs ?? -16),
    "--mic", p.audioMetrics?.profile ?? p.config.micProfile, "--denoiser", p.audioMetrics?.denoiser ?? "bypass",
    ...(layout ? ["--layout", layout] : []),
  ], undefined, {}, job.signal);
  job.signal.throwIfAborted();
  foldJoinContacts(qa, await joinContacts(ctx, p, job.signal));
  return qa;
}

/** `dismissed` holds the reason when a person checked the join by ear and dismissed it. */
export interface JoinContact { outputSec: number; issue: string; dismissed?: string }

/**
 * Joins of the rendered cut whose edge sits inside sound or a word, from the join audit. Pause
 * length at a join is not checked here: wider pacing levels keep air on purpose.
 */
export async function joinContacts(ctx: Ctx, p: ProjectState, signal?: AbortSignal): Promise<JoinContact[] | string> {
  let ranges = p.cutRanges;
  if (p.cutsPending) {
    const base = await ctx.store.readSide<{ ranges?: CutRange[] }>(p.id, "pending-base.json", {});
    if (base.ranges?.length) ranges = base.ranges;
  }
  if (ranges.filter((r) => r.kept).length < 2) return [];
  const dir = await workDir(ctx, p.id, "edge-check");
  try {
    const rf = path.join(dir, "ranges.json");
    await fs.writeFile(rf, JSON.stringify({ cutRanges: ranges, words: p.words }));
    const res = await runEngine<{ joins?: { outputSec: number; srcOutSec?: number; srcInSec?: number; edgeContact?: boolean; issues?: string[] }[] }>(
      ctx.paths, "cut_engine", ["audit", p.sourceVideoPath, "--ranges", rf], undefined, {}, signal);
    const dismissed = liveJoinDismissals(p, ranges);
    return (res.joins ?? []).filter((j) => j.edgeContact).map((j) => {
      const d = j.srcOutSec === undefined || j.srcInSec === undefined ? undefined
        : dismissed.find((x) => sameJoin(x, { srcOutSec: j.srcOutSec!, srcInSec: j.srcInSec! }));
      return { outputSec: j.outputSec, issue: (j.issues ?? []).join("; "), ...(d ? { dismissed: d.reason } : {}) };
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    return e instanceof Error ? e.message : String(e);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A cut that starts or ends inside sound fails the final check, so export is blocked until it moves. */
export function foldJoinContacts(qa: QAReport, contacts: JoinContact[] | string): QAReport {
  if (typeof contacts === "string") {
    qa.notes.push(`The join edge check could not run: ${contacts.split("\n")[0].slice(0, 200)}`);
    return qa;
  }
  for (const c of contacts.filter((x) => x.dismissed)) {
    qa.notes.push(`Join at ${c.outputSec.toFixed(2)} s was checked by ear and dismissed: ${c.dismissed}`);
  }
  contacts = contacts.filter((x) => !x.dismissed);
  if (!contacts.length) return qa;
  const n = contacts.length;
  const at = contacts.slice(0, 5).map((c) => `${c.outputSec.toFixed(2)} s`).join(", ");
  const reason = `${n} join${n === 1 ? "" : "s"} start or end inside sound (at ${at}${n > 5 ? ` and ${n - 5} more` : ""}). ` +
    "Move each cut out of the word, then render again.";
  qa.passed = false;
  qa.failures = [reason, ...(qa.failures ?? []).filter((f) => f !== reason)];
  qa.notes.push(reason, ...contacts.slice(0, 5).map((c) => `Join at ${c.outputSec.toFixed(2)} s: ${c.issue}`));
  return qa;
}

/** Only a render of the active cut can become its next version. */
export async function chainVersion(ctx: Ctx, id: string, p: ProjectState, file: string, title: string, prompt: string,
                                   job: JobContext, inputVersion?: string) {
  if (!p.cutLocked || p.cutsPending || (inputVersion && inputVersion !== p.activeVersionId)) return { versionId: null };
  const qa = await checkFinal(ctx, p, file, job, targetVideoPath(p));
  job.progress(95, "Saving version");
  const { version } = await ctx.store.addVersion(id, { filePath: file, stage: "final", title, prompt, source: p, qa });
  return { versionId: version.id, qa, needsFix: version.needsFix ?? null, nextStep: version.nextStep };
}

export async function composePip(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { overlayPath: string; layout: string; scalePct: number; marginPct: number; startSec: number; endSec?: number; audio: string; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await exportPath(ctx, id, `${p.id}-pip-${stamp()}.mp4`);
  const args = [
    "pip", targetVideoPath(p, opts.versionId), path.resolve(opts.overlayPath), "--out", out,
    "--layout", opts.layout, "--scale", String(opts.scalePct), "--margin", String(opts.marginPct),
    "--start", String(opts.startSec), "--audio", opts.audio,
  ];
  if (opts.endSec !== undefined) args.push("--end", String(opts.endSec));
  const res = await runEngine<{ outputPath: string }>(ctx.paths, "video_ops", args, engineLogger(job, 0, 95), {}, job.signal);
  job.job.result = res;
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, "PiP composite ready");
}

export async function applyTransition(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { secondClipPath: string; kind: string; durationSec: number; direction: string; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await exportPath(ctx, id, `${p.id}-${opts.kind}-${stamp()}.mp4`);
  const res = await runEngine<{ outputPath: string }>(
    ctx.paths, "video_ops",
    ["transition", targetVideoPath(p, opts.versionId), path.resolve(opts.secondClipPath), "--out", out, "--kind", opts.kind, "--duration", String(opts.durationSec), "--direction", opts.direction],
    engineLogger(job, 0, 95), {}, job.signal,
  );
  job.job.result = res;
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, "Transition ready");
}

export async function speedRamp(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { startSec: number; endSec: number; speed: number; keepAudio: boolean; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await exportPath(ctx, id, `${p.id}-speed-${stamp()}.mp4`);
  const args = [
    "speed-ramp", targetVideoPath(p, opts.versionId), "--start", String(opts.startSec),
    "--end", String(opts.endSec), "--speed", String(opts.speed), "--out", out,
  ];
  if (opts.keepAudio) args.push("--keep-audio");
  const res = await runEngine<{ outputPath: string }>(ctx.paths, "video_ops", args, engineLogger(job, 0, 95), {}, job.signal);
  job.job.result = res;
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, "Speed ramp ready");
}

export async function splitEdit(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { secondClipPath: string; mode: string; offsetSec: number; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await exportPath(ctx, id, `${p.id}-${opts.mode}-${stamp()}.mp4`);
  const res = await runEngine<{ outputPath: string }>(
    ctx.paths, "video_ops",
    ["split-edit", targetVideoPath(p, opts.versionId), path.resolve(opts.secondClipPath), "--mode", opts.mode, "--offset", String(opts.offsetSec), "--out", out],
    engineLogger(job, 0, 95), {}, job.signal,
  );
  job.job.result = res;
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, `${opts.mode} ready`);
}

export async function multicamSwitch(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { cameraPaths: string[]; switchMinSec: number; masterIndex: number; autoSync: boolean },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await exportPath(ctx, id, `${p.id}-multicam-${stamp()}.mp4`);
  const cameras = [p.sourceVideoPath, ...opts.cameraPaths.map((c) => path.resolve(c))];
  const args = ["multicam", ...cameras, "--out", out, "--switch-min", String(opts.switchMinSec), "--master-idx", String(opts.masterIndex)];
  if (!opts.autoSync) args.push("--no-sync");
  const res = await runEngine<{ outputPath: string }>(ctx.paths, "video_ops", args, engineLogger(job, 0, 95), {}, job.signal);
  job.job.result = res;
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, "Multicam cut ready");
}

export async function burnCaptions(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { srtPath?: string; style: string; safeZone: boolean; fontSize?: number; primaryColor: string; accentColor: string; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  let srt = opts.srtPath ? path.resolve(opts.srtPath) : "";
  if (!srt) {
    const dir = await workDir(ctx, id, "captions");
    const cutFile = path.join(dir, "cut.json");
    srt = path.join(dir, "captions.srt");
    const target = targetVersion(p, opts.versionId);
    if (opts.versionId && opts.versionId !== "source" && !target) throw new Error("Choose an existing version.");
    const timeline = target && (target.id !== p.activeVersionId || p.cutsPending)
      ? await ctx.store.readSide<Pick<ProjectState, "words" | "cutRanges"> | null>(id, `versions/${target.id}.cuts.json`, null)
      : p;
    if (!timeline) throw new Error("This version has no saved transcript. Supply an SRT file.");
    const ranges = opts.versionId !== "source" && timeline.cutRanges.length ? timeline.cutRanges
      : [{ srcStart: 0, srcEnd: p.sourceDurationSec, recStart: 0, duration: p.sourceDurationSec, kept: true }];
    await fs.writeFile(cutFile, JSON.stringify({ cutRanges: ranges, words: timeline.words }));
    const portrait = target ? target.height > target.width : p.sourceHeight > p.sourceWidth;
    await runEngine(ctx.paths, "deliver", ["captions", "--doc", cutFile, "--format", "srt", "--out", srt, ...(portrait ? ["--short-lines"] : [])]);
  }
  const out = await exportPath(ctx, id, `${p.id}-captioned-${stamp()}.mp4`);
  const args = [
    "captions", targetVideoPath(p, opts.versionId), "--srt", srt, "--out", out,
    "--style", opts.style, "--color", opts.primaryColor, "--accent", opts.accentColor,
  ];
  if (!opts.safeZone) args.push("--no-safe-zone");
  if (opts.fontSize !== undefined) args.push("--font-size", String(opts.fontSize));
  const res = await runEngine<{ outputPath: string }>(ctx.paths, "video_ops", args, engineLogger(job, 0, 92), {}, job.signal);
  const saved = await chainVersion(ctx, id, p, res.outputPath, "Captions", `Burned captions (${opts.style})`, job, opts.versionId);
  const { versionId } = saved;
  job.job.result = { ...res, ...saved };
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, versionId ? `Captioned video ready as ${versionId}` : "Captioned video ready");
}

function targetVersion(p: ProjectState, versionId?: string) {
  if (versionId === "source") return undefined;
  return p.versions.find((v) => v.id === (versionId ?? p.activeVersionId));
}

export async function extractClips(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { count: number; minSec: number; maxSec: number; aspect: string; burnSubs: boolean; versionId?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const outDir = await exportPath(ctx, id, `clips-${stamp()}`);
  await fs.mkdir(outDir, { recursive: true });
  const args = [
    "clips", targetVideoPath(p, opts.versionId), "--out-dir", outDir,
    "--count", String(opts.count), "--min-sec", String(opts.minSec),
    "--max-sec", String(opts.maxSec), "--aspect", opts.aspect,
  ];
  const words = outputWords(p);
  if (words.length) {
    const wf = path.join(outDir, ".words.json");
    await fs.writeFile(wf, JSON.stringify({ words }));
    args.push("--cut", wf);
  }
  if (opts.burnSubs) args.push("--burn-subs");
  const res = await runEngine<{ clips: Array<{ outputPath: string }> }>(ctx.paths, "video_ops", args, engineLogger(job, 0, 95), {}, job.signal);
  job.job.result = res;
  job.log(`Extracted ${res.clips?.length ?? 0} clips to ${outDir}`);
  job.progress(100, "Clips extracted");
}

export function graphicFilename(htmlPath: string, label: string | undefined, alpha: boolean): string {
  const title = label?.trim() || path.parse(htmlPath).name;
  const stem = title.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 48).replace(/^-+|-+$/g, "");
  return `graphic-${stem || "plate"}-${stamp()}${alpha ? ".mov" : ".mp4"}`;
}

export async function renderHtmlGraphic(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: {
    htmlPath: string;
    label?: string;
    width: number;
    height: number;
    fps: number;
    durationSec: number;
    alpha: boolean;
    previewOnly?: boolean;
    checkTimes?: number[];
    overSec?: number;
    versionId?: string;
  },
): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  if (opts.previewOnly) {
    const outDir = await workDir(ctx, id, "gfx-preview");
    const args = [
      "html-graphic", path.resolve(opts.htmlPath), "--out", outDir,
      "--width", String(opts.width), "--height", String(opts.height),
      "--fps", String(opts.fps), "--duration", String(opts.durationSec),
      "--preview-only",
    ];
    if (!opts.alpha) args.push("--opaque");
    if (opts.checkTimes?.length) args.push("--check-times", opts.checkTimes.join(","));
    if (opts.overSec !== undefined) {
      const video = targetVideoPath(p, opts.versionId);
      args.push("--over-video", video, "--over-sec", String(opts.overSec));
    }
    const res = await runEngine<{ outputPath: string; ok?: boolean; issues?: string[] }>(
      ctx.paths, "motion_render", args, engineLogger(job, 0, 95), {}, job.signal,
    );
    job.job.result = res;
    job.log(`PREVIEW ${res.outputPath} (${res.ok ? "clean" : `${res.issues?.length ?? 0} issue(s)`})`);
    job.progress(100, res.ok ? "Graphic layout preview clean" : "Graphic layout preview found issues");
    return;
  }
  const out = await exportPath(ctx, id, graphicFilename(opts.htmlPath, opts.label, opts.alpha));
  const args = [
    "html-graphic", path.resolve(opts.htmlPath), "--out", out,
    "--width", String(opts.width), "--height", String(opts.height),
    "--fps", String(opts.fps), "--duration", String(opts.durationSec),
  ];
  if (!opts.alpha) args.push("--opaque");
  try {
    const res = await runEngine<{ outputPath: string }>(ctx.paths, "motion_render", args, engineLogger(job, 0, 95), {}, job.signal);
    job.job.result = res;
    job.log(`OUTPUT ${res.outputPath}`);
    job.progress(100, "HTML/3D graphic rendered");
  } catch (err) {
    await fs.rm(out, { force: true }).catch(() => {});
    throw err;
  }
}

export async function renderBlenderScene(
  ctx: Ctx,
  id: string,
  job: JobContext,
  opts: { blendPath?: string; scriptPath?: string; startFrame: number; endFrame: number; fps: number; alpha: boolean },
): Promise<void> {
  await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  if (!opts.blendPath && !opts.scriptPath) throw new Error("Provide blendPath or scriptPath");
  const ext = opts.alpha ? ".mov" : ".mp4";
  const out = await exportPath(ctx, id, `blender-${stamp()}${ext}`);
  const args = [
    "blender", "--out", out,
    "--start-frame", String(opts.startFrame), "--end-frame", String(opts.endFrame), "--fps", String(opts.fps),
  ];
  if (opts.blendPath) args.push("--blend", path.resolve(opts.blendPath));
  if (opts.scriptPath) args.push("--script", path.resolve(opts.scriptPath));
  if (opts.alpha) args.push("--alpha");
  try {
    const res = await runEngine<{ outputPath: string }>(ctx.paths, "motion_render", args, engineLogger(job, 0, 95), {}, job.signal);
    job.job.result = res;
    job.log(`OUTPUT ${res.outputPath}`);
    job.progress(100, "Blender scene rendered");
  } catch (err) {
    await fs.rm(out, { force: true }).catch(() => {});
    throw err;
  }
}

export async function scaffoldTool(
  paths: Paths,
  template: "html" | "threejs" | "blender" | "hyperframes" | "remotion",
  outDir?: string,
): Promise<unknown> {
  const dest = outDir ? path.resolve(outDir) : path.join(paths.home, "starters", `${template}-${stamp()}`);
  return runEngine(paths, "setup_tools", ["scaffold", template, "--out", dest]);
}
