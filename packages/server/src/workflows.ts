import { notesForVersion } from "@vibe-edit/shared";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import type {
  AgentRuntimeId,
  AudioMetrics,
  ColorMetrics,
  CutRange,
  JoinMetrics,
  MotionBeat,
  MotionTemplate,
  ProjectState,
  QAReport,
  StyleTokens,
  WordTiming,
} from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import type { JobContext } from "./jobs.js";
import type { Library } from "./library.js";
import type { Paths } from "./paths.js";
import { extractJson, runAgent } from "./runners.js";
import { cutPatch, motionBeatPatch } from "./schemas.js";
import { assertEditCurrent, lockedMaster, sha256File, type ProjectStore } from "./store.js";

export interface Ctx {
  paths: Paths;
  store: ProjectStore;
  library: Library;
}

interface CutResult {
  words: WordTiming[];
  cutRanges: CutRange[];
  joinMetrics?: JoinMetrics;
  removedSpans: { atOriginalSec: number; removedSec: number; outputSec: number }[];
  outputPath: string;
  outputWavPath?: string;
  transcriber?: string;
}

// One result per open store. Never trust a report loaded from a project file.
const lastQA = new WeakMap<ProjectStore, {
  sha256: string; profile?: string; report: QAReport; filename: string;
}>();

type Stems = Record<string, string>;

