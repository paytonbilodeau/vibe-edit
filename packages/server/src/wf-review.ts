import { promises as fs } from "node:fs";
import path from "node:path";
import { liveJoinDismissals } from "./review-dismiss.js";
import type { CutRange, ProjectState } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import { exportPath, mustGet, stamp, workDir, type Ctx } from "./workflows.js";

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
