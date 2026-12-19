import type { CutRange, ProjectState } from "@vibe-edit/shared";

export type Edit = { rangeId: string; kept?: boolean; srcStart?: number; srcEnd?: number };
export type Change = { edits: Edit[] } | { srcStart: number; srcEnd: number; kept: boolean };
type Project = Pick<ProjectState, "cutRanges" | "activeVersionId" | "cutsPending" | "takeGroups">;
/**
 * One edit: how to make it again, and the cut on each side of it. `undo` is only set when the
 * history began on a cut that already had unrendered edits, so it cannot be replayed from a reset.
 */
type Step = { redo: Change; undo?: Change; from: string; to: string };
export type History = {
  signature: string;
  /** The history began on a rendered version, so Reset edits returns to its first state. */
  exact: boolean;
  past: Step[];
  future: Step[];
};
type Request = { route: string; body: object };

export const CUT_CHANGED = "The cut changed elsewhere, so that click was not applied. Check the latest cut, then try again.";
const RESET_HINT = "Use Reset edits to go back to the last render.";
const stepGone = (redo: boolean) => `That step can no longer be ${redo ? "redone" : "undone"} because the cut changed. ${RESET_HINT}`;
const stoppedPartway = (redo: boolean) =>
  `${redo ? "Redo" : "Undo"} stopped partway, so the undo history was cleared. Check the cut list, or use Reset edits to go back to the last render.`;
const NOT_EXACT = "The cut did not come back exactly as it was, so the undo history was cleared. Check the cut list, or use Reset edits to go back to the last render.";

export function signature(p: Project) {
  return JSON.stringify([p.activeVersionId, !!p.cutsPending, p.cutRanges, p.takeGroups]);
}

/** What plays and what is removed, whatever the ranges are called or how they are split. */
export function cutKey(ranges: Pick<CutRange, "srcStart" | "srcEnd" | "kept">[]) {
  const runs: [number, number, boolean][] = [];
  for (const r of [...ranges].sort((a, b) => a.srcStart - b.srcStart)) {
    const last = runs.at(-1);
    if (last && last[2] === r.kept && Math.abs(last[1] - r.srcStart) <= 1e-6) last[1] = r.srcEnd;
    else runs.push([r.srcStart, r.srcEnd, r.kept]);
  }
  return runs.map(([s, e, k]) => `${s.toFixed(6)}-${e.toFixed(6)}-${k ? 1 : 0}`).join("|");
}

/** The edits that take a change back when it cannot be replayed from a reset. */
function inverse(before: Project, after: Project, change: Change): Change {
  const prior = new Map(before.cutRanges.map(r => [r.id, r]));
  if ("edits" in change) {
    const later = new Map(after.cutRanges.map(r => [r.id, r]));
    const edits: Edit[] = [];
    for (const { rangeId, kept, srcStart, srcEnd } of [...change.edits].reverse()) {
      const was = prior.get(rangeId), now = later.get(rangeId);
      if (!was) continue;
      if (kept !== undefined && (!now || now.kept !== was.kept)) edits.push({ rangeId, kept: was.kept });
      if (!now) continue;
      const i = before.cutRanges.indexOf(was);
      // Take an edge back by growing the range that shrank. Shrinking a kept range beside kept
      // footage would open a cut there instead of moving the edge.
      if (srcStart !== undefined && Math.abs(now.srcStart - was.srcStart) > 1e-6) {
        const left = before.cutRanges[i - 1];
        edits.push(now.srcStart < was.srcStart && left && later.has(left.id)
          ? { rangeId: left.id, srcEnd: was.srcStart } : { rangeId, srcStart: was.srcStart });
      }
      if (srcEnd !== undefined && Math.abs(now.srcEnd - was.srcEnd) > 1e-6) {
        const right = before.cutRanges[i + 1];
        edits.push(now.srcEnd > was.srcEnd && right && later.has(right.id)
          ? { rangeId: right.id, srcStart: was.srcEnd } : { rangeId, srcEnd: was.srcEnd });
      }
    }
    return { edits };
  }
  // A split keeps the original id on its first piece. Grow that piece back over the others, each
  // matched to the range it came from by time.
  const now = new Set(after.cutRanges.map(r => r.id));
  const edits: Edit[] = [];
  const heads = new Map<string, string>();
  for (const part of [...after.cutRanges].sort((a, b) => a.srcStart - b.srcStart)) {
    const existing = prior.get(part.id);
    if (existing) {
      heads.set(existing.id, part.id);
      if (existing.kept !== part.kept) edits.push({ rangeId: part.id, kept: existing.kept });
      continue;
    }
    const middle = (part.srcStart + part.srcEnd) / 2;
    const origin = before.cutRanges.find(r => r.srcStart <= middle && middle < r.srcEnd);
    if (!origin) continue;
    const head = heads.get(origin.id) ?? (now.has(origin.id) ? origin.id : undefined);
    if (head) {
      edits.push({ rangeId: head, srcEnd: part.srcEnd });
    } else {
      // The original id is gone. This piece stands in for it.
      heads.set(origin.id, part.id);
      if (origin.kept !== part.kept) edits.push({ rangeId: part.id, kept: origin.kept });
    }
  }
  return { edits };
}

