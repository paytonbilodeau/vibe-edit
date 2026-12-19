import { mediaTool } from "./toolchain.js";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, promises as fs, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import type { AppContext } from "./app.js";
import { runEngine } from "./engine.js";
import { pidAlive, readServerInfo } from "./live.js";
import { zipFiles } from "./zip.js";

/** Job kinds whose logs can quote the transcript (agent replies). Only their errors are kept. */
const QUIET_KINDS = new Set<JobStatus["kind"]>(["agent_run", "plan_beats"]);
const HISTORY_MAX_BYTES = 1024 * 1024;
const HISTORY_KEEP_LINES = 300;

const isTerminal = (s: JobStatus["status"]) => s === "succeeded" || s === "failed" || s === "cancelled";

export function jobHistoryPath(home: string): string {
  return path.join(home, "logs", "jobs.jsonl");
}

function trimJob(j: JobStatus, lines = 30) {
  return {
    id: j.id,
    kind: j.kind,
    projectId: j.projectId,
    status: j.status,
    stage: j.stageLabel,
    progressPct: j.progressPct,
    error: j.error,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    logs: QUIET_KINDS.has(j.kind) ? [] : j.logs.slice(-lines).map((l) => (l.length > 300 ? `${l.slice(0, 300)}...` : l)),
  };
}

/**
 * Keep a short on-disk history of finished jobs so a problem report survives a restart.
 * The line is written synchronously inside the job event, so it is on disk before any code
 * awaiting the job resumes, and no history write is still running once a job has ended.
 */
export function recordJobHistory(ctx: AppContext): void {
  const file = jobHistoryPath(ctx.paths.home);
  const written = new Set<string>();
  ctx.jobs.on("job", (j: JobStatus) => {
    if (!isTerminal(j.status) || written.has(j.id)) return;
    written.add(j.id);
    if (written.size > 1000) written.clear();
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(trimJob(j)) + "\n");
      if (statSync(file).size > HISTORY_MAX_BYTES) {
        const keep = readFileSync(file, "utf8").trim().split("\n").slice(-HISTORY_KEEP_LINES);
        writeFileSync(file, keep.join("\n") + "\n");
      }
    } catch {
      // Best effort: a full disk or a removed library must never fail the job itself.
    }
  });
}

/** Replace text in every string (longest match first). */
export function scrub(value: unknown, pairs: Array<[string, string]>): unknown {
  const sorted = pairs.filter(([from]) => from).sort((a, b) => b[0].length - a[0].length);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return sorted.reduce((s, [from, to]) => s.split(from).join(to), v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [walk(k) as string, walk(x)]));
    return v;
  };
  return walk(value);
}

/** Replace the user's home folder with ~ in every string. */
export function shortenHome(value: unknown, homes: string[]): unknown {
  return scrub(value, [...new Set(homes)].map((h) => [h, "~"] as [string, string]));
}

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve(`not available: ${(e as Error).message}`);
      return;
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve(`not available: ${e.message}`);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out.trim());
    });
  });
}

const PY_PROBE = `
import importlib.util, json, sys
mods = ["numpy", "mlx_whisper", "faster_whisper", "whisper", "torch", "silero_vad", "df", "cv2", "PIL"]
out = {"python": sys.version.split()[0], "executable": sys.executable, "modules": {}}
for m in mods:
    spec = importlib.util.find_spec(m)
    if not spec:
        out["modules"][m] = None
        continue
    try:
        from importlib import metadata
        name = {"mlx_whisper": "mlx-whisper", "faster_whisper": "faster-whisper", "whisper": "openai-whisper", "cv2": "opencv-python", "PIL": "pillow", "df": "deepfilternet", "silero_vad": "silero-vad"}.get(m, m)
        out["modules"][m] = metadata.version(name)
    except Exception:
        out["modules"][m] = "installed"
print(json.dumps(out))
`;

