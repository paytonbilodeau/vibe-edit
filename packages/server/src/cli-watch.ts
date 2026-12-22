import { existsSync, promises as fs, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { CutLevel, JobStatus } from "@vibe-edit/shared";
import type { CliApi, CliCommand, CliContext } from "./cli-ext.js";
import { followMake, terminalIo, type MakeIo } from "./cli-make.js";
import type { Paths } from "./paths.js";
import { watchEligible } from "./watch-sources.js";
import type { MakeProgress, MakeResult } from "./wf-make.js";

/**
 * `vibe-edit watch <folder>`: every new recording in a folder gets a project and a first cut
 * (or a mastered draft with --make), one at a time.
 * The folder is only read. What was handled is remembered in the library, so a restart does not redo it.
 */

const LEVELS = ["tight", "balanced", "conservative"] as const;
const USAGE = "watch <folder> [--level tight|balanced|conservative] [--make] [--once] [--json]   first cut for each new recording (--make also masters and exports a draft)";
const VIDEO = /\.(mp4|mov|m4v|mkv|webm|avi|mxf|mts|m2ts)$/i;
/** A name some apps give a file while they still write it, as in talk.part.mp4. */
const UNFINISHED = /\.(part|partial|tmp|temp|download|crdownload|filepart|uploading|incomplete)(\.|$)/i;
const CHECK_MS = 2000;
const RETRY_MS = 30_000;
const SIDE = "watch-make.json";

type Mode = "cut" | "make";

interface Handled {
  size: number;
  mtimeMs: number;
  mode: Mode;
  status: "done" | "failed";
  projectId?: string;
  outputPath?: string | null;
  error?: string;
  at: string;
}

interface Side {
  version: 1;
  folders: Record<string, { files: Record<string, Handled> }>;
}

export interface WatchArgs {
  folder: string;
  level: CutLevel;
  make: boolean;
  once: boolean;
}

export interface WatchRow {
  file: string;
  path: string;
  status: "done" | "failed" | "stopped" | "later";
  mode: Mode;
  projectId?: string;
  version?: string;
  outputPath?: string | null;
  durationSec?: number;
  removedSec?: number;
  proposals?: number;
  qaPassed?: boolean;
  error?: string;
}

/** A finished video file by its name: not hidden, not a temporary or partly downloaded file. */
export function isRecording(name: string): boolean {
  return watchEligible(name) && VIDEO.test(name) && !name.startsWith("~") && !UNFINISHED.test(name);
}

/** Where handled files are remembered: in the library, never in the watched folder. */
export function handledFile(home: string): string {
  return path.join(home, SIDE);
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

export function parseWatchArgs(rest: string[], paths: Pick<Paths, "home">): WatchArgs {
  const pos: string[] = [];
  let level = "balanced";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--level") level = rest[++i] ?? "";
    else if (!rest[i].startsWith("--")) pos.push(rest[i]);
  }
  if (!pos[0]) throw new Error(`usage: vibe-edit ${USAGE.split("   ")[0]}`);
  if (!(LEVELS as readonly string[]).includes(level)) throw new Error("--level must be tight, balanced or conservative.");
  const folder = path.resolve(pos[0]);
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${folder} is not a folder. Give the folder your recordings are saved in.`);
  }
  if (inside(real(paths.home), real(folder))) {
    throw new Error(`Choose a folder outside the Vibe Edit library (${paths.home}). The library holds projects, not new recordings.`);
  }
  return { folder, level: level as CutLevel, make: rest.includes("--make"), once: rest.includes("--once") };
}

async function readSide(file: string): Promise<Side> {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8")) as Side;
    if (data && typeof data.folders === "object" && data.folders) return { version: 1, folders: data.folders };
  } catch {
    // Missing or damaged: start again. The worst case is one more first cut of a recording.
  }
  return { version: 1, folders: {} };
}

async function writeSide(file: string, side: Side): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(side, null, 2)}\n`);
  await fs.rename(tmp, file);
}

interface Found { name: string; size: number; mtimeMs: number }

