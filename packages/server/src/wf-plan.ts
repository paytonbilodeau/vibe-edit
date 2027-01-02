import { NotFoundError } from "./errors.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { EXPORT_SOURCE_CONFLICT, keptRangeForWord, type Mix, type MixAspect, type PlanEdit, type PlanEditKind, type ProjectState, type QAReport, type RenderPiece, type VersionRecord } from "@vibe-edit/shared";
import type { z } from "zod";
import { wordIndicesFor } from "./cut-span.js";
import { runEngine } from "./engine.js";
import { accessMessage, assertReadable, protectedFolder } from "./folder-access.js";
import type { JobContext } from "./jobs.js";
import { pidAlive } from "./live.js";
import { safeJoinReal } from "./media.js";
import { PARAMS_BY_KIND, SPAN_KINDS, type mixCreateBody, type mixUpdateBody, type planEditInput } from "./schemas-plan.js";
import { withLock, writeNew } from "./setup-files.js";
import { assertEditCurrent, lockedMaster, nextStep, sha256File, type StoredVersion } from "./store.js";
import { EXPORT_HOOKS, checkFinal, rememberFinalQA, checkTranscript, engineLogger, ensureDiskSpace, exportPath, mustGet, stamp, withPlanProblems, workDir, type Ctx } from "./workflows.js";

export const MAIN_MIX_ID = "main";
const HISTORY_FILE = "plan-history.json";
const HISTORY_LIMIT = 50;
const MAX_MIXES = 12;
const MAX_EDITS = 2000;

type EditInput = z.infer<typeof planEditInput>;
type MixCreate = z.infer<typeof mixCreateBody>;
type MixUpdate = z.infer<typeof mixUpdateBody>;

interface ComposeResult {
  outputPath: string;
  wavPath: string | null;
  width: number;
  height: number;
  fps: number;
  frames: number;
  durationSec: number;
  videoDurationSec: number;
  audioDurationSec: number;
  avDeltaSec: number | null;
  range: [number, number] | null;
  rendered: string[];
  edits: { id: string; kind: string; windows: [number, number][] }[];
  skipped: { id: string; kind: string; reason: string }[];
  notes: { id: string | null; note: string }[];
  timeline: { durationSec: number; frames: number; fpsRational: string; pieces: (RenderPiece & { copy: boolean; moved: string | null })[] };
  layoutPath?: string | null;
  captionTiming?: VersionRecord["captionTiming"] | null;
  loudness?: { targetLufs: number; integratedLufs: number | null; truePeakDbtp: number | null; passed: boolean } | null;
}

// ---------------------------------------------------------------------------- mixes

const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);

export function aspectOf(w: number, h: number): MixAspect {
  const r = w / h;
  const known: [MixAspect, number][] = [["16:9", 16 / 9], ["9:16", 9 / 16], ["1:1", 1], ["4:5", 0.8]];
  for (const [name, value] of known) if (Math.abs(r - value) < 0.01) return name;
  return "custom";
}

export function mixSize(p: ProjectState, aspect: MixAspect, width?: number, height?: number): { width: number; height: number } {
  if (width && height) return { width: even(width), height: even(height) };
  if (aspect === "custom") throw new Error("A custom mix needs a width and a height.");
  const [a, b] = aspect.split(":").map(Number);
  if (width) return { width: even(width), height: even((width * b) / a) };
  if (height) return { width: even((height * a) / b), height: even(height) };
  const sw = p.sourceWidth || 1920;
  const sh = p.sourceHeight || 1080;
  if (aspectOf(sw, sh) === aspect) return { width: even(sw), height: even(sh) };
  const short = Math.min(sw, sh);
  return a >= b ? { width: even((short * a) / b), height: even(short) } : { width: even(short), height: even((short * b) / a) };
}

function platformFor(width: number, height: number): NonNullable<Mix["platform"]> {
  if (height > width * 1.2) return "all";
  if (width > height * 1.2) return "youtube";
  return "generic";
}

function defaultMainMix(p: ProjectState): Mix {
  const width = even(p.sourceWidth || 1920);
  const height = even(p.sourceHeight || 1080);
  return {
    id: MAIN_MIX_ID, name: "Main", aspect: aspectOf(width, height), width, height, reframe: "fit",
    platform: platformFor(width, height), plan: { edits: [] }, createdAt: p.createdAt, updatedAt: p.createdAt,
  };
}

/** Mixes as stored, or the default main mix when the project has none yet (read only). */
export function mixesOf(p: ProjectState): Mix[] {
  return p.mixes?.length ? p.mixes : [defaultMainMix(p)];
}

function ensureMixes(p: ProjectState): Mix[] {
  if (!p.mixes?.length) p.mixes = [defaultMainMix(p)];
  return p.mixes;
}

export function findMix(mixes: Mix[], mixId?: string): Mix {
  const id = mixId || MAIN_MIX_ID;
  const mix = mixes.find((m) => m.id === id);
  if (!mix) throw new NotFoundError(`mix ${id} not found`);
  return mix;
}

export function findEdit(mix: Mix, editId: string): PlanEdit {
  const edit = mix.plan.edits.find((e) => e.id === editId);
  if (!edit) throw new NotFoundError(`edit ${editId} not found in mix ${mix.id}`);
  return edit;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "mix";
}

export function createMix(p: ProjectState, mixes: Mix[], body: MixCreate): Mix {
  if (mixes.length >= MAX_MIXES) throw new Error(`A project holds at most ${MAX_MIXES} mixes.`);
  const from = findMix(mixes, body.fromMixId);
  let id = slug(body.name);
  for (let n = 2; mixes.some((m) => m.id === id) || id === MAIN_MIX_ID; n++) id = `${slug(body.name)}-${n}`;
  const { width, height } = mixSize(p, body.aspect, body.width, body.height);
  const platform = body.platform ?? platformFor(width, height);
  const turned = (width > height) !== (from.width > from.height) || aspectOf(width, height) !== aspectOf(from.width, from.height);
  const reframe = body.reframe ?? (turned ? "face" : from.reframe);
  const now = new Date().toISOString();
  const edits = body.copyEdits ? from.plan.edits.filter((e) => e.status !== "rejected").map((e) => copyForMix(e, platform, turned, now)) : [];
  const mix: Mix = { id, name: body.name, aspect: body.aspect, width, height, reframe, platform, plan: { edits }, createdAt: now, updatedAt: now };
  mixes.push(mix);
  return mix;
}

/** A copied edit keeps its id; captions take the new safe zone and sizes that fit the new frame. */
function copyForMix(e: PlanEdit, platform: NonNullable<Mix["platform"]>, turned: boolean, now: string): PlanEdit {
  const params = structuredClone(e.params);
  if (e.kind === "captions") {
    params.platform = platform;
    if (turned) {
      delete params.size;
      delete params.maxChars;
    }
  }
  if (e.kind === "title" && turned) delete params.fontSize;
  const copy: PlanEdit = { ...structuredClone(e), params, updatedAt: now };
  delete copy.preview;
  delete copy.issues;
  return copy;
}

