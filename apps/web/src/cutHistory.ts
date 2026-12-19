import type { CutRange, ProjectState } from "@vibe-edit/shared";

export type Edit = { rangeId: string; kept?: boolean; srcStart?: number; srcEnd?: number };
export type Change = { edits: Edit[] } | { srcStart: number; srcEnd: number; kept: boolean };
type Action = Change | "reset";
type Step = { undo: Action; redo: Change };
type Project = Pick<ProjectState, "cutRanges" | "activeVersionId" | "cutsPending" | "takeGroups">;
export type History = { signature: string; past: Step[]; future: Step[] };

export function signature(p: Project) {
  return JSON.stringify([p.activeVersionId, !!p.cutsPending, p.cutRanges, p.takeGroups]);
}

function inverse(before: Project, after: Project, change: Change): Action {
  // Only the first change on a clean version owns the saved base (including the lock).
  if (!before.cutsPending) return "reset";
  const prior = new Map(before.cutRanges.map(r => [r.id, r]));
  if ("edits" in change) {
    return { edits: change.edits.map(({ rangeId, kept, srcStart, srcEnd }) => {
      const range = prior.get(rangeId)!;
      const edit: Edit = { rangeId };
      if (kept !== undefined) edit.kept = range.kept;
      if (srcStart !== undefined) edit.srcStart = range.srcStart;
      if (srcEnd !== undefined) edit.srcEnd = range.srcEnd;
      return edit;
    }) };
  }
  // A split keeps the original id on its first piece. Extend it over each new neighbour in order.
  const edits: Edit[] = [];
  let original: CutRange | undefined;
  for (const part of after.cutRanges) {
    const existing = prior.get(part.id);
    if (existing) {
      original = existing;
      if (existing.kept !== part.kept) edits.push({ rangeId: part.id, kept: existing.kept });
    } else if (original && part.srcEnd <= original.srcEnd + 1e-6) {
      edits.push({ rangeId: original.id, srcEnd: part.srcEnd });
    }
  }
  return { edits };
}

export function rememberEdit(history: History | undefined, before: Project, after: Project, change: Change): History {
  const past = history?.signature === signature(before) ? history.past : [];
  return {
    signature: signature(after),
    past: [...past.slice(-99), { undo: inverse(before, after, change), redo: change }],
    future: [],
  };
}

export function moveHistory(history: History, after: Project, redo: boolean): History {
  const { past, future } = history;
  return {
    signature: signature(after),
    past: redo ? [...past, future.at(-1)!] : past.slice(0, -1),
    future: redo ? future.slice(0, -1) : [...future, past.at(-1)!],
  };
}

export function cutRequest(action: Action) {
  if (action === "reset") return { route: "reset-cuts", body: {} };
  return { route: "edits" in action ? "cuts/batch" : "cuts/span", body: action };
}
