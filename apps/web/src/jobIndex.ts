import type { JobStatus } from "@vibe-edit/shared";

const KEEP = 100;
const isActive = (j?: JobStatus) => j?.status === "running" || j?.status === "queued";

/**
 * Every job this Studio has heard about, by job id, so two jobs on one project are both known.
 * A late poll cannot bring a finished job back or move a job back to an earlier step.
 */
export function indexJob(all: Record<string, JobStatus>, j: JobStatus): Record<string, JobStatus> {
  const prev = all[j.id];
  if (prev && !isActive(prev) && isActive(j)) return all;
  if (prev && isActive(prev) && isActive(j) && j.progressPct < prev.progressPct) return all;
  const next = { ...all, [j.id]: j };
  const ids = Object.keys(next);
  for (const id of ids.slice(0, Math.max(0, ids.length - KEEP))) if (!isActive(next[id])) delete next[id];
  return next;
}

export const activeJobs = (all: Record<string, JobStatus>) => Object.values(all).filter(isActive);

/** Running work the person has not yet agreed to interrupt. */
export function unconfirmed(running: readonly string[], confirmed: readonly string[]): string[] {
  return running.filter((id) => !confirmed.includes(id));
}