/** Video files directly in the folder. Links and subfolders are left alone. */
async function scan(folder: string): Promise<Map<string, Found>> {
  const out = new Map<string, Found>();
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile() || !isRecording(entry.name)) continue;
    const st = await fs.stat(path.join(folder, entry.name)).catch(() => null);
    if (st?.isFile() && st.size > 0) out.set(entry.name, { name: entry.name, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

const same = (a: Found | Handled | undefined, b: Found) => !!a && a.size === b.size && a.mtimeMs === b.mtimeMs;
/** A finished video covers a later first-cut run; a first cut does not cover --make. A failure is not tried again by itself. */
const covers = (h: Handled | undefined, f: Found, mode: Mode) => same(h, f) && (h!.status === "failed" || h!.mode === "make" || mode === "cut");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const seconds = (n: number) => `${n.toFixed(1)} s`;
type Followed = Pick<JobStatus, "id" | "status" | "progressPct" | "stageLabel" | "result" | "error">;

/** Runs the command and returns the exit code: 0 fine, 2 a video failed a QA check, 1 a recording failed, 130 stopped. */
export async function runWatchCommand(rest: string[], ctx: CliContext, io: MakeIo = terminalIo()): Promise<number> {
  const args = parseWatchArgs(rest, ctx.paths);
  const asJson = ctx.asJson || rest.includes("--json");
  const mode: Mode = args.make ? "make" : "cut";
  const sideFile = handledFile(ctx.paths.home);
  const key = real(args.folder);
  const rows: WatchRow[] = [];
  const api: CliApi = await ctx.api();

  let stopping = false;
  let wake: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => (wake = resolve));
  const off = io.onInterrupt(() => {
    stopping = true;
    wake();
  });
  const pause = (ms: number) => Promise.race([io.sleep(ms), stopped]);

  const retryAt = new Map<string, number>();

  const remember = async (f: Found, h: Omit<Handled, "size" | "mtimeMs" | "mode" | "at">) => {
    // Read again before each write: another watch may have saved its own folder since.
    const side = await readSide(sideFile);
    const files = (side.folders[key] ??= { files: {} }).files;
    files[f.name] = { size: f.size, mtimeMs: f.mtimeMs, mode, ...h, at: new Date().toISOString() };
    await writeSide(sideFile, side);
  };

  const handle = async (f: Found, waiting: number): Promise<WatchRow> => {
    const file = path.join(args.folder, f.name);
    const row: WatchRow = { file: f.name, path: file, status: "failed", mode };
    io.err(`New recording: ${f.name}${waiting ? ` (${waiting} more waiting)` : ""}`);
    let started: { job: Followed; projectId: string };
    try {
      started = await api.request<{ job: Followed; projectId: string }>("POST", "/api/make", { sourceVideoPath: file, level: args.level, ...(args.make ? {} : { through: "cut" }) });
    } catch (err) {
      row.error = err instanceof Error ? err.message : String(err);
      // A project that is busy right now is not a failed recording: leave it for the next check.
      if (/is busy with another job/.test(row.error)) {
        io.err(`${f.name}: ${row.error}`);
        retryAt.set(f.name, Date.now() + RETRY_MS);
        return { ...row, status: "later" };
      }
      io.err(`${f.name}: ${row.error}`);
      await remember(f, { status: "failed", error: row.error });
      return row;
    }
    row.projectId = started.projectId;
    const { job, interrupted } = await followMake(api, started.job, io);
    const result = job.result as (MakeProgress & Partial<MakeResult>) | undefined;
    if (job.status === "cancelled" || (interrupted && job.status !== "succeeded")) {
      io.err(`Stopped. ${f.name} is not marked as handled; project ${started.projectId} is kept.`);
      return { ...row, status: "stopped" };
    }
    if (job.status !== "succeeded" || !result?.version) {
      row.error = job.error ?? "The job ended without a result.";
      io.err(`${f.name}: ${row.error}`);
      await remember(f, { status: "failed", projectId: started.projectId, error: row.error });
      return row;
    }
    Object.assign(row, {
      status: "done", version: result.version, outputPath: result.outputPath ?? null, durationSec: result.durationSec,
      removedSec: result.removedSec, proposals: result.proposals,
      ...(args.make ? { qaPassed: result.qa?.passed === true } : {}),
    });
    await remember(f, { status: "done", projectId: started.projectId, outputPath: row.outputPath });
    const facts = `${seconds(result.durationSec ?? 0)} long, ${seconds(result.removedSec ?? 0)} removed`;
    if (args.make && row.outputPath) {
      io.err(row.qaPassed
        ? `Draft passed technical QA: project ${started.projectId}, ${facts}. Review it: vibe-edit review ${started.projectId}`
        : `Draft saved, QA ${result.qa?.checked ? "failed" : "unavailable"} (${result.qa?.failed.join("; ") || "see the project"}). Review it: vibe-edit review ${started.projectId}`);
      if (!asJson) io.out(row.outputPath);
    } else {
      const left = result.proposals ? ` ${plural(result.proposals, "proposal", "proposals")} left for you to decide.` : "";
      io.err(`First cut ready: project ${started.projectId}, ${facts}.${left} Review it: vibe-edit review ${started.projectId}`);
    }
    return row;
  };

  /** New files whose size and modified time did not change between two checks. */
  const ready = async (before: Map<string, Found>, now: Map<string, Found>, handled: Record<string, Handled>) => {
    const stable: Found[] = [];
    const growing: string[] = [];
    for (const f of [...now.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (covers(handled[f.name], f, mode) || (retryAt.get(f.name) ?? 0) > Date.now()) continue;
      if (same(before.get(f.name), f)) stable.push(f);
      else growing.push(f.name);
    }
    return { stable, growing };
  };

  const work = async (stable: Found[]): Promise<void> => {
    for (let i = 0; i < stable.length && !stopping; i++) {
      const row = await handle(stable[i], stable.length - i - 1);
      rows.push(row);
      if (asJson && !args.once) io.out(JSON.stringify(row));
      if (row.status === "stopped") stopping = true;
    }
  };

  const exitCode = () => {
    if (rows.some((r) => r.status === "stopped")) return 130;
    if (rows.some((r) => r.status === "failed")) return 1;
    return rows.some((r) => r.status === "done" && r.qaPassed === false) ? 2 : 0;
  };

  try {
    const handled = (await readSide(sideFile)).folders[key]?.files ?? {};
    let before = await scan(args.folder);
    const old = [...before.values()].filter((f) => covers(handled[f.name], f, mode));
    const failedBefore = old.filter((f) => handled[f.name].status === "failed").map((f) => f.name);
    if (old.length) {
      const done = old.length - failedBefore.length;
      const parts = [
        ...(done ? [`${plural(done, "recording here was", "recordings here were")} handled before`] : []),
        ...(failedBefore.length ? [`${failedBefore.length} failed before (${failedBefore.join(", ")}). To try one again: vibe-edit make <file>`] : []),
      ];
      io.err(parts.join("; ") + (failedBefore.length ? "" : "."));
    }

    if (args.once) {
      let growing: string[] = [];
      if ([...before.values()].some((f) => !covers(handled[f.name], f, mode))) {
        await pause(CHECK_MS);
        const found = await ready(before, await scan(args.folder), handled);
        growing = found.growing;
        for (const name of growing) io.err(`${name} is still being written; it is left for the next run.`);
        await work(found.stable);
      }
      const done = rows.filter((r) => r.status === "done").length;
      const failed = rows.filter((r) => r.status === "failed").length;
      if (asJson) {
        io.out(JSON.stringify({ folder: args.folder, mode, level: args.level, results: rows, waiting: growing, handledBefore: old.length }, null, 2));
      } else {
        io.out(rows.length
          ? `${plural(done, "recording", "recordings")} handled${failed ? `, ${failed} failed` : ""}.`
          : "No new recordings.");
      }
      return exitCode();
    }

    io.err(`Watching ${args.folder} for new recordings (${args.make ? "finished video" : "first cut"}, level ${args.level}). Press Ctrl+C to stop.`);
    let missing = false;
    while (!stopping) {
      await pause(CHECK_MS);
      if (stopping) break;
      let now: Map<string, Found>;
      try {
        now = await scan(args.folder);
        missing = false;
      } catch {
        if (!missing && !existsSync(args.folder)) io.err(`The folder is not there right now: ${args.folder}. Waiting for it to come back.`);
        missing = true;
        continue;
      }
      const current = (await readSide(sideFile)).folders[key]?.files ?? {};
      const { stable } = await ready(before, now, current);
      await work(stable);
      // A file that was busy or stopped is compared again from this scan on.
      before = now;
    }
    const done = rows.filter((r) => r.status === "done").length;
    io.err(`Stopped watching. ${plural(done, "recording", "recordings")} handled.`);
    return exitCode();
  } finally {
    off();
  }
}

export const WATCH_COMMANDS: Record<string, CliCommand> = {
  watch: {
    usage: USAGE,
    async run(rest, ctx) {
      const code = await runWatchCommand(rest, ctx);
      if (code) process.exitCode = code;
    },
  },
};
