import { statSync } from "node:fs";
import path from "node:path";
import type { CutLevel, JobStatus } from "@vibe-edit/shared";
import type { CliApi, CliCommand, CliContext } from "./cli-ext.js";
import { openUrl } from "./live.js";
import type { MakeProgress, MakeResult, MakeStage, MicChoice } from "./wf-make.js";

/**
 * `vibe-edit make <recording>`: one command from a recording to a finished, mastered MP4.
 * The server runs the road as one job; this file starts it, prints a line per stage, cancels it
 * on Ctrl+C and ends with what a person should check.
 */

const LEVELS = ["tight", "balanced", "conservative"] as const;
const MICS = ["auto", "no_mic", "wireless", "dynamic", "shotgun", "podcast", "broadcast", "off"] as const;
const USAGE = "make <recording> [--out <file.mp4>] [--level tight|balanced|conservative] [--mic auto|no_mic|wireless|dynamic|shotgun|podcast|broadcast|off]\n"
  + '[--name "<project name>"] [--no-master] [--open] [--json]   one command from a recording to a finished, mastered MP4';
const VALUE_FLAGS = ["out", "level", "mic", "name"];
const POLL_MS = 500;
const enc = encodeURIComponent;

// Type-only import of cli-ext: cli-ext imports this module, so runtime helpers stay local.
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}

function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.some((f) => args[i] === `--${f}`)) i++;
    else if (!args[i].startsWith("--")) out.push(args[i]);
  }
  return out;
}

export interface MakeArgs {
  file: string;
  out?: string;
  level: CutLevel;
  mic: MicChoice;
  name?: string;
  master: boolean;
  open: boolean;
}

export function parseMakeArgs(rest: string[]): MakeArgs {
  const [file] = positionals(rest);
  if (!file) throw new Error(`usage: vibe-edit ${USAGE.split("\n")[0]}`);
  const level = flag(rest, "level") ?? "balanced";
  if (!(LEVELS as readonly string[]).includes(level)) throw new Error("--level must be tight, balanced or conservative.");
  const mic = flag(rest, "mic") ?? "auto";
  if (!(MICS as readonly string[]).includes(mic)) throw new Error(`--mic must be one of ${MICS.join(", ")}.`);
  const out = flag(rest, "out");
  if (out && !/\.mp4$/i.test(out)) throw new Error("--out must end in .mp4. Choose a name like final.mp4.");
  return {
    file: path.resolve(file),
    out: out ? path.resolve(out) : undefined,
    level: level as CutLevel,
    mic: mic as MicChoice,
    name: flag(rest, "name"),
    master: !rest.includes("--no-master"),
    open: rest.includes("--open"),
  };
}

/** Everything the command touches outside the API, so tests can stand in for the terminal and the browser. */
export interface MakeIo {
  err(line: string): void;
  out(line: string): void;
  open(url: string): boolean;
  sleep(ms: number): Promise<void>;
  /** Call `stop` on Ctrl+C. Returns a function that removes the handler. */
  onInterrupt(stop: () => void): () => void;
  /** A line that is redrawn in place while a stage runs (terminals only). Empty text clears it. */
  status?(text: string): void;
}

export function terminalIo(): MakeIo {
  const tty = process.stderr.isTTY;
  return {
    err: (line) => void process.stderr.write(`${line}\n`),
    out: (line) => console.log(line),
    open: openUrl,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    onInterrupt: (stop) => {
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      };
    },
    ...(tty ? { status: (text: string) => void process.stderr.write(`\r\x1b[2K${text ? `  ${text.slice(0, 100)}` : ""}`) } : {}),
  };
}

type Followed = Pick<JobStatus, "id" | "status" | "progressPct" | "stageLabel" | "result" | "error">;
const ended = (j: Followed) => j.status === "succeeded" || j.status === "failed" || j.status === "cancelled";
const seconds = (n: number) => `${n.toFixed(1)} s`;

function stageLine(s: MakeStage): string {
  const head = `${s.label} ${s.index} of ${s.count}`;
  if (s.status === "skipped") return `${head}: ${s.note ?? "skipped"}`;
  return s.id === "project" && s.note ? `${head}: ${s.note}` : `${head} ...`;
}

/**
 * Follow one make job to its end, printing each stage once. Ctrl+C asks the server to cancel the job.
 * Used by `make` and by `watch --make`.
 */
export async function followMake(api: CliApi, first: Followed, io: MakeIo): Promise<{ job: Followed; interrupted: boolean }> {
  const printed = new Set<string>();
  let interrupted = false;
  let cancel: Promise<unknown> | undefined;
  const off = io.onInterrupt(() => {
    if (interrupted) return;
    interrupted = true;
    io.status?.("");
    io.err("Stopping...");
    cancel = api.request("POST", `/api/jobs/${enc(first.id)}/cancel`, {}).catch(() => undefined);
  });
  let job = first;
  try {
    for (;;) {
      for (const s of (job.result as MakeProgress | undefined)?.stages ?? []) {
        // A stage that is skipped or belongs to the project is complete when first seen; the others print when they start.
        if (printed.has(s.id)) continue;
        if (s.id === "project" && s.status === "running") continue;
        printed.add(s.id);
        io.status?.("");
        io.err(stageLine(s));
      }
      if (ended(job)) break;
      if (!interrupted && job.status === "running") io.status?.(`${String(job.progressPct).padStart(3)}%  ${job.stageLabel}`);
      await io.sleep(POLL_MS);
      if (cancel) await cancel;
      job = (await api.request<{ job: Followed }>("GET", `/api/jobs/${enc(first.id)}`)).job;
    }
  } finally {
    io.status?.("");
    off();
  }
  return { job, interrupted };
}

