import { promises as fs } from "node:fs";
import path from "node:path";
import { liveJoinDismissals } from "./review-dismiss.js";
import { keptRangeForWord, type CutRange, type ProjectState } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import type { JobContext } from "./jobs.js";
import { exportDeliverable, exportPath, mustGet, stamp, workDir, type Ctx } from "./workflows.js";

/**
 * Checks on a cut that is not rendered yet. Each one works from the recording and the cut ranges,
 * so an AI app can hear and see its edits before it spends a render on them.
 */

export const MAX_HEAR_SEC = 10;

/** Seconds the kept ranges play: the cut clock vibe_map_time reports. */
export function cutClockSeconds(ranges: CutRange[]): number {
  return Number(ranges.reduce((s, r) => s + (r.kept ? r.srcEnd - r.srcStart : 0), 0).toFixed(6));
}

export interface PendingJoin {
  offsetSec: number;
  cutSec: number;
  srcOutSec: number;
  srcInSec: number;
  removedSec: number;
}

export interface PendingClip {
  outputPath: string;
  clock: "pending";
  startSec: number;
  endSec: number;
  durationSec: number;
  cutDurationSec: number;
  joins: PendingJoin[];
  spans: Array<{ offsetSec: number; srcStart: number; srcEnd: number }>;
  cutsPending: boolean;
}

