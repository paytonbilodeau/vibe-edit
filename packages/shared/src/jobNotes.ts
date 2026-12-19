import type { JobStatus } from "./types.js";

/** A job kind in the words a person would use. */
const KIND_WORDS: Record<JobStatus["kind"], string> = {
  first_cut: "first cut",
  apply_cut_feedback: "recut",
  master_audio_color: "lock and master",
  plan_beats: "beat plan",
  render_motion: "graphics render",
  export_nle: "export",
  setup_tool: "setup",
  agent_run: "revision",
  video_op: "video effect",
  color_op: "grade",
  audio_op: "sound pass",
  inspect: "check",
  render_plan: "render",
  import_media: "import",
  generate_media: "narration",
  analysis: "check",
  make: "full edit",
};

const NAMED = 3;
const RECENT_MS = 24 * 60 * 60 * 1000;

/** Jobs a restart interrupted in the last 24 hours, oldest first. */
export function recentlyInterrupted(jobs: JobStatus[], now = Date.now()): JobStatus[] {
  return jobs.filter((j) => j.interrupted && now - (Date.parse(j.finishedAt ?? j.startedAt) || 0) <= RECENT_MS);
}

/**
 * One line for a status report when a restart interrupted jobs, for example
 * "2 jobs were interrupted by a restart: first cut on demo, render on talk. Start them again."
 * Null when there is nothing to say.
 */
export function interruptedJobsNote(jobs: JobStatus[], now = Date.now()): string | null {
  const lost = recentlyInterrupted(jobs, now);
  if (!lost.length) return null;
  const name = (j: JobStatus) => {
    const what = KIND_WORDS[j.kind] ?? "job";
    return j.kind === "setup_tool" || !j.projectId ? what : `${what} on ${j.projectId}`;
  };
  const named = lost.slice(0, NAMED).map(name).join(", ");
  const more = lost.length > NAMED ? ` and ${lost.length - NAMED} more` : "";
  return lost.length === 1
    ? `1 job was interrupted by a restart: ${named}. Start it again.`
    : `${lost.length} jobs were interrupted by a restart: ${named}${more}. Start them again.`;
}
