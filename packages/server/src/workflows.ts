import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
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
import type { ProjectStore } from "./store.js";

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

type Stems = Record<string, string>;

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

const MIN_RENDER_FREE_BYTES = 250 * 1024 * 1024;

/** Pre-flight disk-space guard so heavy renders never corrupt exports on a nearly full drive. */
async function ensureDiskSpace(dir: string, minBytes = MIN_RENDER_FREE_BYTES): Promise<void> {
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
  const dir = path.join(ctx.store.dir(id), "work", `${label}-${stamp()}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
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

async function saveCut(ctx: Ctx, id: string, res: CutResult, title: string, prompt: string, resolves: string[]): Promise<void> {
  const { version } = await ctx.store.addVersion(id, {
    filePath: res.outputPath,
    stage: "first_cut",
    title,
    prompt,
    cutMap: { removedSpans: res.removedSpans },
    resolvesNoteIds: resolves,
    move: true,
  });
  if (res.outputWavPath) {
    const stems = await ctx.store.readSide<Stems>(id, "stems.json", {});
    stems[version.id] = res.outputWavPath;
    await ctx.store.writeSide(id, "stems.json", stems);
  }
  await ctx.store.writeSide(id, "cut_result.json", { words: res.words, cutRanges: res.cutRanges, removedSpans: res.removedSpans });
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
  await ctx.store.update(id, (proj) => {
    proj.words = res.words.length ? res.words : proj.words;
    proj.cutRanges = res.cutRanges;
    proj.joinMetrics = res.joinMetrics;
    proj.cutLocked = false;
    proj.currentTab = "review";
  });
  await saveCut(ctx, id, res, `First cut (${p.config.cutLevel})`, "", []);
  job.progress(100, "First cut ready");
}

/** Apply a handle trim or put-it-back toggle to one range; ranges stay contiguous. */
export function applyRangePatch(ranges: CutRange[], rangeId: string, patch: { kept?: boolean; srcStart?: number; srcEnd?: number }): CutRange[] {
  const parsed = cutPatch.parse(patch);
  const list = ranges.map((r) => ({ ...r }));
  const i = list.findIndex((r) => r.id === rangeId);
  if (i < 0) throw new Error(`range ${rangeId} not found`);
  const r = list[i];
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
  const ranges = p.cutRanges.map((r) => ({ id: r.id, srcStart: r.srcStart, srcEnd: r.srcEnd, kept: r.kept, reason: r.reason, text: r.text }));
  return [
    "You are editing a talking-head video cut in Vibe Edit. Each range is a span of the SOURCE video; kept ranges play in order.",
    "Feedback notes use OUTPUT time of the reviewed version; a kept range starting at recStart plays from recStart to recStart+duration.",
    `Ranges: ${JSON.stringify(p.cutRanges.map((r) => ({ ...ranges.find((x) => x.id === r.id), recStart: r.recStart, duration: r.duration })))}`,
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
  let p = await mustGet(ctx, id);
  if (!p.cutRanges.length) throw new Error("run the first cut before applying feedback");
  const notes = p.notes.filter((n) => body.noteIds?.includes(n.id));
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
      let ranges = p.cutRanges;
      for (const e of parsed.edits) ranges = applyRangePatch(ranges, e.rangeId, e);
      p = await ctx.store.update(id, (proj) => {
        proj.cutRanges = ranges;
      });
      resolved = notes.map((n) => n.id);
      job.log(`Agent: ${parsed.summary ?? `${parsed.edits.length} edits`}`);
    }
  }
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await workDir(ctx, id, "recut");
  const rangesFile = path.join(out, "ranges.json");
  await fs.writeFile(rangesFile, JSON.stringify({ cutRanges: p.cutRanges, words: p.words }));
  const res = await runEngine<CutResult>(ctx.paths, "cut_engine", ["render", p.sourceVideoPath, "--ranges", rangesFile, "--out", out], engineLogger(job, 20, 95), {}, job.signal);
  await ctx.store.update(id, (proj) => {
    proj.cutRanges = res.cutRanges;
  });
  await saveCut(ctx, id, { ...res, words: p.words }, resolved.length ? `Cut feedback (${resolved.length} notes)` : "Re-cut with range edits", body.prompt ?? "", resolved);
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
  const p = await ctx.store.update(id, (proj) => {
    if (body.micProfile) proj.config.micProfile = body.micProfile;
    if (body.colorGrade) proj.config.colorGrade = body.colorGrade;
    if (body.customLutPath !== undefined) proj.config.customLutPath = body.customLutPath;
  });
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
  await ctx.store.update(id, (proj) => {
    proj.audioMetrics = audioMetrics;
    proj.colorMetrics = {
      detectedLog: color.detectedLog,
      detectedHdr: color.detectedHdr ?? null,
      hdrApplied: color.hdrApplied ?? false,
      level: color.level,
      lutPath: color.lutPath ?? null,
      meanLumaDelta: color.meanLumaDelta,
    };
    proj.cutLocked = true;
    proj.currentTab = "motion";
  });
  await ctx.store.addVersion(id, {
    filePath: final,
    stage: "locked_master",
    title: `Locked master (${p.config.micProfile}, ${p.config.colorGrade} grade)`,
    qa,
    move: true,
  });
  job.log(`Master ${audio.integratedLufs} LUFS / ${audio.truePeakDbtp} dBTP via ${audio.denoiser}; QA ${qa.passed ? "passed" : "flagged"}`);
  job.progress(100, "Cut locked and mastered");
}

// ---------------------------------------------------------------------------- Tab 3: motion

/** Map source words to the output timeline of the current cut. */
export function outputWords(p: ProjectState): WordTiming[] {
  const kept = p.cutRanges.filter((r) => r.kept);
  if (!kept.length) return p.words;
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
  await ctx.store.update(id, (proj) => {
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

export async function renderMotion(ctx: Ctx, id: string, job: JobContext, body: { beatIds?: string[]; engine?: ProjectState["config"]["preferredEngine"] }): Promise<void> {
  const p = await mustGet(ctx, id);
  const base = [...p.versions].reverse().find((v) => v.stage === "locked_master") ?? p.versions.find((v) => v.id === p.activeVersionId);
  if (!base) throw new Error("lock the cut before rendering motion");
  const templates = await ctx.library.templates();
  const style = p.config.activeStyleId ? await ctx.library.getStyle(p.config.activeStyleId) : null;
  await ensureDiskSpace(ctx.store.dir(id));
  const out = await workDir(ctx, id, "motion");
  const chosen = p.beats.filter((b) => b.templateSlug && b.shotType !== "a_roll" && (!body.beatIds || body.beatIds.includes(b.id)));
  const scenes = [];
  for (const b of chosen) {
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
  const stillsDir = path.join(ctx.store.dir(id), "stills");
  await fs.mkdir(stillsDir, { recursive: true });
  const stills: Record<string, string> = {};
  for (const b of chosen) {
    const still = path.join(stillsDir, `${b.id}.jpg`);
    await runEngineStill(res.outputPath, (b.startSec + b.endSec) / 2, still).then(() => (stills[b.id] = ctx.store.mediaUrl(id, still))).catch(() => undefined);
  }
  await ctx.store.update(id, (proj) => {
    for (const b of proj.beats) {
      if (chosen.some((c) => c.id === b.id)) {
        b.status = "rendered";
        if (stills[b.id]) b.previewStillUrl = stills[b.id];
      }
    }
  });
  await ctx.store.addVersion(id, { filePath: res.outputPath, stage: "motion_draft", title: `Motion draft (${chosen.length} beats)`, move: true });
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
  const agent = body.agent ?? p.config.preferredAgent;
  if (agent === "manual") throw new Error("connect an agent (Claude, Codex, Antigravity or Cursor) to apply motion feedback");
  const notes = p.notes.filter((n) => body.noteIds.includes(n.id));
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
  await ctx.store.update(id, (proj) => {
    proj.beats = beats;
  });
  job.progress(40, "Rendering revised beats");
  await renderMotion(ctx, id, job, {});
  await ctx.store.update(id, (proj) => {
    for (const n of proj.notes) if (body.noteIds.includes(n.id)) n.resolvedInVersion = proj.activeVersionId ?? undefined;
  });
}

// ---------------------------------------------------------------------------- sample project & exports

const SAMPLE_WORDS: WordTiming[] = [
  { word: "Most", start: 0.75, end: 1.02 },
  { word: "AI", start: 1.04, end: 1.25 },
  { word: "editors", start: 1.27, end: 1.68 },
  { word: "leave", start: 1.7, end: 1.98 },
  { word: "awkward", start: 2.0, end: 2.38 },
  { word: "pauses.", start: 2.4, end: 2.75 },
  { word: "Vibe", start: 4.55, end: 4.86 },
  { word: "Edit", start: 4.88, end: 5.18 },
  { word: "trims", start: 5.2, end: 5.52 },
  { word: "dead", start: 5.54, end: 5.8 },
  { word: "air,", start: 5.82, end: 6.1 },
  { word: "masters", start: 6.12, end: 6.52 },
  { word: "your", start: 6.54, end: 6.76 },
  { word: "mic,", start: 6.78, end: 7.08 },
  { word: "and", start: 7.1, end: 7.3 },
  { word: "locks", start: 7.32, end: 7.62 },
  { word: "your", start: 7.64, end: 7.84 },
  { word: "style.", start: 7.86, end: 8.2 },
];

export async function createSampleProject(ctx: Ctx): Promise<ProjectState> {
  const sampleDir = path.join(ctx.paths.home, "samples");
  await fs.mkdir(sampleDir, { recursive: true });
  const sampleMp4 = path.join(sampleDir, "vibe-edit-sample-clip.mp4");
  const aeval =
    "0.002*sin(2*PI*60*t)" +
    "+(between(t,0.75,2.75)+between(t,4.55,8.25))" +
    "*(0.15*sin(2*PI*220*t)+0.09*sin(2*PI*440*t)+0.05*sin(2*PI*880*t))";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=9.5",
        "-f", "lavfi", "-i", `aevalsrc='${aeval}':s=48000:d=9.5`,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-shortest", sampleMp4,
      ],
      { stdio: "ignore" },
    );
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code} generating sample clip`))));
  });
  const created = await ctx.store.create({
    name: "Sample Project (Demo Clip)",
    sourceVideoPath: sampleMp4,
    config: { micProfile: "dynamic", cutLevel: "tight", colorGrade: "normal" },
  });
  return ctx.store.update(created.id, (proj) => {
    proj.words = SAMPLE_WORDS;
  });
}

