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

/** What a restart for an update has to ask about first. `checked` is false when the running work could not be checked. */
export type RestartWarning = { jobs: string[]; checked: boolean };

/**
 * Ask the service, not only this window, which jobs are running: any client may have started one.
 * Gives null when the list could not be loaded in time. A failed check is never read as "no jobs".
 */
export async function checkRunningWork(list: () => Promise<JobStatus[]>, timeoutMs = 5000): Promise<string[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs)));
  try {
    const jobs = await Promise.race([list(), late]);
    return Array.isArray(jobs) ? jobs.filter(isActive).map((j) => j.id) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The warning to show before restarting, or null to go ahead. `running` is null when the check failed.
 * `confirmed` is the warning the person last answered with Restart anyway.
 */
export function restartWarning(running: string[] | null, confirmed: RestartWarning | null, busy: boolean): RestartWarning | null {
  if (running === null) return confirmed && !confirmed.checked ? null : { jobs: [], checked: false };
  if (!confirmed && (busy || running.length)) return { jobs: running, checked: true };
  return unconfirmed(running, confirmed?.jobs ?? []).length ? { jobs: running, checked: true } : null;
}

/**
 * Everything the person agreed to with Restart anyway so far: the jobs of `answered` added to those of
 * `previous`. `checked` is false once they agreed to restart although the work could not be checked.
 */
export function acceptWarning(previous: RestartWarning | null, answered: RestartWarning): RestartWarning {
  return {
    jobs: [...new Set([...(previous?.jobs ?? []), ...answered.jobs])],
    checked: (previous?.checked ?? true) && answered.checked,
  };
}

/**
 * What the Studio sends the app to install: the jobs it may interrupt (every job accepted since the person pressed
 * Restart, and the running jobs that passed the warning), and whether it may go ahead when the app cannot check the
 * work itself. An accepted unchecked warning still counts after the Studio's own check succeeds; the app still asks
 * about any job it finds that was not accepted.
 */
export function installRequest(running: string[] | null, accepted: RestartWarning | null): { confirmed: string[]; unchecked: boolean } {
  return {
    confirmed: [...new Set([...(accepted?.jobs ?? []), ...(running ?? [])])],
    unchecked: running === null || accepted?.checked === false,
  };
}

/** A rejected request must leave Cancel available. Acknowledgement still waits for job status. */
export async function requestStop<T>(send: () => Promise<T>, mark: (stopping: boolean) => void) {
  mark(true);
  try {
    return await send();
  } catch (error) {
    mark(false);
    throw error;
  }
}