function projectSummary(p: ProjectState) {
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  return {
    id: p.id, // replaced by an alias before writing
    stage: active?.stage ?? "raw",
    versions: p.versions.length,
    cutLocked: p.cutLocked,
    cutsPending: Boolean(p.cutsPending),
    sourceType: path.extname(p.sourceVideoPath).toLowerCase(),
    sourceExists: existsSync(p.sourceVideoPath),
    sourceDurationSec: p.sourceDurationSec,
    resolution: p.sourceWidth && p.sourceHeight ? `${p.sourceWidth}x${p.sourceHeight}` : null,
    wordCount: p.words?.length ?? 0,
    cutRanges: p.cutRanges.length,
    openNotes: p.notes.filter((n) => !n.resolvedInVersion).length,
    beats: p.beats.length,
    lastQaPassed: active?.qa?.passed ?? null,
    updatedAt: p.updatedAt,
  };
}

export interface DiagnosticsResult {
  path: string;
  bytes: number;
  files: string[];
  summary: { version: string; platform: string; projectCount: number; failedJobs: number; missingRequired: string[] };
}

/**
 * Build a problem report zip under <home>/diagnostics/: versions, OS, tool versions,
 * setup check, recent job logs and errors. No media, no transcripts, no project names;
 * the user's home folder is written as ~.
 */