/** A mono WAV of the current cut ranges, read from the recording: no render is needed or made. */
export async function hearPendingCut(ctx: Ctx, id: string, opts: { startSec: number; endSec: number }, signal?: AbortSignal): Promise<PendingClip> {
  const p = await mustGet(ctx, id);
  if (!p.cutRanges.length) throw new Error("This project has no cut yet. Run the first cut first.");
  const total = cutClockSeconds(p.cutRanges);
  const shown = Number(total.toFixed(3));
  if (opts.startSec >= total || opts.endSec > total + 1e-3) throw new Error(`Time is past the end. Use a time between 0 and ${shown} seconds.`);
  if (opts.endSec <= opts.startSec) throw new Error("Choose an end time after the start time.");
  if (opts.endSec - opts.startSec > MAX_HEAR_SEC + 1e-6) throw new Error(`Choose a span of ${MAX_HEAR_SEC} seconds or less.`);
  const out = await exportPath(ctx, id, `audio-clip-pending-${stamp()}.wav`);
  const dir = await workDir(ctx, id, "hear");
  try {
    const rf = path.join(dir, "ranges.json");
    await fs.writeFile(rf, JSON.stringify({ cutRanges: p.cutRanges }));
    const clip = await runEngine<Omit<PendingClip, "cutsPending">>(ctx.paths, "cut_preview", [
      "hear", p.sourceVideoPath, "--ranges", rf, "--start", String(opts.startSec), "--end", String(opts.endSec), "--out", out,
      "--fps", String(p.sourceFps || 0),
      ...(p.config.joinFadeMs !== undefined ? ["--fade-ms", String(p.config.joinFadeMs)] : []),
    ], undefined, {}, signal);
    return { ...clip, cutsPending: Boolean(p.cutsPending) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

type Snapshot = Pick<ProjectState, "words" | "cutRanges" | "takeGroups" | "sourceIdentity">;

async function snapshot(ctx: Ctx, p: ProjectState, id: string | null): Promise<Snapshot> {
  if (!id || !p.versions.some(v => v.id === id)) throw new Error("Choose a saved version from vibe_list_versions.");
  const saved = await ctx.store.readSide<Snapshot | null>(p.id, `versions/${id}.cuts.json`, null);
  if (!saved) throw new Error(`No cut data was saved for ${id}. Choose another version.`);
  return saved;
}

export async function joinStrip(ctx: Ctx, id: string, opts: {
  count?: number; order?: "worst" | "time"; source?: "pending" | "rendered";
}, signal?: AbortSignal) {
  const p = await mustGet(ctx, id);
  const pending = opts.source === "pending" && p.cutsPending;
  const cut = pending || !p.cutsPending ? p : await snapshot(ctx, p, p.activeVersionId);
  if (!cut.cutRanges.length) throw new Error("This project has no cut yet. Run the first cut first.");
  const dir = await workDir(ctx, id, "joins");
  const rf = path.join(dir, "ranges.json");
  try {
    const options = { count: opts.count, order: opts.order, fps: p.sourceFps, fade_ms: p.config.joinFadeMs,
      dismissed: liveJoinDismissals(p, cut.cutRanges) };
    await fs.writeFile(rf, JSON.stringify({ cutRanges: cut.cutRanges, words: cut.words, options }));
    const strip = await runEngine<Record<string, unknown>>(ctx.paths, "cut_preview",
      ["strip", p.sourceVideoPath, "--ranges", rf, "--out", path.join(dir, "joins.jpg")], undefined, {}, signal);
    return { ...strip, clock: pending ? "pending" : "rendered", cutsPending: Boolean(p.cutsPending) };
  } finally {
    await fs.rm(rf, { force: true });
  }
}

interface Phrase { srcStart: number; srcEnd: number; text: string }

/** Sweep both sets of kept intervals. Adjacent splits alone are not edits. */
function changedSpans(before: Snapshot, after: Snapshot) {
  const events = new Map<number, number>();
  for (const [cut, sign] of [[before, 1], [after, -1]] as const) {
    for (const r of cut.cutRanges) {
      if (!r.kept) continue;
      events.set(r.srcStart, (events.get(r.srcStart) ?? 0) + sign);
      events.set(r.srcEnd, (events.get(r.srcEnd) ?? 0) - sign);
    }
  }
  const removed: Phrase[] = [], restored: Phrase[] = [];
  let start = 0, balance = 0;
  for (const [end, change] of [...events].sort(([a], [b]) => a - b)) {
    if (!change) continue;
    if (balance && end - start > 1e-6) {
      (balance > 0 ? removed : restored).push({ srcStart: start, srcEnd: end, text: "" });
    }
    balance += change;
    start = end;
  }
  // Use the transcript's overlap rule: trimming a midpoint can leave the word audible.
  for (const [spans, cut, other] of [[removed, before, after], [restored, after, before]] as const) {
    const kept = cut.cutRanges.filter(r => r.kept);
    const opposite = other.cutRanges.filter(r => r.kept);
    let i = 0;
    for (const word of cut.words) {
      while (spans[i] && word.start >= spans[i].srcEnd) i++;
      if (!spans[i]) break;
      if (word.end <= spans[i].srcStart || !keptRangeForWord(kept, word) || keptRangeForWord(opposite, word)) continue;
      // A word crossing several changed spans belongs to the one that contains most of it.
      let best = spans[i], overlap = 0;
      for (let j = i; j < spans.length && spans[j].srcStart < word.end; j++) {
        const length = Math.min(word.end, spans[j].srcEnd) - Math.max(word.start, spans[j].srcStart);
        if (length > overlap) { best = spans[j]; overlap = length; }
      }
      best.text += (best.text ? " " : "") + word.word;
    }
  }
  return { removed, restored };
}

export async function versionDiff(ctx: Ctx, id: string, opts: { from?: string; to?: string }) {
  const p = await mustGet(ctx, id);
  const active = p.versions.find(v => v.id === p.activeVersionId);
  const to = opts.to ?? (p.cutsPending ? "pending" : active?.id);
  if (!to) throw new Error("Save a cut before comparing versions.");
  const from = opts.from ?? (to === "pending" ? active?.id : p.versions.find(v => v.id === to)?.parentId);
  if (!from) throw new Error("Choose two saved versions or make a pending edit to compare.");
  const before = await snapshot(ctx, p, from);
  const after = to === "pending" && p.cutsPending ? p : await snapshot(ctx, p, to);
  if (before.sourceIdentity && after.sourceIdentity && (before.sourceIdentity.size !== after.sourceIdentity.size ||
      before.sourceIdentity.mtimeMs !== after.sourceIdentity.mtimeMs)) {
    throw new Error("These cuts use different recordings. Choose versions of the same recording.");
  }
  const { removed, restored } = changedSpans(before, after);
  const seconds = (spans: Phrase[]) => Number(spans.reduce((sum, r) => sum + r.srcEnd - r.srcStart, 0).toFixed(6));
  const removedSec = seconds(removed), restoredSec = seconds(restored);
  const choices = (cut: Snapshot) => new Map((cut.takeGroups ?? []).map(g =>
    [g.id, g.rejected ? "all" : g.selectedIndex ?? g.selectedTake ?? null]));
  const old = choices(before), current = choices(after);
  const takes = [...new Set([...old.keys(), ...current.keys()])].map(id =>
    ({ id, from: old.get(id) ?? null, to: current.get(id) ?? null })).filter(g => g.from !== g.to);
  return { from, to, removedSec, restoredSec, removed, restored, takes,
    summary: `${removedSec} s removed, ${restoredSec} s restored, ${takes.length} take choices changed.` };
}

/** Each mix gets the single export's staging, final checks and QA, with one shared cancellation signal. */
export async function exportMixes(ctx: Ctx, id: string, job: JobContext, mixIds: string[],
  opts: { channels?: "mono" | "stereo"; preset?: "review" | "phone" }) {
  const files: { mixId: string; outputPath: string; qaLine: string }[] = [];
  const errors: { mixId: string; error: string }[] = [];
  job.job.result = { files, errors };
  for (const [i, mixId] of mixIds.entries()) {
    job.signal.throwIfAborted();
    const item: JobContext = {
      ...job, job: { ...job.job, result: undefined, exportWarning: undefined },
      progress: (pct, label) => job.progress((i * 100 + pct) / mixIds.length, `${mixId}: ${label ?? "Exporting"}`),
    };
    try {
      const outputPath = await exportDeliverable(ctx, id, item, "mp4", { ...opts, mixId });
      const result = item.job.result as { qa?: { passed: boolean }; qaScope?: string };
      const verdict = !result.qa ? "unavailable" : result.qa.passed ? "passed" : "flagged";
      const scope = result.qaScope === "original" ? " on the original" : "";
      const warning = item.job.exportWarning;
      files.push({ mixId, outputPath, qaLine: `QA ${verdict}${scope}${warning ? ": " + warning : ""}` });
    } catch (err) {
      job.signal.throwIfAborted();
      const error = err instanceof Error ? err.message : String(err);
      errors.push({ mixId, error });
      job.log(`${mixId}: ${error}`);
    }
  }
  if (!files.length) throw new Error(errors.map(e => `${e.mixId}: ${e.error}`).join("\n"));
  if (errors.length) job.job.exportWarning = `${errors.length} of ${mixIds.length} mixes failed. Check the errors in the result.`;
  job.progress(100, `Saved ${files.length} of ${mixIds.length} mixes`);
}