function stamp(): string {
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

async function workDir(ctx: Ctx, id: string, label: string): Promise<string> {
  const dir = path.join(ctx.store.dir(id), "work");
  await fs.mkdir(dir, { recursive: true });
  return fs.mkdtemp(path.join(dir, `${label}-${stamp()}-`));
}

function engineLogger(job: JobContext, from = 0, to = 100) {
  return (line: string, p?: { pct: number; label: string }) => {
    if (p) job.progress(from + ((to - from) * p.pct) / 100, p.label);
    else job.log(line);
  };
}

async function mustGet(ctx: Ctx, id: string): Promise<ProjectState> {
  const p = await ctx.store.get(id);
  if (!p) throw new Error(`project ${id} not found`);
  return p;
}

async function saveCut(ctx: Ctx, source: ProjectState, res: CutResult, title: string, prompt: string, resolves: string[]): Promise<void> {
  await ctx.store.addVersion(source.id, {
    source,
    stem: res.outputWavPath,
    filePath: res.outputPath,
    stage: "first_cut",
    title,
    prompt,
    cutMap: { removedSpans: res.removedSpans },
    cut: { words: res.words, cutRanges: res.cutRanges, joinMetrics: res.joinMetrics },
    resolvesNoteIds: resolves,
    move: true,
  });
}

// ---------------------------------------------------------------------------- Tab 1/2: cutting

export async function firstCut(ctx: Ctx, id: string, job: JobContext): Promise<void> {
  const p = await mustGet(ctx, id);
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await workDir(ctx, id, "first-cut");
  job.log(`Cut level: ${p.config.cutLevel}`);
  const res = await runEngine<CutResult>(
    ctx.paths,
    "cut_engine",
    ["cut", p.sourceVideoPath, "--level", p.config.cutLevel, "--out", out, "--markers", p.config.spokenMarkers.join(",")],
    engineLogger(job, 0, 90),
    {},
    job.signal,
  );
  job.log(`Transcriber: ${res.transcriber ?? "unknown"}; ${res.cutRanges.filter((r) => !r.kept).length} cuts`);
  job.signal.throwIfAborted();
  await saveCut(ctx, p, res, `First cut (${p.config.cutLevel})`, "", []);
  job.progress(100, "First cut ready");
}

/** Apply a handle trim or put-it-back toggle to one range; ranges stay contiguous. */
export function applyRangePatch(ranges: CutRange[], rangeId: string, patch: { kept?: boolean; srcStart?: number; srcEnd?: number }): CutRange[] {
  const parsed = cutPatch.parse(patch);
  const list = ranges.map((r) => ({ ...r }));
  const i = list.findIndex((r) => r.id === rangeId);
  if (i < 0) throw new Error(`range ${rangeId} not found`);
  const r = list[i];
  if ((!i && parsed.srcStart !== undefined && parsed.srcStart !== r.srcStart) ||
      (i === list.length - 1 && parsed.srcEnd !== undefined && parsed.srcEnd !== r.srcEnd))
    throw new Error("The outer edges of the source are fixed. Adjust an interior cut instead.");
  if (parsed.kept !== undefined) r.kept = parsed.kept;
  if (parsed.srcStart !== undefined) {
    const lo = i > 0 ? list[i - 1].srcStart : 0;
    r.srcStart = Math.min(Math.max(parsed.srcStart, lo), r.srcEnd);
    if (i > 0) list[i - 1].srcEnd = r.srcStart;
  }
  if (parsed.srcEnd !== undefined) {
    const hi = i + 1 < list.length ? list[i + 1].srcEnd : r.srcEnd;
    r.srcEnd = Math.max(Math.min(parsed.srcEnd, hi), r.srcStart);
    if (i + 1 < list.length) list[i + 1].srcStart = r.srcEnd;
  }
  const cleaned = list.filter((x) => x.srcEnd - x.srcStart > 1e-4);
  let rec = 0;
  for (const x of cleaned) {
    x.duration = Number((x.srcEnd - x.srcStart).toFixed(6));
    x.recStart = Number(rec.toFixed(6));
    if (x.kept) rec += x.duration;
  }
  return cleaned;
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
  body: { noteIds?: string[]; prompt?: string },
): Promise<void> {
  const p = await mustGet(ctx, id);
  let ranges = p.cutRanges;
  if (!p.cutRanges.length) throw new Error("run the first cut before applying feedback");
  const requested = new Set(body.noteIds);
  const notes = notesForVersion(p, p.activeVersionId, "review").filter(n => requested.has(n.id));
  if (notes.length !== requested.size) throw new Error("Review open notes on this version before applying feedback.");
  let resolved: string[] = [];
  if (notes.length || body.prompt) {
    if (p.config.preferredAgent === "manual") {
      job.log("Preferred agent is manual: rendering your range edits only; notes stay open.");
    } else {
      job.progress(5, `Asking ${p.config.preferredAgent}`);
      const reply = await runAgent(p.config.preferredAgent, cutPrompt(p, notes, body.prompt), ctx.paths, {
        cwd: ctx.store.dir(id),
        onLine: (l) => job.log(l),
      });
      const parsed = extractJson<{ edits?: Array<{ rangeId: string; kept?: boolean; srcStart?: number; srcEnd?: number }>; summary?: string }>(reply);
      if (!parsed?.edits) throw new Error("agent reply had no edits JSON");
      for (const { rangeId, ...patch } of parsed.edits) ranges = applyRangePatch(ranges, rangeId, patch);
      resolved = notes.map((n) => n.id);
      job.log(`Agent: ${parsed.summary ?? `${parsed.edits.length} edits`}`);
    }
  }
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await workDir(ctx, id, "recut");
  const rangesFile = path.join(out, "ranges.json");
  await fs.writeFile(rangesFile, JSON.stringify({ cutRanges: ranges, words: p.words }));
  const res = await runEngine<CutResult>(ctx.paths, "cut_engine", ["render", p.sourceVideoPath, "--ranges", rangesFile, "--out", out], engineLogger(job, 20, 95), {}, job.signal);
  job.signal.throwIfAborted();
  await saveCut(ctx, p, { ...res, words: p.words }, resolved.length ? `Cut feedback (${resolved.length} notes)` : "Re-cut with range edits", body.prompt ?? "", resolved);
  job.progress(100, "New cut ready");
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
  body: { micProfile?: ProjectState["config"]["micProfile"]; colorGrade?: ProjectState["config"]["colorGrade"]; customLutPath?: string },
): Promise<void> {
  // MCP callers can lock directly after changing ranges. Never master the stale preview.
  if ((await mustGet(ctx, id)).cutsPending) {
    await applyCutFeedback(ctx, id, job, {});
    job.signal.throwIfAborted();
  }
  const source = await mustGet(ctx, id);
  if (source.cutsPending) throw new Error("The cut changed during rendering. Review and try again.");
  const p = { ...source, config: { ...source.config, ...body } };
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  if (!active) throw new Error("no version to lock; run the first cut");
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await workDir(ctx, id, "lock");
  const graded = path.join(out, "graded.mp4");
  const lutArgs = p.config.colorGrade === "heavy" && p.config.customLutPath ? ["--lut", p.config.customLutPath] : [];
  const color = await runEngine<ColorMetrics & { outputPath: string }>(
    ctx.paths, "color_grade", [active.videoPath, "--level", p.config.colorGrade, "--out", graded, ...lutArgs], engineLogger(job, 0, 40), {}, job.signal,
  );
  const stems = await ctx.store.readSide<Stems>(id, "stems.json", {});
  const audioSrc = stems[active.id] ?? active.videoPath;
  const final = path.join(out, "locked_master.mp4");
  const auphonic = p.config.useAuphonicIfConfigured ? ["--use-auphonic"] : [];
  const audio = await runEngine<MasterResult>(
    ctx.paths, "audio_master", [audioSrc, "--mic", p.config.micProfile, "--video", graded, "--out", final, ...auphonic], engineLogger(job, 40, 85), {}, job.signal,
  );
  job.progress(88, "Delivery QA");
  const qa = await runEngine<QAReport>(ctx.paths, "qa_checks", [final, "--mic", p.config.micProfile, "--denoiser", audio.denoiser], undefined, {}, job.signal);
  const audioMetrics: AudioMetrics = {
    integratedLufs: audio.integratedLufs,
    truePeakDbtp: audio.truePeakDbtp,
    sampleRate: audio.sampleRate,
    channels: audio.channels,
    profile: audio.profile,
    denoiser: audio.denoiser,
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
        detectedHdr: color.detectedHdr ?? null,
        hdrApplied: color.hdrApplied ?? false,
        level: color.level,
        lutPath: color.lutPath ?? null,
        meanLumaDelta: color.meanLumaDelta,
      },
      config: body,
    },
    filePath: final,
    stage: "locked_master",
    title: `Locked master (${p.config.micProfile}, ${p.config.colorGrade} grade)`,
    qa,
    move: true,
  });
  lastQA.set(ctx.store, {
    sha256: version.sha256, profile: p.config.micProfile, report: qa, filename: path.basename(final),
  });
  job.log(`Master ${audio.integratedLufs} LUFS / ${audio.truePeakDbtp} dBTP via ${audio.denoiser}; QA ${qa.passed ? "passed" : "flagged"}`);
  job.progress(100, "Cut locked and mastered");
}