export async function collectDiagnostics(ctx: AppContext, opts: { outPath?: string } = {}): Promise<DiagnosticsResult> {
  const { paths } = ctx;
  const now = new Date();
  const version = (() => {
    try {
      return String(JSON.parse(readFileSync(path.join(paths.repoRoot, "package.json"), "utf8")).version);
    } catch {
      return "unknown";
    }
  })();
  const [setup, ffmpeg, ffprobe, pyProbe, projects, info, history] = await Promise.all([
    runEngine<{ tools: Array<{ id: string; installed: boolean; required?: boolean }>; categories?: unknown }>(paths, "setup_tools", ["check", "--grouped"])
      .then((r) => ({ tools: r.tools, categories: r.categories }))
      .catch((e: Error) => ({ error: e.message, tools: [] as Array<{ id: string; installed: boolean; required?: boolean }> })),
    run(mediaTool("ffmpeg"), ["-hide_banner", "-version"]),
    run(mediaTool("ffprobe"), ["-hide_banner", "-version"]),
    run(paths.python, ["-c", PY_PROBE]),
    ctx.store.list().catch(() => [] as ProjectState[]),
    readServerInfo(paths.home),
    fs.readFile(jobHistoryPath(paths.home), "utf8").catch(() => ""),
  ]);
  let python: unknown = pyProbe;
  try {
    python = JSON.parse(pyProbe.split("\n").pop() ?? "");
  } catch {
    /* keep raw text */
  }
  const memoryJobs = ctx.jobs.list().slice(-50).map((j) => trimJob(j, 40));
  const historyLines = history.trim() ? history.trim().split("\n").slice(-200) : [];
  const pastJobs = historyLines.flatMap((l) => {
    try {
      return [JSON.parse(l) as ReturnType<typeof trimJob>];
    } catch {
      return [];
    }
  });
  const failed = [...pastJobs, ...memoryJobs].filter((j) => j.status === "failed");
  const seenFailed = new Set<string>();
  const errors = failed
    .filter((j) => !seenFailed.has(j.id) && seenFailed.add(j.id))
    .map((j) => `[${j.finishedAt ?? j.startedAt}] ${j.kind} ${j.id}: ${j.error ?? "failed"}`);
  const missingRequired = setup.tools.filter((t) => t.required && !t.installed).map((t) => t.id);

  // Only the desktop's bounded startup codes belong in a shareable report.
  const desktop = await fs.readFile(path.join(paths.home, "logs", "desktop-server.log"), "utf8").catch(() => "");
  const desktopServer = desktop.split("\n").filter((line) =>
    /^(Server stopped|EADDRINUSE|ENOENT|EACCES|EPERM|ENOSPC|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|TypeError|out of memory|Startup timed out)$/.test(line)
  ).slice(-17);
  const summary = {
    desktopServer,
    generatedAt: now.toISOString(),
    vibeEdit: version,
    node: process.version,
    os: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      cpu: os.cpus()[0]?.model ?? "unknown",
      cpuCount: os.cpus().length,
      memoryGb: Math.round(os.totalmem() / 1e9),
    },
    library: paths.home,
    server: info ? { ...info, running: pidAlive(info.pid) } : null,
    env: Object.fromEntries(
      Object.entries(process.env)
        .filter(([k]) => k.startsWith("VIBE_EDIT_"))
        .map(([k, v]) => [k, /KEY|TOKEN|SECRET|PASSWORD/i.test(k) ? "<set>" : v]),
    ),
    path: (process.env.PATH ?? "").split(path.delimiter),
    projectCount: projects.length,
    projects: projects.map(projectSummary),
    jobs: { inMemory: memoryJobs.length, history: pastJobs.length, failed: errors.length },
    missingRequired,
  };
  // Home folders become ~, a library outside them becomes <library>, the temp folder <tmp>.
  // Project ids are slugs of project names: write them as project-1, project-2...
  const real = async (p: string) => fs.realpath(p).catch(() => p);
  const homes = [os.homedir(), paths.userHome];
  const underHome = homes.some((h) => h && (paths.home === h || paths.home.startsWith(h + path.sep)));
  const swap = async (from: string, to: string): Promise<Array<[string, string]>> => [[from, to], [await real(from), to]];
  const pairs: Array<[string, string]> = [
    ...(await Promise.all(homes.map((h) => swap(h, "~")))).flat(),
    ...(underHome ? [] : await swap(paths.home, "<library>")),
    // A bare /tmp says nothing about the user, so only per-user temp folders are swapped.
    ...(os.tmpdir().split(path.sep).filter(Boolean).length > 1 ? await swap(os.tmpdir(), "<tmp>") : []),
    ...projects.map((p, i) => [p.id, `project-${i + 1}`] as [string, string]),
  ];
  const clean = (v: unknown) => scrub(v, pairs);
  const files = [
    {
      name: "README.txt",
      data:
        "Vibe Edit problem report\n\n" +
        "summary.json      version, OS, library layout, project stats (no names, no transcripts)\n" +
        "tools.json        setup check and tool versions (FFmpeg, Python, Whisper backends)\n" +
        "jobs.json         recent jobs with their last log lines\n" +
        "errors.txt        recent job errors\n\n" +
        "No media files, transcripts or project names are included. Your home folder is shown as ~,\n" +
        "a library outside it as <library> and the temp folder as <tmp>.\n",
    },
    { name: "summary.json", data: JSON.stringify(clean(summary), null, 2) },
    {
      name: "tools.json",
      data: JSON.stringify(clean({ setup, ffmpeg: ffmpeg.split("\n")[0], ffprobe: ffprobe.split("\n")[0], python }), null, 2),
    },
    { name: "jobs.json", data: JSON.stringify(clean({ recent: memoryJobs, history: pastJobs }), null, 2) },
    { name: "errors.txt", data: (clean(errors) as string[]).join("\n") + (errors.length ? "\n" : "No job errors recorded.\n") },
  ];

  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  const out = path.resolve(opts.outPath ?? path.join(paths.home, "diagnostics", `vibe-edit-diagnostics-${stamp}.zip`));
  if (!out.toLowerCase().endsWith(".zip")) throw new Error("outPath must end in .zip");
  await fs.mkdir(path.dirname(out), { recursive: true });
  const zip = zipFiles(files, now);
  await fs.writeFile(out, zip);
  return {
    path: out,
    bytes: zip.length,
    files: files.map((f) => f.name),
    summary: { version, platform: `${process.platform} ${os.release()} ${process.arch}`, projectCount: projects.length, failedJobs: errors.length, missingRequired },
  };
}