export function updateMix(p: ProjectState, mix: Mix, body: MixUpdate): void {
  if (body.name) mix.name = body.name;
  if (body.reframe) mix.reframe = body.reframe;
  if (body.platform) mix.platform = body.platform;
  if (body.aspect || body.width || body.height) {
    const aspect = body.aspect ?? mix.aspect;
    const size = mixSize(p, aspect, body.width ?? (body.aspect ? undefined : mix.width), body.height ?? (body.aspect ? undefined : mix.height));
    mix.aspect = body.width && body.height && !body.aspect ? aspectOf(size.width, size.height) : aspect;
    Object.assign(mix, size);
    delete mix.lastRender;
    delete mix.lastFinal;
  }
  mix.updatedAt = new Date().toISOString();
}

export function deleteMix(mixes: Mix[], mixId: string): Mix {
  if (mixId === MAIN_MIX_ID) throw new Error("The main mix cannot be deleted.");
  const i = mixes.findIndex((m) => m.id === mixId);
  if (i < 0) throw new NotFoundError(`mix ${mixId} not found`);
  return mixes.splice(i, 1)[0];
}

export function mixSummary(m: Mix) {
  const count = (s: PlanEdit["status"]) => m.plan.edits.filter((e) => e.status === s).length;
  return {
    id: m.id, name: m.name, aspect: m.aspect, width: m.width, height: m.height, reframe: m.reframe, platform: m.platform,
    edits: m.plan.edits.length, kept: count("kept"), proposed: count("proposed"), rejected: count("rejected"),
    needsReview: m.plan.edits.filter((e) => e.needsReview && e.status !== "rejected").length,
    lastRender: m.lastRender ?? null,
  };
}

// ---------------------------------------------------------------------------- edits

/** Map output seconds of the current cut (kept ranges) back to source seconds. */
export function toSourceTime(p: ProjectState, t: number): number {
  const kept = p.cutRanges.filter((r) => r.kept).sort((a, b) => a.recStart - b.recStart);
  if (!kept.length) return t;
  for (const r of kept) {
    const len = r.duration ?? r.srcEnd - r.srcStart;
    if (t < r.recStart + len - 1e-6) return r.srcStart + Math.max(0, t - r.recStart);
  }
  const last = kept[kept.length - 1];
  return Math.min(last.srcEnd, last.srcStart + (t - last.recStart));
}

const base = (file: unknown) => path.basename(String(file ?? ""));

function defaultLabel(kind: PlanEditKind, params: Record<string, unknown>): string {
  switch (kind) {
    case "zoom": return `Zoom ${params.keyframes ? "with keyframes" : `${params.to ?? params.scale ?? 1.12}x`}`;
    case "overlay": return `B-roll ${base(params.path)}`;
    case "graphic": return params.text ? `Graphic: ${String(params.text).slice(0, 40)}` : `Graphic ${base(params.path ?? params.htmlPath)}`;
    case "captions": return "Captions";
    case "title": return `Title: ${String(params.text ?? "").slice(0, 40)}`;
    case "transition": return `${String(params.type ?? "dissolve").replace("_", " ")} transition`;
    case "speed": return `${params.speed ?? 2}x speed`;
    case "freeze": return `Freeze for ${params.durationSec}s`;
    case "music": return `Music ${base(params.path)}`;
    case "sfx": return `Sound ${base(params.path)}`;
    case "move": return params.mode === "copy" ? "Repeat span" : "Move span";
    case "grade": return `Grade ${params.preset ?? params.level ?? "look"}`;
    case "audio_fx": return params.mute ? "Mute span" : `Gain ${params.gainDb ?? 0} dB`;
  }
}