// ---------------------------------------------------------------------------- Tab 3: motion

/** Map source words to the output timeline of the current cut. */
export function outputWords(p: ProjectState): WordTiming[] {
  const kept = p.cutRanges.filter((r) => r.kept);
  if (!kept.length) return p.cutRanges.length ? [] : p.words;
  const out: WordTiming[] = [];
  for (const w of p.words) {
    const mid = (w.start + w.end) / 2;
    const r = kept.find((x) => x.srcStart <= mid && mid < x.srcEnd);
    if (!r) continue;
    const shift = r.recStart - r.srcStart;
    out.push({ ...w, start: Math.max(r.recStart, w.start + shift), end: Math.min(r.recStart + r.duration, w.end + shift) });
  }
  return out;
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
      props: template ? { text: number ?? text.split(/\s+/).slice(0, 5).join(" "), subtext: number ? text.split(/\s+/).slice(0, 6).join(" ") : "" } : {},
      sfxCue: template ? (cat === "hook" ? "soft-whoosh" : "subtle-click") : undefined,
      status: "planned",
    });
  });
  return beats;
}

export async function planBeats(ctx: Ctx, id: string, job: JobContext, body: { styleId?: string; prompt?: string; sixtySecondTest?: boolean }): Promise<void> {
  const p = await mustGet(ctx, id);
  lockedMaster(p);
  if (!p.words.length) throw new Error("no transcript words: beat planning needs Whisper (run `vibe-edit doctor`) or an agent");
  const styleId = body.styleId ?? p.config.activeStyleId;
  const style = styleId ? await ctx.library.getStyle(styleId) : null;
  const templates = await ctx.library.templates();
  job.progress(20, "Planning beats");
  let beats = planBeatsFor(p, templates, style, body.sixtySecondTest);
  if (body.prompt && p.config.preferredAgent !== "manual") {
    job.progress(40, `Refining with ${p.config.preferredAgent}`);
    const reply = await runAgent(p.config.preferredAgent, motionPrompt(beats, templates, style, body.prompt), ctx.paths, {
      cwd: ctx.store.dir(id),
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
  job.log(`${beats.filter((b) => b.templateSlug).length} graphic beats of ${beats.length}`);
  job.progress(100, "Beats planned");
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
  const out = await workDir(ctx, id, "motion");
  const chosen = plan.filter((b) => b.templateSlug && b.shotType !== "a_roll" && (!body.beatIds || body.beatIds.includes(b.id)));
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
  for (const s of res.slices) if (s.sceneId) job.log(`${s.sceneId}: ${s.engine}`);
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
  await ctx.store.addVersion(id, {
    source: p, beats, resolvesNoteIds, filePath: res.outputPath, stage: "motion_draft", title: `Motion draft (${chosen.length} beats)`, move: true,
  });
  job.progress(100, "Motion draft ready");
}

async function runEngineStill(video: string, at: number, out: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => {
    const c = spawn(process.env.VIBE_FFMPEG ?? "ffmpeg", ["-hide_banner", "-y", "-ss", at.toFixed(3), "-i", video, "-frames:v", "1", "-q:v", "3", out]);
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve() : reject(new Error("still failed"))));
  });
}

