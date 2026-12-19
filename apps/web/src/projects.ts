import type { ProjectState } from "@vibe-edit/shared";

type Stamped = Pick<ProjectState, "id" | "updatedAt">;

/** Put one newer project at the front. An older copy never replaces a newer one. */
export function mergeProject<P extends Stamped>(old: P[], p: P): P[] {
  const prev = old.find((x) => x.id === p.id);
  if (prev && prev.updatedAt > p.updatedAt) return old;
  return [p, ...old.filter((x) => x.id !== p.id)];
}

/**
 * Take the server's full list after the live connection was away: newer copies replace older
 * ones in place and projects made meanwhile go first. Nothing the screen already has is dropped.
 */
export function mergeFresh<P extends Stamped>(old: P[], list: P[]): P[] {
  const fresh = new Map(list.map((p) => [p.id, p]));
  const known = new Set(old.map((p) => p.id));
  const added = list.filter((p) => !known.has(p.id));
  let changed = added.length > 0;
  const kept = old.map((p) => {
    const next = fresh.get(p.id);
    if (!next || next.updatedAt <= p.updatedAt) return p;
    changed = true;
    return next;
  });
  return changed ? [...added, ...kept] : old;
}