function zodMessage(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "params"}: ${i.message}`).join("; ");
}

/** Throw a plain error when an edit is malformed: bad params for its kind or impossible times. */
export function checkEdit(e: Pick<PlanEdit, "kind" | "srcStart" | "srcEnd" | "params">): Record<string, unknown> {
  const parsed = PARAMS_BY_KIND[e.kind].safeParse(e.params ?? {});
  if (!parsed.success) throw new Error(`${e.kind} edit: ${zodMessage(parsed.error)}`);
  if (SPAN_KINDS.includes(e.kind) && e.srcEnd === undefined) throw new Error(`${e.kind} edit: needs srcEnd.`);
  if (e.kind === "freeze" && e.srcEnd !== undefined) throw new Error("freeze edit: set durationSec and omit srcEnd.");
  if (e.srcEnd !== undefined && e.srcEnd <= e.srcStart) throw new Error(`${e.kind} edit: srcEnd must be after srcStart.`);
  return parsed.data as Record<string, unknown>;
}

function link(edits: PlanEdit[], a: PlanEdit, ids: string[]): void {
  for (const other of ids) {
    if (other === a.id) continue;
    const b = edits.find((e) => e.id === other);
    if (!b) throw new NotFoundError(`linked edit ${other} not found`);
    a.linkedTo = [...new Set([...(a.linkedTo ?? []), other])];
    b.linkedTo = [...new Set([...(b.linkedTo ?? []), a.id])];
  }
}

/** Resolve an edit's word anchor to source timestamps inside kept footage so moment edits never snap away. */
function resolveWordAnchor(
  p: ProjectState,
  kind: PlanEditKind,
  anchor: NonNullable<EditInput["atWord"]>,
  explicitEnd: number | undefined,
): { srcStart: number; srcEnd?: number } {
  const words = p.words ?? [];
  const picked = wordIndicesFor(words, anchor);
  const slice = words.slice(picked.startWord, picked.endWord + 1);
  let startSec = slice[0].start;
  let endSec = slice[slice.length - 1].end;
  if (p.cutRanges.length) {
    const kept = p.cutRanges.filter((r) => r.kept);
    const hits = slice
      .map((w) => ({ w, r: keptRangeForWord(kept, w) }))
      .filter((x): x is { w: (typeof slice)[number]; r: (typeof kept)[number] } => !!x.r);
    if (!hits.length) {
      throw new Error(`"${picked.text}" is cut from the video. Pick words that stay in the cut, or restore that span first.`);
    }
    const first = hits[0];
    const last = hits[hits.length - 1];
    startSec = Math.max(first.w.start, first.r.srcStart);
    endSec = Math.min(last.w.end, last.r.srcEnd);
  }
  const wantEnd = explicitEnd === undefined && (anchor.span || SPAN_KINDS.includes(kind) || anchor.endWord !== undefined);
  const srcStart = round(startSec);
  const srcEnd = explicitEnd !== undefined ? explicitEnd : wantEnd ? round(Math.max(endSec, srcStart + 0.04)) : undefined;
  return { srcStart, srcEnd };
}

export function addEdits(
  p: ProjectState, mix: Mix, inputs: EditInput[], opts: { timeBase: "source" | "output"; link: boolean; createdBy: PlanEdit["createdBy"] },
): PlanEdit[] {
  if (mix.plan.edits.length + inputs.length > MAX_EDITS) throw new Error(`A mix holds at most ${MAX_EDITS} edits.`);
  const now = new Date().toISOString();
  const map = (t: number) => (opts.timeBase === "output" ? toSourceTime(p, t) : t);
  const added: PlanEdit[] = [];
  for (const input of inputs) {
    const id = input.id ?? `e-${randomUUID().slice(0, 8)}`;
    if (mix.plan.edits.some((e) => e.id === id) || added.some((e) => e.id === id)) throw new Error(`edit ${id} already exists`);
    const mappedEnd = input.srcEnd === undefined ? undefined : round(map(input.srcEnd));
    const timing = input.atWord
      ? resolveWordAnchor(p, input.kind, input.atWord, mappedEnd)
      : { srcStart: round(map(input.srcStart!)), srcEnd: mappedEnd };
    const edit: PlanEdit = {
      id, kind: input.kind, status: input.status ?? "proposed", label: "",
      srcStart: timing.srcStart, srcEnd: timing.srcEnd,
      params: input.params ?? {}, createdBy: input.createdBy ?? opts.createdBy, createdAt: now, updatedAt: now,
    };
    if (edit.kind === "move" && opts.timeBase === "output" && typeof edit.params.toSrc === "number") {
      edit.params = { ...edit.params, toSrc: round(map(edit.params.toSrc)) };
    }
    edit.params = checkEdit(edit);
    edit.label = input.label || defaultLabel(edit.kind, edit.params);
    if (edit.srcEnd === undefined) delete edit.srcEnd;
    if (input.reason) edit.reason = input.reason;
    if (input.needsReview !== undefined) edit.needsReview = input.needsReview;
    if (input.reviewNote) edit.reviewNote = input.reviewNote;
    added.push(edit);
  }
  mix.plan.edits.push(...added);
  inputs.forEach((input, i) => {
    if (input.linkedTo?.length) link(mix.plan.edits, added[i], input.linkedTo);
    if (opts.link) link(mix.plan.edits, added[i], added.map((e) => e.id));
  });
  mix.updatedAt = now;
  return added;
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

export interface EditPatch {
  label?: string; reason?: string; srcStart?: number; srcEnd?: number | null; params?: Record<string, unknown>;
  replaceParams?: boolean; status?: PlanEdit["status"]; linkedTo?: string[]; needsReview?: boolean; reviewNote?: string | null;
  timeBase?: "source" | "output";
}

export function patchEdit(p: ProjectState, mix: Mix, editId: string, patch: EditPatch): PlanEdit {
  const edit = findEdit(mix, editId);
  const map = (t: number) => (patch.timeBase === "output" ? toSourceTime(p, t) : t);
  const next: PlanEdit = structuredClone(edit);
  if (patch.label !== undefined) next.label = patch.label;
  if (patch.reason !== undefined) next.reason = patch.reason;
  if (patch.srcStart !== undefined) next.srcStart = round(map(patch.srcStart));
  if (patch.srcEnd === null) delete next.srcEnd;
  else if (patch.srcEnd !== undefined) next.srcEnd = round(map(patch.srcEnd));
  if (patch.params) next.params = patch.replaceParams ? patch.params : { ...next.params, ...patch.params };
  if (patch.status) next.status = patch.status;
  if (patch.needsReview !== undefined) next.needsReview = patch.needsReview;
  if (patch.reviewNote === null) delete next.reviewNote;
  else if (patch.reviewNote !== undefined) next.reviewNote = patch.reviewNote;
  next.params = checkEdit(next);
  const timingChanged = next.srcStart !== edit.srcStart || next.srcEnd !== edit.srcEnd || !isDeepStrictEqual(next.params, edit.params);
  if (timingChanged) {
    delete next.preview;
    delete next.issues;
  }
  next.updatedAt = new Date().toISOString();
  Object.assign(edit, next);
  if (!("srcEnd" in next)) delete edit.srcEnd;
  if (!("reviewNote" in next)) delete edit.reviewNote;
  if (!("preview" in next)) delete edit.preview;
  if (!("issues" in next)) delete edit.issues;
  if (patch.linkedTo) {
    for (const other of mix.plan.edits) other.linkedTo = other.linkedTo?.filter((x) => x !== edit.id);
    edit.linkedTo = [];
    link(mix.plan.edits, edit, patch.linkedTo);
  }
  for (const e of mix.plan.edits) if (e.linkedTo && !e.linkedTo.length) delete e.linkedTo;
  mix.updatedAt = next.updatedAt;
  return edit;
}

/** Edits reviewed together: the given ids plus everything linked to them, transitively. */
export function linkedClosure(edits: PlanEdit[], ids: string[]): Set<string> {
  const known = new Set(edits.map((e) => e.id));
  for (const id of ids) if (!known.has(id)) throw new NotFoundError(`edit ${id} not found`);
  const out = new Set<string>();
  const queue = [...ids];
  while (queue.length) {
    const id = queue.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const e of edits) {
      if (e.id === id) queue.push(...(e.linkedTo ?? []));
      else if (e.linkedTo?.includes(id)) queue.push(e.id);
    }
  }
  return out;
}

export function reviewEdits(mix: Mix, ids: string[], decision: "keep" | "reject" | "reopen", note?: string): PlanEdit[] {
  const all = linkedClosure(mix.plan.edits, ids);
  const now = new Date().toISOString();
  const status = decision === "keep" ? "kept" : decision === "reject" ? "rejected" : "proposed";
  const changed: PlanEdit[] = [];
  for (const e of mix.plan.edits) {
    if (!all.has(e.id)) continue;
    e.status = status;
    if (decision !== "reopen") e.needsReview = false;
    if (note) e.reviewNote = note;
    e.updatedAt = now;
    changed.push(e);
  }
  mix.updatedAt = now;
  return changed;
}

export type EditFilter = "all" | "needs_review" | "proposed" | "kept" | "rejected";

export function filterEdits(edits: PlanEdit[], filter: EditFilter): PlanEdit[] {
  if (filter === "all") return edits;
  if (filter === "needs_review") return edits.filter((e) => e.needsReview && e.status !== "rejected");
  return edits.filter((e) => e.status === filter);
}

// ---------------------------------------------------------------------------- history (last 50 plan states)

interface PlanHistory { undo: Mix[][]; redo: Mix[][] }

async function readHistory(ctx: Ctx, id: string): Promise<PlanHistory> {
  const h = await ctx.store.readSide<Partial<PlanHistory>>(id, HISTORY_FILE, {});
  return { undo: Array.isArray(h.undo) ? h.undo : [], redo: Array.isArray(h.redo) ? h.redo : [] };
}

export async function historyDepth(ctx: Ctx, id: string): Promise<{ undo: number; redo: number }> {
  const h = await readHistory(ctx, id);
  return { undo: h.undo.length, redo: h.redo.length };
}

/**
 * Change the plan under the project lock. When `record` is set and the mixes changed,
 * the previous state goes on the undo stack and the redo stack clears.
 */
export async function mutatePlan<R>(
  ctx: Ctx, id: string, fn: (mixes: Mix[], p: ProjectState) => R | Promise<R>, record = true,
): Promise<{ project: ProjectState; result: R }> {
  let result!: R;
  const project = await ctx.store.update(id, async (p) => {
    const mixes = ensureMixes(p);
    const before = structuredClone(mixes);
    result = await fn(mixes, p);
    if (record && !isDeepStrictEqual(before, p.mixes)) {
      const h = await readHistory(ctx, id);
      h.undo = [...h.undo, before].slice(-HISTORY_LIMIT);
      h.redo = [];
      await ctx.store.writeSide(id, HISTORY_FILE, h);
    }
  });
  return { project, result };
}

/** Undo or redo one plan change. Render results (latest renders, before/after clips) stay current. */
export async function stepHistory(ctx: Ctx, id: string, direction: "undo" | "redo") {
  let depth = { undo: 0, redo: 0 };
  const project = await ctx.store.update(id, async (p) => {
    const current = ensureMixes(p);
    const h = await readHistory(ctx, id);
    const from = direction === "undo" ? h.undo : h.redo;
    const to = direction === "undo" ? h.redo : h.undo;
    const target = from.pop();
    if (!target) throw new Error(direction === "undo" ? "Nothing to undo." : "Nothing to redo.");
    to.push(structuredClone(current));
    if (to.length > HISTORY_LIMIT) to.splice(0, to.length - HISTORY_LIMIT);
    for (const mix of target) {
      const now = current.find((m) => m.id === mix.id);
      if (!now) continue;
      if (now.lastRender) mix.lastRender = now.lastRender;
      mix.lastFinal = now.lastFinal;
      for (const e of mix.plan.edits) {
        const live = now.plan.edits.find((x) => x.id === e.id);
        if (live?.preview && isDeepStrictEqual(live.params, e.params) && live.srcStart === e.srcStart && live.srcEnd === e.srcEnd) {
          e.preview = live.preview;
        }
      }
    }
    p.mixes = target;
    await ctx.store.writeSide(id, HISTORY_FILE, h);
    depth = { undo: h.undo.length, redo: h.redo.length };
  });
  return { project, depth };
}

// ---------------------------------------------------------------------------- engine documents and validation

/** A final needs an applied cut and, if the project was ever locked, its current master. */
export function masterGap(p: ProjectState): { error: string; nextStep: string } | null {
  if (!p.versions.some((v) => v.stage === "locked_master")) {
    if (!p.cutsPending) return null;
    const nextStep = "Apply the pending cut edits with vibe_apply_cut_feedback or discard them with vibe_reset_cuts.";
    return { error: `The cut has pending changes. ${nextStep}`, nextStep };
  }
  if (p.cutLocked && !p.cutsPending) {
    try {
      lockedMaster(p);
      return null;
    } catch {
      // Locked, but not to a master that still exists: lock again.
    }
  }
  const nextStep = p.cutsPending
    ? "Render the pending cut edits with vibe_apply_cut_feedback, then run vibe_lock_cut_and_master again, then render the final."
    : "Run vibe_lock_cut_and_master again, then render the final.";
  return {
    error: `The cut changed after the lock, so this final would use the unmastered source sound. ${nextStep}`,
    nextStep,
  };
}

/** The plan document compose reads. Renders from the locked master when the cut is locked. */
export function planDoc(p: ProjectState, mix: Mix, opts: { media?: "auto" | "source"; channels?: "mono" | "stereo" } = {}) {
  let master: VersionRecord | null = null;
  if (opts.media !== "source" && p.cutLocked && !p.cutsPending) {
    try {
      master = lockedMaster(p);
    } catch {
      master = null;
    }
  }
  const voiceLufs = master?.qa?.audioMetrics?.integratedLufs ?? p.audioMetrics?.integratedLufs;
  const doc = {
    source: master?.videoPath ?? p.sourceVideoPath,
    audio: {
      targetLufs: p.config.targetLufs ?? -16,
      ...(master && Number.isFinite(voiceLufs) ? { voiceLufs } : {}),
      ...(opts.channels ? { channels: opts.channels } : {}),
    },
    media: master ? "master" : "source",
    sourceDurationSec: p.sourceDurationSec,
    cutRanges: p.cutRanges,
    words: p.words,
    mix: { width: mix.width, height: mix.height, reframe: mix.reframe, platform: mix.platform },
    edits: mix.plan.edits.map(({ preview: _p, issues: _i, ...e }) => e),
  };
  return { doc, media: doc.media as "master" | "source" };
}

async function writeDoc(dir: string, doc: unknown): Promise<string> {
  const file = path.join(dir, "plan.json");
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

function staticIssues(p: ProjectState, mix: Mix, e: PlanEdit): string[] {
  const out: string[] = [];
  try {
    checkEdit(e);
  } catch (err) {
    out.push(err instanceof Error ? err.message : String(err));
  }
  if (p.sourceDurationSec && e.srcStart >= p.sourceDurationSec) out.push("It starts after the end of the recording.");
  for (const key of ["path", "htmlPath", "lutPath"]) {
    const file = e.params[key];
    if (typeof file === "string" && file && !existsSync(file)) out.push(`File not found: ${path.basename(file)}.`);
  }
  if ((e.kind === "overlay" || e.kind === "graphic") && e.params.mode === "pip" &&
      (e.params.position === "custom" || e.params.x !== undefined || e.params.y !== undefined)) {
    const s = Number(e.params.scale ?? 0.3);
    const x = Number(e.params.x ?? 0.5);
    const y = Number(e.params.y ?? 0.5);
    const left = e.params.centered ? x - s / 2 : x;
    const top = e.params.centered ? y - (s * mix.width) / mix.height / 2 : y;
    if (left < 0 || top < 0 || left + s > 1.001 || top > 0.98) out.push("Part of it sits outside the frame.");
  }
  if (e.kind === "captions" && typeof e.params.platform === "string") {
    const vertical = mix.height > mix.width * 1.2;
    const verticalZone = ["all", "shorts", "tiktok", "reels"].includes(e.params.platform);
    if (vertical !== verticalZone && e.params.platform !== "generic") {
      out.push(`The ${e.params.platform} safe zone does not match this ${vertical ? "vertical" : "wide"} mix.`);
    }
  }
  return out;
}

function overlapIssues(edits: PlanEdit[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const live = edits.filter((e) => e.status !== "rejected");
  const add = (id: string, text: string) => out.set(id, [...(out.get(id) ?? []), text]);
  const end = (e: PlanEdit) => e.srcEnd ?? e.srcStart + 2;
  const sameLayer = (a: PlanEdit, b: PlanEdit) => {
    if (a.kind !== b.kind) return false;
    if (["zoom", "speed", "move"].includes(a.kind)) return true;
    if (a.kind === "overlay" || a.kind === "graphic") {
      return (a.params.mode ?? "full") === (b.params.mode ?? "full") && (a.params.mode !== "pip" || a.params.position === b.params.position);
    }
    return false;
  };
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i];
      const b = live[j];
      if (sameLayer(a, b) && a.srcStart < end(b) - 1e-3 && b.srcStart < end(a) - 1e-3) {
        add(a.id, `Overlaps ${b.label} (${b.id}).`);
        add(b.id, `Overlaps ${a.label} (${a.id}).`);
      }
    }
  }
  const captions = live.filter((e) => e.kind === "captions");
  for (const extra of captions.slice(1)) add(extra.id, "Only one captions track renders per mix.");
  return out;
}

function applyIssues(e: PlanEdit, list: string[]): void {
  const previous = e.issues?.join(" ");
  if (list.length) {
    e.issues = list;
    e.reviewNote = list.join(" ");
    if (e.status !== "rejected") e.needsReview = true;
  } else if (previous !== undefined) {
    delete e.issues;
    if (e.reviewNote === previous) {
      delete e.reviewNote;
      e.needsReview = false;
    }
  }
}

/** Check anchors removed by cuts, overlaps, offscreen placement and missing files. Flags edits for review. */
export async function validatePlan(ctx: Ctx, id: string, mixId?: string) {
  const p = await mustGet(ctx, id);
  const mix = findMix(mixesOf(p), mixId);
  const found = new Map<string, string[]>();
  const add = (eid: string, items: string[]) => found.set(eid, [...(found.get(eid) ?? []), ...items]);
  for (const e of mix.plan.edits) add(e.id, e.status === "rejected" ? [] : staticIssues(p, mix, e));
  for (const [eid, items] of overlapIssues(mix.plan.edits)) add(eid, items);
  let timeline: { durationSec: number; frames: number } | null = null;
  let engineError: string | null = null;
  if (existsSync(p.sourceVideoPath) && mix.plan.edits.some((e) => e.status !== "rejected")) {
    const work = await workDir(ctx, id, "plan-check");
    try {
      const { doc } = planDoc(p, mix);
      const checkable = { ...doc, edits: doc.edits.filter((e) => !(found.get(e.id) ?? []).some((x) => x.includes(" edit: "))) };
      const res = await runEngine<{ durationSec: number; frames: number; skipped: ComposeResult["skipped"]; notes: ComposeResult["notes"] }>(
        ctx.paths, "compose", ["timeline", await writeDoc(work, checkable), "--include-proposed"],
      );
      timeline = { durationSec: res.durationSec, frames: res.frames };
      for (const s of res.skipped) add(s.id, [s.reason]);
      for (const n of res.notes) if (n.id) add(n.id, [n.note]);
    } catch (err) {
      engineError = err instanceof Error ? err.message.split("\n").pop() ?? err.message : String(err);
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  }
  const { result } = await mutatePlan(ctx, id, (mixes) => {
    const m = findMix(mixes, mix.id);
    for (const e of m.plan.edits) applyIssues(e, [...new Set(found.get(e.id) ?? [])]);
    return m.plan.edits.filter((e) => e.issues?.length).map((e) => ({ id: e.id, label: e.label, kind: e.kind, status: e.status, issues: e.issues }));
  }, false);
  return { mixId: mix.id, checked: mix.plan.edits.length, problems: result, timeline, engineError };
}

// ---------------------------------------------------------------------------- renders

export function rendersDir(ctx: Ctx, id: string): string {
  return path.join(ctx.store.dir(id), "renders");
}

export function renderUrl(ctx: Ctx, id: string, file: string): string {
  const rel = path.relative(rendersDir(ctx, id), file);
  return `/api/projects/${id}/renders/${rel.split(path.sep).map(encodeURIComponent).join("/")}`;
}

function renderFileFromUrl(ctx: Ctx, id: string, url: string | undefined): string | null {
  const prefix = `/api/projects/${id}/renders/`;
  if (!url?.startsWith(prefix)) return null;
  const rel = url.slice(prefix.length).split("/").map(decodeURIComponent).join(path.sep);
  const file = path.join(rendersDir(ctx, id), rel);
  return file.startsWith(rendersDir(ctx, id) + path.sep) ? file : null;
}

function rangeArg(range: string | { startSec: number; endSec: number } | undefined): string | null {
  if (!range) return null;
  const [a, b] = typeof range === "string" ? range.split("-").map((x) => Number(x.trim())) : [range.startSec, range.endSec];
  if (!(b > a)) throw new Error("The range end must be after its start.");
  return `${a}-${b}`;
}

export interface RenderPlanOptions {
  mixId?: string;
  mode: "preview" | "final";
  range?: string | { startSec: number; endSec: number };
  includeProposed?: boolean;
  previewHeight: number;
  saveVersion?: boolean;
  channels?: "mono" | "stereo";
}

function recordRenderIssues(m: Mix, res: Pick<ComposeResult, "skipped">): void {
  for (const s of res.skipped) {
    const e = m.plan.edits.find((x) => x.id === s.id);
    if (!e) continue;
    applyIssues(e, [...new Set([...(e.issues ?? []), s.reason])]);
  }
}

/** Where each rendered edit starts in the output file, so the Studio can jump straight to it. */
function editStarts(res: Pick<ComposeResult, "edits" | "range" | "videoDurationSec">): Record<string, number> {
  const offset = res.range?.[0] ?? 0;
  const out: Record<string, number> = {};
  for (const e of res.edits) {
    const at = (e.windows[0]?.[0] ?? -1) - offset;
    if (at >= 0 && at <= res.videoDurationSec) out[e.id] = Math.round(at * 1000) / 1000;
  }
  return out;
}

const SAMPLE_BYTES = 1024 * 1024;
const FULL_HASH_LIMIT = 64 * SAMPLE_BYTES;

/** Hash up to 64 MiB in full. Sample the start, middle and end of larger media. */
async function inputIdentity(file: string, buffer: Buffer) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK).catch(error => {
    // A missing layer is skipped and reported by the renderer. Adding it later changes the revision.
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return null;
    const size = Number(stat.size);
    const hash = createHash("sha256");
    const starts = size <= FULL_HASH_LIMIT ? [0] : [0, Math.floor((size - SAMPLE_BYTES) / 2), size - SAMPLE_BYTES];
    for (const start of starts) {
      const end = size <= FULL_HASH_LIMIT ? size : start + SAMPLE_BYTES;
      let offset = start;
      while (offset < end) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
        if (!bytesRead) throw new Error("A media file changed while it was being read. Try again.");
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
    }
    return [size, String(stat.mtimeNs), hash.digest("hex")];
  } finally {
    await handle.close();
  }
}

async function mediaDigest(files: Iterable<string>) {
  const inputs = createHash("sha256");
  const buffer = Buffer.allocUnsafe(SAMPLE_BYTES);
  for (const file of files) {
    try {
      inputs.update(JSON.stringify([file, await inputIdentity(file, buffer)]));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") throw new Error(accessMessage(file, protectedFolder(file), false));
      throw error;
    }
  }
  return inputs.digest("hex");
}

/** The picture and sound a plan describes, independent of the playhead and review metadata. */
async function planRevision(ctx: Ctx, p: ProjectState, mix: Mix, opts?: RenderPlanOptions) {
  const edits = mix.plan.edits.filter(e => e.status === "kept" || (opts?.includeProposed && e.status === "proposed"))
    .map(({ id, kind, srcStart, srcEnd, params }) => ({ id, kind, srcStart, srcEnd, params }));
  const files = new Set([planDoc(p, mix).doc.source]);
  for (const { params } of edits) {
    for (const file of [params.path ?? params.htmlPath, params.lutPath]) {
      if (typeof file === "string" && file) files.add(path.resolve(ctx.paths.repoRoot, file));
    }
  }
  const mediaKey = await mediaDigest(files);
  const hasCaptions = edits.some(e => e.kind === "captions");
  const revision = createHash("sha256").update(JSON.stringify({
    mixId: mix.id, width: mix.width, height: mix.height, reframe: mix.reframe, platform: mix.platform,
    mediaKey, edits, words: hasCaptions ? p.words : undefined,
    target: p.config.targetLufs ?? -16, preview: opts?.mode === "preview" ? opts.previewHeight : undefined,
  })).digest("hex");
  return { revision, mediaKey, hasCaptions };
}

function renderInputs(p: ProjectState, mix: Mix, channels?: RenderPlanOptions["channels"]) {
  const { doc, media } = planDoc(p, mix, { channels });
  const digest = createHash("sha256").update(JSON.stringify({
    doc, mixId: mix.id, name: mix.name, aspect: mix.aspect, active: p.activeVersionId,
    profile: p.audioMetrics?.profile ?? p.config.micProfile, denoiser: p.audioMetrics?.denoiser,
  })).digest("hex");
  return { doc, media, digest };
}

const KEEP_CACHES = 4;
const CACHE_GRACE_MS = 60 * 60_000;

async function idleCache(dir: string, cutoff: number) {
  try {
    const { mtimeMs } = await fs.stat(dir);
    if (mtimeMs >= cutoff) return null;
    for (const file of await fs.readdir(dir)) {
      if (file !== "in-use" && !file.startsWith("in-use-")) continue;
      const marker = JSON.parse(await fs.readFile(path.join(dir, file), "utf8"));
      if (pidAlive(marker.pid)) return null;
    }
    return { dir, at: mtimeMs };
  } catch {
    return null; // Leave the cache alone if a marker changed or could not be read.
  }
}

/** Keep four idle caches in addition to all recent and running renders. */
export async function renderCache(root: string, key: string) {
  const dir = path.join(root, key);
  await fs.mkdir(dir, { recursive: true });
  const now = new Date();
  await fs.utimes(dir, now, now);
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const others = (await Promise.all(entries
    .filter(e => e.isDirectory() && e.name !== key && /^[0-9a-f]{16}$/.test(e.name))
    .map(e => idleCache(path.join(root, e.name), now.getTime() - CACHE_GRACE_MS))))
    .filter(entry => entry !== null);
  others.sort((a, b) => b.at - a.at);
  for (const old of others.slice(KEEP_CACHES)) {
    // A finishing render can remove its marker during the scan and make the folder recent again.
    if ((await fs.stat(old.dir).catch(() => null))?.mtimeMs !== old.at) continue;
    await fs.rm(old.dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return dir;
}

async function composePlan(ctx: Ctx, p: ProjectState, mix: Mix, job: JobContext, opts: RenderPlanOptions,
                           work: string, out: string, wav: string | null) {
  const { signal } = job;
  const { doc, media, digest } = renderInputs(p, mix, opts.channels);
  const { revision, mediaKey, hasCaptions } = await planRevision(ctx, p, mix, opts);
  const layout = layoutPathFor(out);
  const range = rangeArg(opts.range);
  const final = opts.mode === "final";
  const gap = final ? masterGap(p) : null;
  if (gap) throw new Error(gap.error);
  if (final && media === "master" && await sha256File(doc.source) !== lockedMaster(p).sha256) {
    throw new Error("Master checksum mismatch. Restore or render the master again.");
  }
  const args = ["render", await writeDoc(work, doc), "--out", out, "--layout", layout];
  if (wav) args.push("--wav", wav);
  if (range) args.push("--range", range);
  if (!final) args.push("--preview", String(opts.previewHeight));
  if (opts.includeProposed) args.push("--include-proposed");
  if (final) args.push("--target-lufs", String(doc.audio.targetLufs));
  const problems: string[] = [];
  const required = mix.plan.edits.filter((edit) => edit.status === "kept");
  if (final && hasCaptions) {
    const check = await checkTranscript(ctx, p.id).catch(() => null);
    if (!check) problems.push("The caption transcript check could not run. Check the transcript and render again.");
    else if (check.count) problems.push(`Check the transcript for ${check.count} caption problem(s) before delivery.`);
  }
  // Serialize pruning and pin creation across processes, never the renders themselves.
  const root = path.join(rendersDir(ctx, p.id), "cache");
  const { value: marker, leftover } = await withLock(path.join(root, ".prune.lock"),
    { busy: "The render cache is busy. Try again in a moment." }, async () => {
      const cache = await renderCache(root, mediaKey.slice(0, 16));
      args.push("--cache", cache, "--analysis-cache", path.join(root, "analysis"));
      const file = path.join(cache, `in-use-${randomUUID()}`);
      await writeNew(file, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      return file;
    });
  let res: ComposeResult;
  try {
    if (leftover) job.log(leftover);
    job.progress(2, `Rendering ${mix.name} (${opts.mode})`);
    res = await runEngine<ComposeResult>(ctx.paths, "compose", args, engineLogger(job, 0, 88), {}, signal);
  } finally {
    await fs.rm(marker, { force: true }).catch(() => job.log(`Could not remove the render cache marker ${marker}.`));
  }
  signal.throwIfAborted();
  let qa: QAReport | undefined;
  let rememberQA: ((sha256: string) => void) | undefined;
  if (final) {
    const layoutHash = await sha256File(layout);
    const measured = await checkFinal(ctx, p, out, job, doc.source, layout);
    rememberQA = sha256 => rememberFinalQA(ctx, p, sha256, layoutHash, measured, out, doc.source);
    qa = measured;
    for (const skip of res.skipped) {
      if (required.some((edit) => edit.id === skip.id)) problems.push(`Skipped ${skip.kind} ${skip.id}: ${skip.reason}`);
    }
    if (res.captionTiming?.passed === false) problems.push("Caption timing failed. Align the words with the voice and render again.");
    const masterChannels = media === "master" ? lockedMaster(p).qa?.audioMetrics?.channels ?? 1 : null;
    if (masterChannels !== null && opts.channels !== "stereo" && (qa.audioMetrics?.channels ?? 1) > masterChannels) {
      problems.push("The final is stereo, but the locked master is mono. Render the final again from the master.");
    }
    qa = withPlanProblems(qa, problems);
    job.log(qa.passed ? "QA passed" : `QA needs a fix: ${(qa.failures ?? []).join("; ") || "see the report"}`);
  }
  function assertCurrent(current: ProjectState) {
    signal.throwIfAborted();
    assertEditCurrent(current, p);
    const live = mixesOf(current).find((m) => m.id === mix.id);
    if (!live || renderInputs(current, live, opts.channels).digest !== digest) {
      throw new Error("The plan changed during rendering. This render is stale. Render the current plan again.");
    }
  }
  async function checkInputs() {
    if ((await planRevision(ctx, p, mix, opts)).revision !== revision) {
      throw new Error("A plan input changed during rendering. Render the current plan again.");
    }
    signal.throwIfAborted();
  }
  return { res, qa, media, problems, revision, assertCurrent, checkInputs, rememberQA };
}

// Only transfer a review range if the whole render follows one ordered source clock.
function reviewTimeline({ fpsRational, pieces }: ComposeResult["timeline"]) {
  if (!pieces.some(p => p.speed !== 1)) return;
  if (pieces.some((p, i) => p.copy || p.moved || (i > 0 &&
    (p.srcStart < pieces[i - 1].srcEnd || p.outStart !== pieces[i - 1].outEnd)))) return;
  const [num, den] = fpsRational.split("/").map(Number);
  const fps = num / den;
  // Compose serializes seconds to six decimals. Keep exact frame boundaries for the inverse.
  const edge = (t: number) => Math.round(t * fps) / fps;
  return { fps, pieces: pieces.map(({ srcStart, srcEnd, outStart, outEnd, speed, rampSec }) =>
    ({ srcStart, srcEnd, outStart: edge(outStart), outEnd: edge(outEnd), speed, rampSec })) };
}

export async function renderPlan(ctx: Ctx, id: string, job: JobContext, opts: RenderPlanOptions) {
  const p = await mustGet(ctx, id);
  const mix = findMix(mixesOf(p), opts.mixId);
  const dir = rendersDir(ctx, id);
  await ensureDiskSpace(dir);
  const range = rangeArg(opts.range);
  const final = opts.mode === "final";
  const locked = p.cutLocked && !p.cutsPending;
  const saveVersion = opts.saveVersion ?? (final && mix.id === MAIN_MIX_ID && !range && locked);
  if (saveVersion && (!locked || range)) throw new Error("Only a full render over a locked cut can be saved as a version.");
  const work = await workDir(ctx, id, "plan");
  const name = `${mix.id}-${opts.mode}-${stamp()}-${randomUUID().slice(0, 8)}`;
  const out = path.join(dir, `${name}.mp4`);
  const wav = final ? path.join(dir, `${name}.wav`) : null;
  const layout = layoutPathFor(out);
  let exportFile: string | undefined;
  try {
    const { res, qa, media, problems, revision, assertCurrent, checkInputs, rememberQA } = await composePlan(ctx, p, mix, job, opts, work, out, wav);
    let filePath = out;
    let url = renderUrl(ctx, id, out);
    let versionId: string | undefined;
    // Prepare independent bytes outside the downloads folder. Publish only under the project lock.
    const download = path.join(work, "download.mp4");
    if (final && !range) await fs.copyFile(out, download, fs.constants.COPYFILE_FICLONE);
    const sha256 = final && !range && !saveVersion ? await sha256File(out) : undefined;
    const publish = async (current: ProjectState, version?: VersionRecord) => {
      await checkInputs();
      if (version) {
        filePath = version.videoPath;
        url = version.videoUrl;
        versionId = version.id;
        if (res.captionTiming) version.captionTiming = res.captionTiming;
        await fs.rename(layout, layoutPathFor(filePath)).catch(() => undefined);
      }
      if (final && !range) {
        const dest = await exportPath(ctx, id, `${safeName(p.name)}-${name}.mp4`);
        await fs.rename(download, dest);
        exportFile = dest;
      }
      const m = findMix(ensureMixes(current), mix.id);
      if (final && !range) delete m.lastFinal;
      else if (isFullFinal(m.lastRender)) m.lastFinal = m.lastRender;
      m.lastRender = {
        url, path: filePath, mode: opts.mode, renderedAt: new Date().toISOString(), edits: res.rendered.length,
        versionId: version?.id ?? p.activeVersionId ?? undefined, partial: !!range,
        ...(exportFile ? { downloadName: path.basename(exportFile), sha256: version?.sha256 ?? sha256,
          revision, includeProposed: opts.includeProposed, problems } : {}),
        timeline: range ? undefined : reviewTimeline(res.timeline),
        editsAt: editStarts(res), ...(qa ? { qa, nextStep: nextStep(qa) } : {}),
        ...(res.captionTiming ? { captionTiming: res.captionTiming } : {}),
      };
      if (m.lastRender.sha256) rememberQA?.(m.lastRender.sha256);
      recordRenderIssues(m, res);
    };
    if (saveVersion) {
      job.progress(94, "Saving version");
      // Reject a stale file before storing the video object. Publication checks again under the lock.
      await checkInputs();
      await ctx.store.addVersion(id, {
        filePath: out, stage: "final", title: `Plan render: ${mix.name}`,
        renderedPlan: { mixId: mix.id, revision, laterEffects: false, problems },
        prompt: `${res.rendered.length} edits rendered in one pass`, move: true, qa, assertCurrent, onCommit: publish,
      });
    } else {
      await ctx.store.update(id, async current => {
        assertCurrent(current);
        await publish(current);
      });
    }
    const previous = mix.lastRender;
    if (previous?.mode === "preview" && previous.path !== filePath) {
      const old = renderFileFromUrl(ctx, id, previous.url);
      if (old) await fs.rm(old, { force: true }).catch(() => undefined);
    }
    const omittedProposed = opts.includeProposed ? 0 : mix.plan.edits.filter(e => e.status === "proposed").length;
    const result = {
      omittedProposed,
      ...(omittedProposed ? { proposalNotice: `${omittedProposed} proposed ${omittedProposed === 1 ? "edit was" : "edits were"} not rendered. Keep the edits or pass includeProposed.` } : {}),
      mixId: mix.id, mode: opts.mode, media, url, path: filePath, versionId: versionId ?? null,
      wavPath: wav, wavUrl: wav ? renderUrl(ctx, id, wav) : null,
      width: res.width, height: res.height, fps: res.fps, frames: res.frames, durationSec: res.videoDurationSec,
      avDeltaSec: res.avDeltaSec, range: res.range, rendered: res.rendered, skipped: res.skipped, notes: res.notes,
      channelCount: qa?.audioMetrics?.channels ?? null,
      exportPath: exportFile ?? null, loudness: res.loudness ?? null, captionTiming: res.captionTiming ?? null,
      qa: qa ?? null, nextStep: nextStep(qa), needsFix: qa && !qa.passed ? (qa.failures?.length ? qa.failures : ["QA check failed"]) : null,
    };
    job.job.result = result;
    job.log(`OUTPUT ${filePath}`);
    job.progress(100, `${mix.name} ${opts.mode} ready`);
    return result;
  } catch (err) {
    if (exportFile) await fs.rm(exportFile, { force: true });
    await fs.rm(out, { force: true });
    await fs.rm(layout, { force: true });
    if (wav) await fs.rm(wav, { force: true });
    throw err;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

/** The caption and title boxes a render drew sit next to it, for QA. */
export function layoutPathFor(video: string): string {
  return video.replace(/\.[^./\\]+$/, "") + ".layout.json";
}

function safeName(name: string): string {
  return (name || "project").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "project";
}

export async function previewEdit(
  ctx: Ctx, id: string, job: JobContext, editId: string, opts: { mixId?: string; padSec: number; previewHeight: number },
) {
  const p = await mustGet(ctx, id);
  const mix = findMix(mixesOf(p), opts.mixId);
  const edit = findEdit(mix, editId);
  const dir = path.join(rendersDir(ctx, id), "previews");
  await ensureDiskSpace(dir);
  const work = await workDir(ctx, id, "plan-preview");
  const stem = `${mix.id}-${editId}-${stamp()}`;
  const before = path.join(dir, `${stem}-before.mp4`);
  const after = path.join(dir, `${stem}-after.mp4`);
  try {
    const { doc } = planDoc(p, mix);
    job.progress(2, `Before and after: ${edit.label}`);
    const res = await runEngine<{ afterRange: [number, number]; beforeRange: [number, number]; skipped: ComposeResult["skipped"] }>(
      ctx.paths, "compose",
      ["preview-edit", await writeDoc(work, doc), "--edit", editId, "--before", before, "--after", after,
        "--pad", String(opts.padSec), "--preview", String(opts.previewHeight), "--cache", path.join(rendersDir(ctx, id), "cache"),
        "--analysis-cache", path.join(rendersDir(ctx, id), "cache", "analysis")],
      engineLogger(job, 0, 95), {}, job.signal,
    );
    job.signal.throwIfAborted();
    const preview = { beforeUrl: renderUrl(ctx, id, before), afterUrl: renderUrl(ctx, id, after), renderedAt: new Date().toISOString() };
    let old: PlanEdit["preview"];
    await mutatePlan(ctx, id, (mixes) => {
      const e = findMix(mixes, mix.id).plan.edits.find((x) => x.id === editId);
      if (!e) return;
      old = e.preview;
      e.preview = preview;
    }, false);
    for (const url of [old?.beforeUrl, old?.afterUrl]) {
      const file = renderFileFromUrl(ctx, id, url);
      if (file) await fs.rm(file, { force: true });
    }
    const result = { mixId: mix.id, editId, ...preview, beforePath: before, afterPath: after, beforeRange: res.beforeRange, afterRange: res.afterRange };
    job.job.result = result;
    job.progress(100, "Before and after ready");
    return result;
  } catch (err) {
    await fs.rm(before, { force: true });
    await fs.rm(after, { force: true });
    throw err;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------- final export renders the plan

const PLAN_EXPORTS = new Set(["mp4", "fcpxml", "otio", "srt", "vtt"]);

// Older records do not distinguish a full final from a range saved in final mode.
function isFullFinal(render: Mix["lastRender"]): render is Mix["lastRender"] & { revision: string; sha256: string } {
  return render?.mode === "final" && render.partial === false && !!render.revision && !!render.sha256;
}

function fullFinal(mix: Mix) {
  return [mix.lastRender, mix.lastFinal].find(isFullFinal);
}

async function mixExport(ctx: Ctx, p: ProjectState, mixId: string) {
  const mix = findMix(mixesOf(p), mixId);
  const render = fullFinal(mix);
  const again = new Error(`No current full final for this mix. Run vibe_render_plan { projectId: "${p.id}", mixId: "${mixId}", mode: "final" }.`);
  if (!render || render.versionId !== (p.activeVersionId ?? undefined)) throw again;
  const root = ctx.store.dir(p.id);
  const rel = path.relative(root, render.path);
  const file = await safeJoinReal(root, rel);
  if (!file || !/^(renders|versions[\\/]objects)[\\/][^\\/]+\.mp4$/i.test(rel) || !(await fs.lstat(file).catch(() => null))?.isFile()) throw again;
  const assertCurrent = async (current: ProjectState) => {
    const live = findMix(mixesOf(current), mixId);
    if (fullFinal(live)?.path !== render.path) throw again;
    if ((await planRevision(ctx, current, live, {
      mode: "final", previewHeight: 540, includeProposed: render.includeProposed,
    })).revision !== render.revision) throw again;
  };
  await assertCurrent(p);
  const layout = layoutPathFor(file);
  return {
    video: { videoPath: file, sha256: render.sha256 },
    layout: existsSync(layout) ? layout : undefined, problems: render.problems, assertCurrent,
  };
}

EXPORT_HOOKS.push(async (ctx, p, format, output, job, channels, source, mixId) => {
  if (mixId) return mixExport(ctx, p, mixId);
  const mix = findMix(mixesOf(p));
  const active: StoredVersion | undefined = p.versions.find(v => v.id === p.activeVersionId);
  const saved = active?.renderedPlan;
  // Only automatic reuse of a saved Main render needs to compare the plan's media here.
  // A new plan render checks its own inputs. A saved MP4 is checksummed during staging.
  const comparePlan = format === "mp4" && !source && saved?.mixId === mix.id;
  const exportRevision = async (state: ProjectState) => {
    if (format === "wav_stem") {
      const version = state.versions.find(v => v.id === state.activeVersionId);
      return mediaDigest([version?.videoPath ?? state.sourceVideoPath]);
    }
    const main = findMix(mixesOf(state));
    return comparePlan ? (await planRevision(ctx, state, main)).revision : renderInputs(state, main).digest;
  };
  const revision = await exportRevision(p);
  const assertCurrent = async (current: ProjectState) => {
    if (await exportRevision(current) !== revision) {
      throw new Error("The plan changed during export. Export the current cut again.");
    }
  };
  const kept = mix.plan.edits.some(e => e.status === "kept");
  if (format === "mp4") {
    // Removing the last kept edit still changes a saved main render. A separate mix has no such edit to undo.
    const useActive = (comparePlan && saved.revision === revision) || (!kept && saved?.mixId !== mix.id);
    if (source === "active" || (!source && useActive)) {
      if (active) await assertReadable(active.videoPath);
      const layout = active && saved && !saved.laterEffects ? layoutPathFor(active.videoPath) : undefined;
      return { assertCurrent, problems: saved?.problems, layout: layout && existsSync(layout) ? layout : undefined };
    }
    if (!source) {
      // Older finals have no plan history. Never replace their effects on a guess.
      const hasEffects = saved ? saved.laterEffects || saved.mixId !== mix.id :
        active?.stage === "final" || active?.stage === "motion_draft";
      if (hasEffects) {
        throw new Error(EXPORT_SOURCE_CONFLICT);
      }
    }
  } else if (!PLAN_EXPORTS.has(format) || !kept) return { assertCurrent };
  const work = await workDir(ctx, p.id, "plan-export");
  const log = engineLogger(job, 0, 90);
  try {
    if (format === "mp4") {
      const { res, qa, assertCurrent: checkPlan, checkInputs } = await composePlan(ctx, p, mix, job,
        { mode: "final", previewHeight: 540, channels }, work, output, null);
      return {
        label: qa?.passed ? `Exported MP4 from the edit plan (${res.rendered.length} edits)` : "MP4 saved · Review QA flags",
        warning: qa?.passed ? undefined : qa?.failures?.join("; ") || "Review the picture and sound.",
        qa, loudness: res.loudness, assertCurrent(current) {
          checkPlan(current);
          return checkInputs();
        },
      };
    }
    if (format === "srt" || format === "vtt") {
      const { doc } = planDoc(p, mix);
      await assertReadable(doc.source);
      const res = await runEngine<{ cues: number }>(ctx.paths, "compose", ["captions", await writeDoc(work, doc), "--format", format, "--out", output],
        log, {}, job.signal);
      if (!res.cues) throw new Error("No timed words in this cut. Keep a spoken range or rerun the first cut with transcription.");
      return { label: `Exported ${format.toUpperCase()} on the plan timeline`, assertCurrent };
    }
    const { doc } = planDoc(p, mix, { media: "source" });
    await assertReadable(doc.source);
    const res = await runEngine<{ markers: number; verification?: { ok: boolean; clips: number }; clips: number }>(ctx.paths, "compose",
      ["export", await writeDoc(work, doc), "--format", format, "--out", output, "--source", p.sourceVideoPath], log, {}, job.signal);
    if (format === "fcpxml" && (!res.verification?.ok || !res.verification.clips)) throw new Error("FCPXML timeline check failed.");
    if (!res.clips) throw new Error("The timeline has no clips.");
    return { label: `Exported ${format.toUpperCase()} with ${res.markers} plan markers`, assertCurrent };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
});
