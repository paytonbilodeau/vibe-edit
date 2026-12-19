import { NotFoundError } from "./errors.js";
import type { ProjectState } from "@vibe-edit/shared";

interface Times {
  startSec?: number;
  endSec?: number;
  atSec?: number;
  refAtSec?: number;
  focusSec?: number;
}

export function checkTimes(times: Times, duration: number) {
  for (const key of ["atSec", "refAtSec", "focusSec", "startSec", "endSec"] as const) {
    const value = times[key];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a nonnegative number of seconds.`);
    if (value > duration) throw new Error(`${key} is past the end of the media (${duration.toFixed(3)}s).`);
  }
  if (times.endSec !== undefined && times.endSec <= (times.startSec ?? 0))
    throw new Error("endSec must be later than startSec.");
}

export function checkProjectTimes(p: ProjectState, opts: Times & { versionId?: string }) {
  const id = opts.versionId ?? p.activeVersionId;
  const version = p.versions.find(v => v.id === id);
  if (id && id !== "source" && !version) throw new NotFoundError(`Version ${id} not found.`);
  checkTimes(opts, version?.durationSec ?? p.sourceDurationSec);
}