export async function exportDeliverable(
  ctx: Ctx,
  id: string,
  job: JobContext,
  format: "mp4" | "prores_alpha_plates" | "fcpxml" | "otio" | "srt" | "vtt" | "wav_stem",
): Promise<string> {
  const p = await mustGet(ctx, id);
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  const dir = path.join(ctx.store.dir(id), "exports");
  await ensureDiskSpace(dir);
  await fs.mkdir(dir, { recursive: true });
  const base = `${p.id}-${stamp()}`;
  let outputPath: string;
  if (format === "mp4") {
    if (!active) throw new Error("nothing to export yet");
    outputPath = path.join(dir, `${base}.mp4`);
    await fs.copyFile(active.videoPath, outputPath);
    const qa = await runEngine<QAReport>(ctx.paths, "qa_checks", [outputPath, ...(p.audioMetrics ? ["--mic", p.audioMetrics.profile] : ["--skip-loudness"])]);
    job.log(`QA ${qa.passed ? "passed" : "flagged"}: ${qa.notes.join("; ") || "no notes"}`);
  } else if (format === "wav_stem") {
    const src = active?.videoPath ?? p.sourceVideoPath;
    outputPath = path.join(dir, `${base}-master.wav`);
    await runEngine(ctx.paths, "motion_render", ["export", "--format", "wav_stem", "--source", src, "--out", outputPath], engineLogger(job, 0, 95));
  } else if (format === "prores_alpha_plates") {
    const scenes = p.beats.filter((b) => b.templateSlug).map((b) => ({ id: b.id, start: b.startSec, end: b.endSec, text: b.props.text ?? b.spokenText, subtext: b.props.subtext ?? "" }));
    const style = p.config.activeStyleId ? await ctx.library.getStyle(p.config.activeStyleId) : null;
    const scenesFile = path.join(dir, `${base}-scenes.json`);
    await fs.writeFile(scenesFile, JSON.stringify({ width: active?.width ?? p.sourceWidth, height: active?.height ?? p.sourceHeight, fps: active?.fps || p.sourceFps || 30, style: style ?? undefined, scenes }));
    outputPath = path.join(dir, `${base}-plates`);
    await runEngine(ctx.paths, "motion_render", ["export", "--format", format, "--scenes", scenesFile, "--out", outputPath], engineLogger(job, 0, 95));
  } else {
    if (!p.cutRanges.length) throw new Error("run the first cut before exporting a timeline");
    const cutFile = path.join(dir, `${base}-cut.json`);
    await fs.writeFile(cutFile, JSON.stringify({ cutRanges: p.cutRanges, words: p.words }));
    outputPath = path.join(dir, `${base}.${format}`);
    await runEngine(ctx.paths, "motion_render", ["export", "--format", format, "--cut", cutFile, "--source", p.sourceVideoPath, "--fps", String(p.sourceFps || 30), "--out", outputPath], engineLogger(job, 0, 95));
  }
  job.log(`OUTPUT ${outputPath}`);
  job.progress(100, `Exported ${format}`);
  return outputPath;
}