export function rememberEdit(history: History | undefined, before: Project, after: Project, change: Change): History {
  const known = history?.signature === signature(before) ? history : undefined;
  // Only a history that starts on a rendered version owns the base that Reset edits restores.
  const exact = known ? known.exact : !before.cutsPending;
  const step: Step = { redo: change, from: cutKey(before.cutRanges), to: cutKey(after.cutRanges) };
  if (!exact) step.undo = inverse(before, after, change);
  return {
    signature: signature(after),
    exact,
    // A replay needs every step. Inverse steps stand alone, so the oldest can go.
    past: [...(exact ? known?.past ?? [] : (known?.past ?? []).slice(-99)), step],
    future: [],
  };
}

export function moveHistory(history: History, after: Project, redo: boolean): History {
  const { past, future } = history;
  return {
    signature: signature(after),
    exact: history.exact,
    past: redo ? [...past, future.at(-1)!] : past.slice(0, -1),
    future: redo ? future.slice(0, -1) : [...future, past.at(-1)!],
  };
}

export function cutRequest(change: Change): Request {
  return { route: "edits" in change ? "cuts/batch" : "cuts/span", body: change };
}

/**
 * The requests that undo the newest step. From a rendered version: reset, then make the earlier
 * edits again, which brings back every label, take link and id. Otherwise: the step's own inverse.
 */
export function undoRequests(history: History): Request[] {
  if (!history.exact) {
    const undo = history.past.at(-1)?.undo;
    return undo && (!("edits" in undo) || undo.edits.length) ? [cutRequest(undo)] : [];
  }
  const out: Request[] = [{ route: "reset-cuts", body: {} }];
  for (const { redo } of history.past.slice(0, -1)) {
    const last = out.at(-1)!;
    // Edits to whole ranges run in order inside one request.
    if ("edits" in redo && last.route === "cuts/batch") last.body = { edits: [...(last.body as { edits: Edit[] }).edits, ...redo.edits] };
    else out.push(cutRequest(redo));
  }
  return out;
}

export interface CutClient<P extends Project> {
  /** The project as the server has it now. */
  load(): Promise<P>;
  /** Send one cut request. A failure carries the HTTP status as `status`. */
  send(route: string, body: object): Promise<{ project: P; unchanged?: boolean }>;
}

/** What an edit, undo or redo left behind: the project, the history to keep, and a line for the creator. */
export type Outcome<P> = { project: P; history?: History; message?: string };

/**
 * Make one cut edit, or undo or redo one. The server's copy is checked first, so a change made by
 * an AI client or the command line is never overwritten from a stale screen.
 */
export async function applyEdit<P extends Project>(
  client: CutClient<P>,
  local: P,
  history: History | undefined,
  change: Change | "undo" | "redo",
): Promise<Outcome<P>> {
  const live = await client.load();
  if (signature(live) !== signature(local)) return { project: live, message: CUT_CHANGED };
  const known = history?.signature === signature(local) ? history : undefined;
  if (typeof change !== "string") {
    const { route, body } = cutRequest(change);
    const { project, unchanged } = await client.send(route, body);
    return { project, history: unchanged ? known : rememberEdit(known, local, project, change) };
  }
  const redo = change === "redo";
  const step = redo ? known?.future.at(-1) : known?.past.at(-1);
  if (!known || !step) return { project: live, history: known };
  let project = live;
  let sent = 0;
  try {
    for (const { route, body } of redo ? [cutRequest(step.redo)] : undoRequests(known)) {
      project = (await client.send(route, body)).project;
      sent++;
    }
  } catch (e) {
    // Before the first request lands nothing has changed: a running job, or the service is away.
    // A 400 or 404 means the step names a range or a span the cut no longer has.
    if (!sent && ![400, 404].includes((e as { status?: number }).status ?? 0)) throw e;
    return { project: await client.load().catch(() => project), message: sent ? stoppedPartway(redo) : stepGone(redo) };
  }
  if (cutKey(project.cutRanges) !== (redo ? step.to : step.from)) return { project, message: NOT_EXACT };
  return { project, history: moveHistory(known, project, redo) };
}
