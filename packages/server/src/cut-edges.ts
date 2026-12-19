import { promises as fs } from "node:fs";
import path from "node:path";
import { existsSync } from "node:fs";
import { keptRangeForWord, type CutRange, type ProjectState, type WordTiming } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import { applySpanWithBounds, cutChange, frameTime, SLIVER_SEC, sliversNear, wordEdgeWindowsPastMiddle, type EdgeWindow } from "./cut-span.js";
import { workDir, type Ctx } from "./workflows.js";

/** A cut edge after measuring: the frame it sits on and how loud the sound is there. */
export interface PlacedEdge {
  t: number;
  /** False when the sound could not be measured and the edge sits at the middle of the label gap. */
  measured: boolean;
  quiet?: boolean;
  levelDbfs?: number;
  barDbfs?: number;
  speechDbfs?: number;
  /** The word labels were off, so the edge moved just outside them to the quiet the sound shows. */
  bySound?: boolean;
}

/**
 * Put each edge on the quietest frame of its window, measured in the source sound. When the sound
 * cannot be read, each edge stays at its given time (mode keep) or the middle of the gap, and the
 * note says so.
 */
export async function placeQuietEdges(ctx: Ctx, p: ProjectState, edges: EdgeWindow[]): Promise<{ edges: PlacedEdge[]; note?: string }> {
  const fallback = (why: string) => ({
    edges: edges.map((e) => ({ t: e.mode === "keep" ? e.t : e.center, measured: false })),
    note: `The sound at the edges was not measured (${why}), so they sit in the middle of the gaps between the word labels. Check them with vibe_audit_joins.`,
  });
  if (!edges.length) return { edges: [] };
  if (!p.sourceVideoPath) return fallback("no source file");
  let dir: string | undefined;
  try {
    dir = await workDir(ctx, p.id, "edges");
    const file = path.join(dir, "edges.json");
    await fs.writeFile(file, JSON.stringify(edges));
    const res = await runEngine<{ edges: Array<Omit<PlacedEdge, "measured">> }>(ctx.paths, "cut_engine", [
      "quiet-edges", p.sourceVideoPath, "--edges", file, "--fps", String(p.sourceFps ?? 0),
    ]);
    if (!Array.isArray(res?.edges) || res.edges.length !== edges.length) return fallback("the engine gave no answer");
    return { edges: res.edges.map((e) => ({ ...e, measured: true })) };
  } catch (e) {
    const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
    return fallback(msg.slice(0, 160));
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const sec = (t: number) => `${t.toFixed(3)} s`;

/**
 * What the edges really are, in one or two plain sentences. Says nothing it did not measure, and
 * nothing about an edge with no kept footage beside it (`live` false), which makes no join.
 */
export function edgeSentence(placed: PlacedEdge[], applied: { srcStart: number; srcEnd: number }, live: readonly boolean[] = []): string {
  const shown = placed.map((e, k) => ({ e, k })).filter(({ k }) => live[k] !== false);
  if (!shown.length) return "";
  if (shown.some(({ e }) => !e.measured)) return "";
  const names = ["start", "end"];
  const at = [applied.srcStart, applied.srcEnd];
  const parts: string[] = [];
  const loud: string[] = [];
  shown.forEach(({ e, k }) => {
    if (Math.abs(e.t - at[k]) > 0.001) {
      parts.push(`The ${names[k]} edge moved to ${sec(at[k])} to take a piece under one frame with it.`);
      return;
    }
    if (!e.quiet && e.levelDbfs !== undefined && e.speechDbfs !== undefined) {
      loud.push(`the ${names[k]} edge at ${sec(e.t)} is in sound (${Math.round(e.speechDbfs - e.levelDbfs)} dB under the speech near it)`);
    }
  });
  shown.forEach(({ e, k }) => {
    if (e.bySound && Math.abs(e.t - at[k]) <= 0.001) {
      parts.push(`The word labels were off at the ${names[k]} edge, so it went to the quiet the sound shows at ${sec(e.t)}.`);
    }
  });
  const quiet = shown.filter(({ e, k }) => e.quiet && Math.abs(e.t - at[k]) <= 0.001);
  if (!loud.length && quiet.length === shown.length) {
    const under = quiet.map(({ e }) => Math.round((e.speechDbfs ?? 0) - (e.levelDbfs ?? 0)));
    parts.unshift(shown.length === 1
      ? `The ${names[shown[0].k]} edge sits on the quietest frame between the words (${under[0]} dB under the speech near it).`
      : `Both edges sit on the quietest frame between the words (${under.join(" and ")} dB under the speech near them).`);
  } else if (loud.length) {
    parts.unshift(`No quiet frame was found there: ${loud.join("; ")}. Check it with vibe_audit_joins, or move the edge with vibe_cut_span.`);
  }
  return parts.join(" ");
}

/**
 * The short reply for a cut edit: what changed, the new length, problems near the edit and what to
 * do next. The whole project stays available from vibe_get_project.
 */
export function cutSummary(
  before: ProjectState,
  after: ProjectState,
  applied: { srcStart: number; srcEnd: number; kept: boolean },
  extra: {
    placed?: PlacedEdge[]; note?: string; text?: string; sliversMerged?: Array<{ srcStart: number; srcEnd: number }>;
    silent?: SilentPieces;
    /** The edges the cut really has once it joins the ranges around it (see measureEdgesAfterMerge). */
    edges?: [number, number];
    /** False for an edge with no kept footage beside it: it makes no join, so it is not judged. */
    live?: [boolean, boolean];
    /** Words the cut was asked to remove that still count as kept (see wordsLeftByCut). */
    stillKept?: WordTiming[];
  } = {},
) {
  const fps = after.sourceFps;
  const s = frameTime(applied.srcStart, fps);
  const e = frameTime(applied.srcEnd, fps);
  const change = cutChange(before.cutRanges, after.cutRanges, fps);
  const what = extra.text ? `"${extra.text.length > 80 ? `${extra.text.slice(0, 77)}...` : extra.text}"` : "the span";
  const lines = [`${applied.kept ? "Kept" : "Cut"} ${what} from ${s.sec.toFixed(6)} to ${e.sec.toFixed(6)} s.`];
  const runs = keptRuns(after.cutRanges);
  const stillKept = (extra.stillKept ?? []).map((w) => {
    const run = keptRangeForWord(runs, w);
    const a = Math.max(w.start, run?.srcStart ?? w.start);
    const b = Math.min(w.end, run?.srcEnd ?? w.end);
    return {
      srcSec: Number(a.toFixed(3)),
      kind: "word_still_kept",
      severity: "fix",
      message: `"${w.word}" may still be heard: ${Math.round((b - a) * 1000)} ms of its label (${sec(a)} to ${sec(b)}) is still in the kept footage, ` +
        "and captions show it there. Listen there, then cut it by time with vibe_cut_span, or fix its times with vibe_fix_transcript if its sound is gone.",
    };
  });
  lines.push(...stillKept.map((x) => x.message));
  const at = extra.edges ?? [applied.srcStart, applied.srcEnd];
  const live = extra.live ?? [true, true];
  const edges = extra.placed ? edgeSentence(extra.placed, { srcStart: at[0], srcEnd: at[1] }, live) : "";
  if (edges) lines.push(edges);
  if (extra.note) lines.push(extra.note);
  if (extra.sliversMerged?.length) {
    lines.push(`Also cut ${extra.sliversMerged.length} kept piece(s) under ${Math.round(SLIVER_SEC * 1000)} ms left between cuts: ${extra.sliversMerged.map((x) => `${x.srcStart.toFixed(3)}-${x.srcEnd.toFixed(3)} s`).join(", ")}.`);
  }
  if (extra.silent?.merged.length) {
    lines.push(`Also cut ${extra.silent.merged.length} kept piece(s) with no voice and no words left between cuts: ${extra.silent.merged.map((x) => `${x.srcStart.toFixed(3)}-${x.srcEnd.toFixed(3)} s`).join(", ")}.`);
  }
  const review = [
    ...(extra.placed ?? [])
      .map((p, k) => ({ p, at: at[k], live: live[k] }))
      .filter(({ p, at, live }) => live && p.measured && p.quiet === false && Math.abs(p.t - at) <= 0.001)
      .map(({ p }) => ({
        srcSec: Number(p.t.toFixed(3)),
        kind: "edge_in_sound",
        severity: "fix",
        message: `The join at ${sec(p.t)} falls in sound. Move it into the quiet between the words.`,
      })),
    ...stillKept,
    ...sliversNear(after.cutRanges, applied.srcStart, applied.srcEnd),
    ...(extra.silent?.review ?? []),
  ];
  const nextStep = pendingNextStep(after);
  return {
    span: {
      srcStart: s.sec,
      srcEnd: e.sec,
      ...(s.frame !== undefined && e.frame !== undefined ? { startFrame: s.frame, endFrame: e.frame } : {}),
      kept: applied.kept,
    },
    message: lines.join(" "),
    ...change,
    ...(extra.sliversMerged?.length ? { sliversMerged: extra.sliversMerged } : {}),
    ...(extra.silent?.merged.length ? { silentMerged: extra.silent.merged } : {}),
    review,
    nextStep,
  };
}


/** What to do after a pending cut edit: render it, and lock again when a locked master exists. */
export function pendingNextStep(after: ProjectState): string {
  return after.versions.some((v) => v.stage === "locked_master")
    ? "Render with vibe_apply_cut_feedback, then run vibe_lock_cut_and_master again: the final uses the locked master, which no longer matches this cut."
    : "Render with vibe_apply_cut_feedback when the edits are done, or check the whole cut first with vibe_review_cut.";
}

/** Review items and the next step for an edit that changed several spans (tighten, fit). */
export function changeReview(after: ProjectState, changed: Array<{ srcStart: number; srcEnd: number }>) {
  const review = changed.length
    ? sliversNear(after.cutRanges, Math.min(...changed.map((c) => c.srcStart)), Math.max(...changed.map((c) => c.srcEnd)))
    : [];
  return { review, nextStep: pendingNextStep(after) };
}

/** Source bounds of a cut. */
export function cutBounds(ranges: CutRange[]): { lo: number; hi: number } {
  const list = [...ranges].sort((a, b) => a.srcStart - b.srcStart);
  return { lo: list[0]?.srcStart ?? 0, hi: list[list.length - 1]?.srcEnd ?? 0 };
}

/** Kept pieces this long or shorter, left between two cuts, are checked for voice. Longer ones are not. */
export const SILENT_PIECE_MAX_SEC = 1.0;

type Span = { srcStart: number; srcEnd: number };
export interface SilentPieces {
  /** Pieces with no voice and no word label: cut with the edit. */
  merged: Span[];
  /** Pieces with no voice that still hold word labels: a person should decide. */
  review: Array<{ srcSec: number; kind: "silent_piece"; severity: "fix"; message: string }>;
}
export const NO_SILENT_PIECES: SilentPieces = { merged: [], review: [] };

/** Kept runs (touching kept ranges joined), each marked when a removed range lies before or after it. */
function keptRuns(ranges: CutRange[]): Array<Span & { before: boolean; after: boolean }> {
  const list = [...ranges].sort((a, b) => a.srcStart - b.srcStart);
  const runs: Array<Span & { before: boolean; after: boolean }> = [];
  for (let i = 0; i < list.length; i++) {
    if (!list[i].kept) continue;
    let j = i;
    while (j + 1 < list.length && list[j + 1].kept && Math.abs(list[j + 1].srcStart - list[j].srcEnd) <= 1e-4) j++;
    runs.push({ srcStart: list[i].srcStart, srcEnd: list[j].srcEnd, before: i > 0, after: j < list.length - 1 });
    i = j;
  }
  return runs;
}

/** The kept runs next to a cut span that sit between two cuts and are short enough to check. */
export function piecesBesideCut(ranges: CutRange[], cut: Span): Span[] {
  return keptRuns(ranges).filter((r) => r.before && r.after && r.srcEnd - r.srcStart <= SILENT_PIECE_MAX_SEC + 1e-6
    && (Math.abs(r.srcEnd - cut.srcStart) <= 1e-3 || Math.abs(r.srcStart - cut.srcEnd) <= 1e-3))
    .map(({ srcStart, srcEnd }) => ({ srcStart, srcEnd }));
}

/**
 * The words from a to b that still count as kept after a cut, on its real frame edges. "middle":
 * the word's middle is in kept footage. "heard": the rule the captions use (keptRangeForWord), which
 * also counts a word when at least MIN_WORD_OVERLAP_SEC of it stays.
 */
export function wordsLeftByCut(ranges: CutRange[], words: WordTiming[], a: number, b: number, rule: "middle" | "heard"): WordTiming[] {
  const runs = keptRuns(ranges);
  return words.slice(a, b + 1).filter((w) => {
    if (!w.word.trim()) return false;
    const m = (w.start + w.end) / 2;
    return rule === "middle" ? runs.some((r) => r.srcStart <= m && m < r.srcEnd) : !!keptRangeForWord(runs, w);
  });
}

/** wordsLeftByCut "middle" for a word cut not yet saved, applied on whole frames as the save will. */
export function middlesLeftByCut(p: ProjectState, a: number, b: number, edges: [number, number]): WordTiming[] {
  try {
    const dry = applySpanWithBounds(p.cutRanges, { srcStart: edges[0], srcEnd: edges[1], kept: false }, p.words, { fps: p.sourceFps });
    return wordsLeftByCut(dry.ranges, p.words, a, b, "middle");
  } catch {
    return [];
  }
}

/**
 * On whole frames a cut must take the middle of every word it names. When the quietest pair of edges
 * leaves one in, measure again past those middles: an edge in sound that removes the word is listed
 * as edge_in_sound, which beats a quiet edge that removes only the pause. Every word cut handed in
 * shares one extra measurement, so a single cut and a batch decide alike. `moved` marks the cuts
 * whose edges were replaced; the others keep the pair they came with.
 */
export async function placeEdgesPastMiddles(
  ctx: Ctx,
  p: ProjectState,
  bounds: { lo: number; hi: number },
  cuts: Array<{ startWord: number; endWord: number; edges: [PlacedEdge, PlacedEdge] }>,
): Promise<{ edges: Array<[PlacedEdge, PlacedEdge]>; moved: boolean[]; note?: string }> {
  const edges = cuts.map((c) => c.edges);
  const moved = cuts.map(() => false);
  const retry: Array<{ k: number; at: number }> = [];
  const windows: EdgeWindow[] = [];
  cuts.forEach((c, k) => {
    if (!middlesLeftByCut(p, c.startWord, c.endWord, [c.edges[0].t, c.edges[1].t]).length) return;
    const strict = wordEdgeWindowsPastMiddle(p.words, c.startWord, c.endWord, bounds);
    if (!strict) return;
    retry.push({ k, at: windows.length });
    windows.push(...strict);
  });
  if (!retry.length) return { edges, moved };
  const again = await placeQuietEdges(ctx, p, windows);
  for (const { k, at } of retry) {
    const pair: [PlacedEdge, PlacedEdge] = [again.edges[at], again.edges[at + 1]];
    if (middlesLeftByCut(p, cuts[k].startWord, cuts[k].endWord, [pair[0].t, pair[1].t]).length) continue;
    edges[k] = pair;
    moved[k] = true;
  }
  return { edges, moved, note: moved.some(Boolean) ? again.note : undefined };
}

/**
 * The words a kept piece plays after the cut, by the rule the captions use: the kept run holding a
 * word's middle, else the one keeping the most of it when that is at least 80 ms. A word whose
 * middle went with the cut can still be heard in the piece.
 */
function wordsIn(words: WordTiming[], after: CutRange[], s: Span): WordTiming[] {
  const runs = keptRuns(after);
  return words.filter((w) => {
    if (!w.word.trim()) return false;
    const run = keptRangeForWord(runs, w);
    return !!run && Math.abs(run.srcStart - s.srcStart) <= 1e-4 && Math.abs(run.srcEnd - s.srcEnd) <= 1e-4;
  });
}

/**
 * After a cut, measure the voice in the kept pieces it leaves between two cuts. A piece with no
 * voice and no words is merged into the cut; one with no voice that still holds word labels (the
 * labels were off and the words' sound went with the cut) becomes a fix item. Says nothing when
 * the sound cannot be read.
 */
export async function silentPieces(ctx: Ctx, p: ProjectState, after: CutRange[], cut: Span): Promise<SilentPieces> {
  const pieces = piecesBesideCut(after, cut);
  if (!pieces.length || !p.sourceVideoPath || !existsSync(p.sourceVideoPath)) return NO_SILENT_PIECES;
  let dir: string | undefined;
  try {
    dir = await workDir(ctx, p.id, "voice");
    const file = path.join(dir, "spans.json");
    await fs.writeFile(file, JSON.stringify(pieces));
    const res = await runEngine<{ reliable: boolean; minVoicedSec: number; spans: Array<Span & { voicedSec: number; nextVoiceSec: number | null }> }>(
      ctx.paths, "captions", ["voiced", p.sourceVideoPath, "--spans", file, "--cache", path.join(ctx.store.dir(p.id), "work", "sound-levels")]);
    if (!res?.reliable || !Array.isArray(res.spans)) return NO_SILENT_PIECES;
    const out: SilentPieces = { merged: [], review: [] };
    for (const s of res.spans) {
      if (s.voicedSec >= Math.min(res.minVoicedSec, (s.srcEnd - s.srcStart) / 2)) continue;
      const labels = wordsIn(p.words ?? [], after, s);
      if (!labels.length) {
        out.merged.push({ srcStart: s.srcStart, srcEnd: s.srcEnd });
        continue;
      }
      const text = labels.map((w) => w.word).join(" ");
      const where = s.nextVoiceSec !== null && s.nextVoiceSec <= cut.srcEnd && s.srcEnd <= cut.srcStart + 1e-3
        ? ` The voice starts at ${sec(s.nextVoiceSec)}, inside the cut, so the labels were off.` : "";
      out.review.push({
        srcSec: Number(s.srcStart.toFixed(3)),
        kind: "silent_piece",
        severity: "fix",
        message: `The kept piece from ${sec(s.srcStart)} to ${sec(s.srcEnd)} holds "${text}" but no voice.${where} ` +
          `Cut it (vibe_cut_span ${s.srcStart.toFixed(6)} to ${s.srcEnd.toFixed(6)}) or keep the words back.`,
      });
    }
    return out;
  } catch {
    return NO_SILENT_PIECES;
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Cut the silent pieces that are still kept exactly as measured. */
export function cutSilentPieces(ranges: CutRange[], silent: SilentPieces, words: WordTiming[], fps?: number): { ranges: CutRange[]; merged: Span[] } {
  let out = ranges;
  const merged: Span[] = [];
  for (const m of silent.merged) {
    const still = keptRuns(out).some((r) => Math.abs(r.srcStart - m.srcStart) <= 1e-4 && Math.abs(r.srcEnd - m.srcEnd) <= 1e-4);
    if (!still) continue;
    try {
      out = applySpanWithBounds(out, { ...m, kept: false }, words, { fps }).ranges;
      merged.push(m);
    } catch {
      /* A piece under one frame stays; the sliver check reports it. */
    }
  }
  return { ranges: out, merged };
}

/** silentPieces for a planned word or span cut, measured before it is saved. */
export async function silentPiecesFor(ctx: Ctx, p: ProjectState, span: Span & { kept: boolean }): Promise<SilentPieces> {
  if (span.kept) return NO_SILENT_PIECES;
  try {
    const dry = applySpanWithBounds(p.cutRanges, span, p.words, { fps: p.sourceFps });
    return await silentPieces(ctx, p, dry.ranges, { srcStart: dry.srcStart, srcEnd: dry.srcEnd });
  } catch {
    return NO_SILENT_PIECES;
  }
}

/**
 * The edges a cut really has: a span that starts or ends inside a region already cut (or kept)
 * joins it, so that region's edge is the one a viewer hears.
 */
export function edgesAfterMerge(ranges: CutRange[], applied: Span & { kept: boolean }): [number, number] {
  const list = [...ranges].sort((a, b) => a.srcStart - b.srcStart);
  let lo = applied.srcStart;
  let hi = applied.srcEnd;
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (r.kept === applied.kept && r.srcStart < lo - 1e-4 && r.srcEnd >= lo - 1e-4) lo = r.srcStart;
  }
  for (const r of list) {
    if (r.kept === applied.kept && r.srcEnd > hi + 1e-4 && r.srcStart <= hi + 1e-4) hi = r.srcEnd;
  }
  return [lo, hi];
}

/**
 * Which edges of a cut have kept footage beside them. A cut that reaches the start or the end of
 * the recording, or of the cut, has kept footage on one side only: its other edge makes no join.
 * A keep joins the kept run around it, so its edges are that run's ends: each is a join only when
 * kept footage plays before (or after) it with a cut in between.
 */
export function edgesBorderKept(ranges: CutRange[], edges: [number, number], kept: boolean): [boolean, boolean] {
  const keptRanges = ranges.filter((r) => r.kept);
  if (kept) {
    return [keptRanges.some((r) => r.srcEnd < edges[0] - 1e-4), keptRanges.some((r) => r.srcStart > edges[1] + 1e-4)];
  }
  return [
    keptRanges.some((r) => Math.abs(r.srcEnd - edges[0]) <= 1e-4),
    keptRanges.some((r) => Math.abs(r.srcStart - edges[1]) <= 1e-4),
  ];
}

/**
 * Measure the edges that exist after the merge in place of span edges that fell inside a region
 * already cut (or kept), so the reply warns about real joins only. An edge with no kept footage
 * beside it is neither measured nor judged (`live` false).
 */
export async function measureEdgesAfterMerge(ctx: Ctx, after: ProjectState, applied: Span & { kept: boolean },
                                             placed?: PlacedEdge[]): Promise<{ placed?: PlacedEdge[]; edges: [number, number]; live: [boolean, boolean] }> {
  const edges = edgesAfterMerge(after.cutRanges, applied);
  const live = edgesBorderKept(after.cutRanges, edges, applied.kept);
  const own = [applied.srcStart, applied.srcEnd];
  const moved = [0, 1].filter((k) => live[k] && Math.abs(edges[k] - own[k]) > 1e-3);
  if (!placed || !moved.length) return { placed, edges, live };
  const res = await placeQuietEdges(ctx, after, moved.map((k) => ({
    t: edges[k], lo: edges[k], hi: edges[k], center: edges[k], round: "nearest" as const, mode: "keep" as const,
  })));
  const next = [...placed];
  moved.forEach((k, n) => { next[k] = { ...res.edges[n], t: edges[k] }; });
  return { placed: next, edges, live };
}