/** What is left after a stage failed, so the next step is clear. */
function leftAfterFailure(projectId: string, failedStage?: string): string {
  if (failedStage === "master") {
    return `The first cut is saved in project ${projectId}. Run the same command again to retry the master, or add --no-master to export the cut.`;
  }
  if (failedStage === "export") return `The edit is saved in project ${projectId}. Export it again: vibe-edit export ${projectId}`;
  return `Project ${projectId} is kept. Fix the problem and run the same command again.`;
}

/** The lines a person reads at the end: what to check, and where to look. */
export function checkLines(r: MakeResult, studioUrl: string | null): string[] {
  const lines: string[] = [];
  if (r.proposals) {
    lines.push(`${r.proposals} proposal${r.proposals === 1 ? "" : "s"} left in the cut for you to decide (repeated takes, fillers).`);
  }
  if (r.reviewNotes.length) {
    const shown = r.reviewNotes.slice(0, 3).map((n) => `${n.atSec.toFixed(1)} s ${n.note}`).join("; ");
    const more = r.reviewNotes.length > 3 ? `; and ${r.reviewNotes.length - 3} more` : "";
    lines.push(`${r.reviewNotes.length} review note${r.reviewNotes.length === 1 ? "" : "s"}: ${shown}${more}`);
  }
  if (!r.qa.passed) lines.push(`QA check failed: ${r.qa.failed.join("; ") || "see the project for details"}`);
  if (!lines.length) return ["Nothing flagged for review."];
  lines.push(`Look at them: vibe-edit review ${r.projectId}`);
  lines.push(studioUrl ? `Studio: ${studioUrl}` : `Studio: vibe-edit tool vibe_open_studio '{"projectId":"${r.projectId}"}'`);
  return lines;
}

/** Runs the command and returns the exit code: 0 done, 2 the file is written but QA failed, 1 a hard error, 130 stopped. */
export async function runMakeCommand(rest: string[], ctx: CliContext, io: MakeIo = terminalIo()): Promise<number> {
  const args = parseMakeArgs(rest);
  const asJson = ctx.asJson || rest.includes("--json");
  const recording = statSync(args.file, { bigint: true, throwIfNoEntry: false });
  if (!recording) throw new Error(`The recording does not exist: ${args.file}. Check the path and try again.`);
  if (args.out) {
    const target = statSync(args.out, { bigint: true, throwIfNoEntry: false });
    if (target && target.dev === recording.dev && target.ino === recording.ino) {
      throw new Error("--out points at the recording. Choose another file name.");
    }
  }
  const api = await ctx.api();
  const began = Date.now();
  const started = await api.request<{ job: Followed; projectId: string; reused: boolean }>("POST", "/api/make", {
    sourceVideoPath: args.file,
    level: args.level,
    micProfile: args.mic,
    ...(args.name ? { name: args.name } : {}),
    master: args.master,
    ...(args.out ? { out: args.out } : {}),
  });
  const { job, interrupted } = await followMake(api, started.job, io);
  const projectId = started.projectId;
  const progress = job.result as (MakeProgress & Partial<MakeResult>) | undefined;

  if (job.status === "cancelled" || (interrupted && job.status !== "succeeded")) {
    io.err(`Stopped. Project ${projectId} is kept; run the same command again to continue.`);
    if (asJson) io.out(JSON.stringify({ projectId, stopped: true }, null, 2));
    return 130;
  }
  if (job.status !== "succeeded" || !progress?.outputPath) {
    const error = job.error ?? "The job ended without a video.";
    io.err(`vibe-edit: ${error}`);
    io.err(leftAfterFailure(projectId, progress?.failedStage));
    if (asJson) io.out(JSON.stringify({ projectId, error, failedStage: progress?.failedStage ?? null }, null, 2));
    return 1;
  }

  const result = progress as MakeResult;
  const conn = await api.connection?.(args.open ? { live: true } : undefined).catch(() => null);
  const studioUrl = conn?.url ? `${conn.url}/?project=${enc(projectId)}` : null;
  if (args.open) {
    if (!studioUrl || !io.open(studioUrl)) io.err(`Could not open the Studio. Start it with: vibe-edit${studioUrl ? `, then open ${studioUrl}` : ""}`);
  }
  if (asJson) {
    const { projectId: id, version, outputPath, durationSec, removedSec, proposals, reviewNotes, qa, ...more } = result;
    io.out(JSON.stringify({ projectId: id, version, outputPath, durationSec, removedSec, proposals, reviewNotes, qa, studioUrl, ...more }, null, 2));
    return result.qa.passed ? 0 : 2;
  }
  const mic = result.micProfile ? ` Mic profile ${result.micProfile} (${result.micReason})` : " Not mastered.";
  io.err(`Finished in ${seconds((Date.now() - began) / 1000)}: ${seconds(result.durationSec)} long, ${seconds(result.removedSec)} removed.${mic}`);
  for (const line of checkLines(result, studioUrl)) io.out(line);
  io.out(result.outputPath!);
  return result.qa.passed ? 0 : 2;
}

export const MAKE_COMMANDS: Record<string, CliCommand> = {
  make: {
    usage: USAGE,
    async run(rest, ctx) {
      const code = await runMakeCommand(rest, ctx);
      if (code) process.exitCode = code;
    },
  },
};