export async function applyMotionFeedback(
  ctx: Ctx,
  id: string,
  job: JobContext,
  body: { noteIds: string[]; prompt?: string; agent?: AgentRuntimeId },
): Promise<void> {
  const p = await mustGet(ctx, id);
  lockedMaster(p);
  const agent = body.agent ?? p.config.preferredAgent;
  if (agent === "manual") throw new Error("connect an agent (Claude, Codex, Antigravity or Cursor) to apply motion feedback");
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
  job.progress(10, `Asking ${agent}`);
  const reply = await runAgent(agent, motionPrompt(p.beats, templates, style, instruction), ctx.paths, { cwd: ctx.store.dir(id), onLine: (l) => job.log(l) });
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
  const out = await workDir(ctx, p.id, "sample");
  const ranges = path.join(out, "ranges.json");
  await fs.writeFile(ranges, JSON.stringify({ words, cutRanges }));
  const res = await runEngine<CutResult>(ctx.paths, "cut_engine", ["render", file, "--ranges", ranges, "--out", out]);
  await saveCut(ctx, p, { ...res, words }, "Two pauses trimmed", "", []);
  return mustGet(ctx, p.id);
}

/** Single allowlist for staging, the export browser and direct attachment links. */
export async function inspectDeliverable(file: string) {
  if (!/^[^.].*\.(mp4|mov|wav|otio|fcpxml|srt|vtt)$/i.test(path.basename(file))) return null;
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

export async function exportDeliverable(
  ctx: Ctx,
  id: string,
  job: JobContext,
  format: "mp4" | "prores_alpha_plates" | "fcpxml" | "otio" | "srt" | "vtt" | "wav_stem",
): Promise<string> {
  const { signal } = job;
  signal.throwIfAborted();
  const p = await mustGet(ctx, id);
  if (p.cutsPending) throw new Error("Render or reset the pending cut changes before exporting.");
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  const dir = path.join(ctx.store.dir(id), "exports");
  await ensureDiskSpace(dir);
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error("The export folder must be a local directory.");
  // Outside the project's media routes, on the same volume as the final destination.
  const stage = await fs.mkdtemp(path.join(ctx.paths.home, ".export-"));
  const base = `${p.id}-${stamp()}-${path.basename(stage).slice(-6)}`;
  const suffix = format === "wav_stem" ? "-master.wav" : format === "prores_alpha_plates" ? "-plates" : `.${format}`;
  const dest = path.join(dir, base + suffix);
  const output = path.join(stage, base + suffix);
  let label = `Exported ${format.toUpperCase()}`;
  const runExport = (...args: string[]) => runEngine<{
    cues?: number; clips?: number; verification?: { ok: boolean; clips: number };
  }>(ctx.paths, "motion_render", ["export", "--format", format, ...args, "--out", output], engineLogger(job, 0, 95), {}, signal);
  try {
    if (format === "mp4") {
      if (!active) throw new Error("Render a version before exporting MP4.");
      job.progress(10, "Staging MP4");
      await pipeline(createReadStream(active.videoPath), createWriteStream(output, { flags: "wx" }), { signal });
      const sha256 = await sha256File(output);
      signal.throwIfAborted();
      if (sha256 !== active.sha256) throw new Error("qa_checks: checksum mismatch. Restore or render the version again.");
      const profile = p.audioMetrics?.profile;
      let checked = lastQA.get(ctx.store);
      if (checked?.sha256 === sha256 && checked.profile === profile) {
        job.log("Reused QA for identical MP4 and audio settings");
      } else {
        job.progress(60, "Checking picture and sound");
        const report = await runEngine<QAReport>(ctx.paths, "qa_checks", [
          output, ...(profile ? ["--mic", profile] : ["--skip-loudness"]),
        ], undefined, {}, signal);
        checked = { sha256, profile, report, filename: path.basename(output) };
        lastQA.set(ctx.store, checked);
      }
      const { report: qa, filename } = checked;
      const blank = qa.blankFirstFrames.map((note) => note.replace(`${filename}: `, ""));
      const issues = [...qa.notes, ...blank, ...qa.safeZoneViolations];
      if (qa.flashFrames.length) issues.push(`${qa.flashFrames.length} possible flash frames`);
      if (!qa.passed) {
        label = "MP4 saved · Review QA flags";
        job.job.exportWarning = issues.join("; ") || "Review the picture and sound.";
      }
      job.log(`QA ${qa.passed ? "passed" : "flagged"}: ${issues.join("; ") || "no notes"}`);
    } else if (format === "wav_stem") {
      await runExport("--source", active?.videoPath ?? p.sourceVideoPath);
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
      if (format === "fcpxml" && (!result.verification?.ok || !result.verification.clips)) throw new Error("Final Cut timeline verification failed.");
      if (format === "otio" && !result.clips) throw new Error("The timeline has no clips.");
    }
    if (format !== "prores_alpha_plates" && !await inspectDeliverable(output)) throw new Error("The export was empty.");
    assertEditCurrent(await mustGet(ctx, id), p);
    signal.throwIfAborted();
    // One rename publishes the complete file or the entire set of plates at once.
    await fs.rename(output, dest);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  if (signal.aborted) {
    await fs.rm(dest, { recursive: true, force: true });
    signal.throwIfAborted();
  }
  job.log(`OUTPUT ${dest}`);
  job.progress(100, label);
  return dest;
}
