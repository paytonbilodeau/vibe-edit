import { promises as fs } from "node:fs";
import path from "node:path";
import type { CutRange, ProjectState } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import { cutChange, frameTime, SLIVER_SEC, sliversNear, type EdgeWindow } from "./cut-span.js";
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

/** What the edges really are, in one or two plain sentences. Says nothing it did not measure. */
export function edgeSentence(placed: PlacedEdge[], applied: { srcStart: number; srcEnd: number }): string {
  if (!placed.length) return "";
  if (placed.some((e) => !e.measured)) return "";
  const names = ["start", "end"];
  const at = [applied.srcStart, applied.srcEnd];
  const parts: string[] = [];
  const loud: string[] = [];
  placed.forEach((e, k) => {
    if (Math.abs(e.t - at[k]) > 0.001) {
      parts.push(`The ${names[k]} edge moved to ${sec(at[k])} to take a piece under one frame with it.`);
      return;
    }
    if (!e.quiet && e.levelDbfs !== undefined && e.speechDbfs !== undefined) {
      loud.push(`the ${names[k]} edge at ${sec(e.t)} is in sound (${Math.round(e.speechDbfs - e.levelDbfs)} dB under the speech near it)`);
    }
  });
  const quiet = placed.filter((e, k) => e.quiet && Math.abs(e.t - at[k]) <= 0.001);
  if (!loud.length && quiet.length === placed.length) {
    const under = quiet.map((e) => Math.round((e.speechDbfs ?? 0) - (e.levelDbfs ?? 0)));
    parts.unshift(`Both edges sit on the quietest frame between the words (${under.join(" and ")} dB under the speech near them).`);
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
  extra: { placed?: PlacedEdge[]; note?: string; text?: string; sliversMerged?: Array<{ srcStart: number; srcEnd: number }> } = {},
) {
  const fps = after.sourceFps;
  const s = frameTime(applied.srcStart, fps);
  const e = frameTime(applied.srcEnd, fps);
  const change = cutChange(before.cutRanges, after.cutRanges, fps);
  const what = extra.text ? `"${extra.text.length > 80 ? `${extra.text.slice(0, 77)}...` : extra.text}"` : "the span";
  const lines = [`${applied.kept ? "Kept" : "Cut"} ${what} from ${s.sec.toFixed(6)} to ${e.sec.toFixed(6)} s.`];
  const edges = extra.placed ? edgeSentence(extra.placed, applied) : "";
  if (edges) lines.push(edges);
  if (extra.note) lines.push(extra.note);
  if (extra.sliversMerged?.length) {
    lines.push(`Also cut ${extra.sliversMerged.length} kept piece(s) under ${Math.round(SLIVER_SEC * 1000)} ms left between cuts: ${extra.sliversMerged.map((x) => `${x.srcStart.toFixed(3)}-${x.srcEnd.toFixed(3)} s`).join(", ")}.`);
  }
  const review = [
    ...(extra.placed ?? [])
      .map((p, k) => ({ p, at: k ? applied.srcEnd : applied.srcStart }))
      .filter(({ p, at }) => p.measured && p.quiet === false && Math.abs(p.t - at) <= 0.001)
      .map(({ p }) => ({
        srcSec: Number(p.t.toFixed(3)),
        kind: "edge_in_sound",
        severity: "fix",
        message: `The join at ${sec(p.t)} falls in sound. Move it into the quiet between the words.`,
      })),
    ...sliversNear(after.cutRanges, applied.srcStart, applied.srcEnd),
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
