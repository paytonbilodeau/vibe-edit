import { spawnSync } from "node:child_process";
import { existsSync, promises as fs, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolCategory } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import type { JobContext } from "./jobs.js";
import { Library } from "./library.js";
import type { LauncherResult } from "./launcher.js";
import type { Paths } from "./paths.js";
import { managedPython } from "./python-env.js";
import {
  connectClients, detectedSkillTargets, installClientSkills, launcherStatus, launcherChange, listClients, setupPrompt,
  type ClientEnv, type ClientStatus, type ConnectManyResult, type LauncherStatus, type SkillsInstallResult,
} from "./setup-clients.js";
import { checkCancelled, SetupCancelled, skillNames, type SkillSet } from "./skills-install.js";
import { ProjectStore } from "./store.js";
import { pinMediaTools, readToolchain, toolchainPath } from "./toolchain.js";
import * as W from "./workflows.js";

/** Setup workflows: the doctor report, tool installs, the one-command setup, starters and their test plates. */

export const STARTER_TEMPLATES = ["html", "threejs", "blender", "hyperframes", "remotion"] as const;
export type StarterTemplate = (typeof STARTER_TEMPLATES)[number];
export const INSTALL_METHODS = ["auto", "package_manager", "pip", "npm", "node_tools", "download"] as const;

export const COMPUTE_TIPS = {
  local: "Runs on this computer with FFmpeg. The doctor shows which hardware encoders work here.",
  modal: "For long 4K renders, run the same engine commands on a GPU container and copy the result back.",
  boat: "On a slow connection, upload proxies and keep originals local; the cut map re-applies to the originals.",
  vps: "On a VPS, run `vibe-edit serve --host 0.0.0.0` behind a VPN or SSH tunnel; never expose it publicly.",
};

export interface SetupToolRow {
  id: string;
  name: string;
  group: string;
  status: "ok" | "missing" | "outdated" | "broken" | "inactive" | "not_applicable";
  installed: boolean;
  version: string | null;
  path: string | null;
  detail: string;
  required: boolean;
  recommended: boolean;
  unlocks: string;
  docsUrl: string;
  license: string;
  action: "none" | "install" | "repair";
  installHint: string;
  install: Record<string, unknown> | null;
  [key: string]: unknown;
}

/** Readiness from the engine: ready only with a capable FFmpeg and a speech model. */
export interface SetupSummary {
  ready: boolean;
  state?: "ready" | "sound_only" | "not_ready";
  requiredMissing?: string[];
  speechReady?: boolean;
  speechModel?: string;
  captionsReady?: boolean;
  /** False when OpenCV is missing: 9:16 crops and punch-ins then use a fixed center crop. */
  faceFramingReady?: boolean;
  faceFraming?: { id: string; message: string; command: string } | null;
  nextFix?: { id: string; message: string; command?: string; url?: string } | null;
  setupCommand?: string;
  ok?: number;
  missing?: number;
  needsAttention?: string[] | number;
  [key: string]: unknown;
}

export interface SetupReport {
  platform: Record<string, unknown>;
  tools: SetupToolRow[];
  groups: ToolCategory[];
  categories: ToolCategory[];
  encoders: unknown[];
  folders: Record<string, unknown>;
  recommended: { ids: string[]; missing: string[] };
  summary: SetupSummary;
  aiPrompts: Record<string, string>;
  computeTips: typeof COMPUTE_TIPS;
  clients: ClientStatus[];
  launcher: LauncherStatus;
  /** One command that fixes every broken AI client entry, when any needs it. */
  repair: string | null;
  toolchain?: Record<string, unknown>;
  /** Set when this check saved the verified FFmpeg in toolchain.json. */
  pinned?: { ok: boolean; ffmpeg?: string; ffprobe?: string; path?: string; message?: string } | null;
  setupPrompt: string;
  python: string;
  /** The engine Python did not start and the report ran on another one. */
  warning?: string;
  error?: string;
}

type EngineReport = Omit<SetupReport, "categories" | "computeTips" | "clients" | "setupPrompt" | "python" | "groups" | "launcher" | "repair"> & {
  groups: ToolCategory[];
};

const SYSTEM_PYTHON = process.platform === "win32" ? "python" : "python3";
const REBUILD_ENV = "vibe-edit setup python-env --confirm --rebuild";

/** True when this interpreter starts and is Python 3.10 or newer. */
export function pythonWorks(python: string, timeoutMs = 8000): boolean {
  if (path.isAbsolute(python) && !existsSync(python)) return false;
  const r = spawnSync(python, ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 3)"], { timeout: timeoutMs, stdio: "ignore" });
  return r.status === 0;
}

/**
 * The interpreter to run the engine with: the configured one when it starts, otherwise the system Python.
 * A managed environment breaks when the Python it was built from is removed (a Homebrew upgrade, for example);
 * the system Python can still run the doctor and rebuild it.
 */
export function enginePaths(paths: Paths, opts: { probe?: boolean } = {}): { paths: Paths; fellBack: boolean } {
  // Cheap check first: a managed environment whose base Python was removed leaves a dangling link.
  const missing = path.isAbsolute(paths.python) && !existsSync(paths.python);
  if (!missing && !opts.probe) return { paths, fellBack: false };
  if (!missing && pythonWorks(paths.python)) return { paths, fellBack: false };
  if (paths.python !== SYSTEM_PYTHON && pythonWorks(SYSTEM_PYTHON)) return { paths: { ...paths, python: SYSTEM_PYTHON }, fellBack: true };
  return { paths, fellBack: false };
}

export function pythonNextStep(paths: Paths): string {
  if (!pythonWorks(SYSTEM_PYTHON)) return "Install Python 3.12 from https://www.python.org/downloads/";
  if (process.env.VIBE_EDIT_PYTHON === paths.python) return process.platform === "win32"
    ? "Remove-Item Env:VIBE_EDIT_PYTHON" : "unset VIBE_EDIT_PYTHON";
  return REBUILD_ENV;
}

function pythonFix(paths: Paths, msg: string): string {
  const managed = managedPython() === paths.python || /python-env/.test(paths.python);
  if (managed) {
    return `The Vibe Edit Python environment at ${paths.python} did not start (${msg}). Rebuild it: ${REBUILD_ENV}`;
  }
  if (process.env.VIBE_EDIT_PYTHON) {
    return `VIBE_EDIT_PYTHON points at ${paths.python}, which did not start (${msg}). Point it at a working Python 3.11 or 3.12, or unset it and run: vibe-edit setup`;
  }
  return `Python did not start (${paths.python}: ${msg}). Install Python 3.12 from https://www.python.org/downloads/, then run: vibe-edit setup`;
}

export async function setupReport(paths: Paths): Promise<SetupReport> {
  const [clients, launcher] = await Promise.all([listClients(paths), launcherStatus(paths)]);
  const stale = clients.filter((c) => c.stale);
  const extra = {
    computeTips: COMPUTE_TIPS, clients, launcher, setupPrompt: setupPrompt(paths), python: paths.python,
    repair: stale.length ? "vibe-edit setup-mcp --repair" : null,
  };
  const run = async (p: Paths) => {
    const r = await runEngine<EngineReport>(p, "setup_tools", ["check"]);
    // The check may have saved the verified FFmpeg; use it in this process too.
    if (r.pinned?.ok) pinMediaTools(process.env);
    return { ...r, categories: r.groups, ...extra, python: p.python };
  };
  try {
    return await run(paths);
  } catch (err) {
    const msg = ((err as Error).message.split("\n").pop() ?? "").slice(0, 300);
    const fallback = enginePaths(paths, { probe: true });
    if (fallback.fellBack) {
      try {
        const report = await run(fallback.paths);
        const warning = pythonFix(paths, msg);
        return { ...report, warning, summary: { ...report.summary, ready: false, state: "not_ready" as const,
          nextFix: { id: "python-env", message: "The configured Python could not start.", command: pythonNextStep(paths) } } };
      } catch {
        /* report the original failure below */
      }
    }
    const fix = pythonFix(paths, msg);
    return {
      platform: { os: process.platform, arch: process.arch },
      tools: [], groups: [], categories: [], encoders: [], folders: {},
      recommended: { ids: ["python-env"], missing: ["python-env"] },
      summary: {
        ready: false, state: "not_ready", requiredMissing: ["python-env"], ok: 0, missing: 1, needsAttention: ["python-env"],
        nextFix: { id: "python-env", message: fix, command: pythonNextStep(paths) },
        setupCommand: "vibe-edit setup",
      },
      aiPrompts: {},
      ...extra,
      error: fix,
    };
  }
}

export async function checkTool(paths: Paths, toolId: string): Promise<SetupToolRow> {
  return runEngine<SetupToolRow>(enginePaths(paths).paths, "setup_tools", ["check", "--tool", toolId]);
}

export const FACE_FRAMING_WARNING =
  "Face framing is center only: face detection (OpenCV) is not installed, so this mix and its punch-ins use a fixed center crop. Install it with: vibe-edit setup opencv --confirm";
/** OpenCV is there but cannot run face detection (an OpenCV 5 build without the face model, for example). */
export const FACE_DETECTION_BROKEN_WARNING =
  "Face framing is center only: OpenCV is installed but face detection is unavailable, so this mix and its punch-ins use a fixed center crop. Fix it with: vibe-edit setup opencv --confirm";

const faceCheck = new Map<string, { at: number; warning: string | null }>();

/** The warning for a mix that should follow the face when face detection does not work, or null. Checked once a minute at most. */
export async function faceFramingWarning(paths: Paths, check: typeof checkTool = checkTool, now = Date.now()): Promise<string | null> {
  const seen = faceCheck.get(paths.home);
  if (seen && now - seen.at < 60_000) return seen.warning;
  let warning: string | null;
  try {
    const status = (await check(paths, "opencv")).status;
    warning = status === "ok" ? null : status === "missing" ? FACE_FRAMING_WARNING : FACE_DETECTION_BROKEN_WARNING;
  } catch {
    return null;
  }
  faceCheck.set(paths.home, { at: now, warning });
  return warning;
}

export interface InstallResult {
  ok: boolean;
  toolId: string;
  dryRun: boolean;
  message: string;
  commandLines?: string[];
  needsUser?: boolean;
  userCommand?: string;
  manual?: boolean;
  downloadUrl?: string;
  tool?: SetupToolRow | null;
  [key: string]: unknown;
}

const installArgs = (toolId: string, method: string, confirm: boolean, rebuild = false) =>
  ["install", toolId, "--method", method, ...(confirm ? ["--confirm"] : []), ...(rebuild ? ["--rebuild"] : [])];

/** Dry run: the exact commands that would run on this computer. Nothing is installed. */
export async function installPlan(paths: Paths, toolId: string, method = "auto", rebuild = false): Promise<InstallResult> {
  return runEngine<InstallResult>(enginePaths(paths, { probe: rebuild }).paths, "setup_tools", installArgs(toolId, method, false, rebuild));
}

/**
 * After an install: point this process at the managed environment and the verified FFmpeg, so the next job uses
 * them without a restart. Returns what changed.
 */
export function adoptInstalled(paths: Paths, toolId: string): string[] {
  const notes: string[] = [];
  if (!process.env.VIBE_EDIT_PYTHON && ["python-env", "recommended", "setup"].includes(toolId)) {
    const py = managedPython();
    if (py && py !== paths.python) {
      paths.python = py;
      notes.push(`Engine now uses ${py}`);
    }
  }
  if (["ffmpeg", "ffprobe", "recommended", "setup"].includes(toolId)) {
    const pinned = pinMediaTools(process.env, { afterInstall: true });
    if (pinned.ffmpeg) notes.push(`FFmpeg now ${pinned.ffmpeg}`);
  }
  return notes;
}

/** Confirmed install as a job: streams installer output, verifies afterwards. */
export async function installTool(paths: Paths, toolId: string, method: string, job: JobContext, rebuild = false): Promise<void> {
  job.progress(2, `Preparing ${toolId}`);
  const res = await runEngine<InstallResult>(enginePaths(paths, { probe: rebuild }).paths, "setup_tools", installArgs(toolId, method, true, rebuild),
    W.engineLogger(job, 0, 100), {}, job.signal);
  job.job.result = res;
  if (res.needsUser && res.userCommand) {
    for (const line of res.userCommand.split("\n")) job.log(`RUN YOURSELF ${line}`);
    throw new Error(`${res.message} Run this in a terminal, then press Verify:\n${res.userCommand}`);
  }
  if (!res.ok) throw new Error(res.message);
  const notes = adoptInstalled(paths, toolId);
  if (notes.some((n) => n.startsWith("Engine now uses"))) {
    // The engine verified itself from the old interpreter; the switch above makes a restart unnecessary.
    res.message = "Installed. Vibe Edit now runs the engine in this environment.";
    job.job.result = res;
  }
  for (const n of notes) job.log(n);
  job.log(res.message);
  job.progress(100, "Installed and verified");
}

// ------------------------------------------------------------------------------ one-command setup

export interface FullSetupOptions {
  /** Install the free core set (default true). */
  installs?: boolean;
  /** Connect every AI app found here (default true). */
  clients?: boolean;
  /** Install skills (default true) and which set. */
  skills?: boolean;
  skillSet?: SkillSet;
  /** Run a first cut on the bundled sample (default true). */
  sample?: boolean;
  rebuild?: boolean;
  method?: string;
  /** Client lookup overrides (a sandboxed home or platform); the real environment by default. */
  env?: Partial<ClientEnv>;
}

export interface FullSetupPlan {
  installs: InstallResult;
  clients: Array<{ id: string; name: string; configPath: string; current: boolean }>;
  skills: { set: SkillSet; names: string[]; dirs: string[] };
  sample: boolean;
  launcher: string;
}

/** What `vibe-edit setup` would do. Changes nothing. */
export async function fullSetupPlan(paths: Paths, opts: FullSetupOptions = {}): Promise<FullSetupPlan> {
  const set = opts.skillSet ?? "core";
  const [installs, clients, dirs, names, launcher] = await Promise.all([
    opts.installs === false
      ? Promise.resolve({ ok: true, toolId: "recommended", dryRun: true, message: "Skipped." } as InstallResult)
      : installPlan(paths, "recommended", opts.method ?? "auto", opts.rebuild),
    listClients(paths),
    detectedSkillTargets(paths),
    skillNames(paths, set),
    launcherStatus(paths),
  ]);
  return {
    installs,
    clients: opts.clients === false ? [] : clients.filter((c) => c.detected).map((c) => ({ id: c.id, name: c.name, configPath: c.configPath, current: c.current })),
    skills: { set, names: opts.skills === false ? [] : names, dirs: opts.skills === false ? [] : dirs.map((d) => d.dir) },
    sample: opts.sample !== false,
    launcher: launcher.path,
  };
}

export interface SampleCheck {
  ok: boolean;
  /** The sample project in the library, so vibe_list_projects and the Studio show it. */
  projectId?: string;
  versionId?: string;
  outputPath?: string;
  transcriber?: string;
  inputSec?: number;
  outputSec?: number;
  cuts?: number;
  message: string;
}

export const SAMPLE_PROJECT_NAME = "Setup check";

/** Where the speech model the first cut downloads is cached, and roughly how big it is. */
export interface SpeechModelCache {
  repo: string;
  dir: string;
  approxMb: number;
  complete: boolean;
}

/**
 * The speech model the first cut will download, or null when no download is expected (sound-only runs).
 * Mirrors the engine: MLX Whisper large-v3-turbo on Apple Silicon, faster-whisper small elsewhere, and the
 * Hugging Face cache rules (HF_HUB_CACHE, HF_HOME, XDG_CACHE_HOME, then ~/.cache/huggingface).
 */
export function speechModelCache(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  arch: string = process.arch, home: string = os.homedir()): SpeechModelCache | null {
  if (["command", "whisper-cli", "none", "acoustic", "off"].includes((env.VIBE_EDIT_TRANSCRIBER ?? "auto").toLowerCase())) return null;
  const mlx = platform === "darwin" && arch === "arm64";
  const named = env.VIBE_WHISPER_MODEL;
  let repo: string;
  let approxMb = 0;
  if (named?.includes("/")) repo = named;
  else if (mlx && !named) [repo, approxMb] = ["mlx-community/whisper-large-v3-turbo", 1600];
  else if (named) repo = `Systran/faster-whisper-${named}`;
  else [repo, approxMb] = ["Systran/faster-whisper-small", 480];
  const hub = env.HF_HUB_CACHE
    ?? path.join(env.HF_HOME ?? path.join(env.XDG_CACHE_HOME ?? path.join(home, ".cache"), "huggingface"), "hub");
  const dir = path.join(hub, `models--${repo.replace(/\//g, "--")}`);
  const blobs = path.join(dir, "blobs");
  const partial = existsSync(blobs) && readdirSync(blobs).some((f) => f.endsWith(".incomplete"));
  const snaps = path.join(dir, "snapshots");
  const complete = !partial && existsSync(snaps) && readdirSync(snaps).some((d) => {
    try {
      const folder = path.join(snaps, d);
      return existsSync(path.join(folder, "config.json")) && readdirSync(folder).some((file) =>
        /\.(bin|safetensors|npz)$/.test(file) && statSync(path.join(folder, file)).size > 0);
    } catch {
      return false;
    }
  });
  return { repo, dir, approxMb, complete };
}

/** Bytes downloaded so far into a model cache folder. */
export function downloadedBytes(dir: string): number {
  const blobs = path.join(dir, "blobs");
  if (!existsSync(blobs)) return 0;
  let total = 0;
  for (const f of readdirSync(blobs)) {
    try {
      total += statSync(path.join(blobs, f)).size;
    } catch {
      /* a file finished and moved between list and stat */
    }
  }
  return total;
}

/** Report download progress every intervalMs while the size grows. Returns the stop function. */
export function watchDownload(model: SpeechModelCache, onProgress: (label: string, fraction: number | null) => void, intervalMs = 2000): () => void {
  let last = -1;
  const tick = () => {
    const bytes = downloadedBytes(model.dir);
    if (bytes === last || bytes === 0) return;
    last = bytes;
    const mb = Math.round(bytes / 1e6);
    onProgress(
      model.approxMb
        ? `Downloading the speech model: ${mb} of about ${model.approxMb} MB`
        : `Downloading the speech model: ${mb} MB so far`,
      model.approxMb ? Math.min(1, mb / model.approxMb) : null,
    );
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function sizeText(mb: number): string {
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`;
}

/**
 * Dry run on the bundled sample: a real first cut, saved as the "Setup check" project with a version, so the
 * library, the Studio and every AI app see it. Proves FFmpeg, Python and speech. Running setup again adds a new
 * version to the same project instead of a second project.
 */
export async function sampleCheck(paths: Paths, onLine?: (line: string, p?: { pct: number; label: string }) => void, signal?: AbortSignal,
  opts: { store?: ProjectStore } = {}): Promise<SampleCheck> {
  const src = path.join(paths.repoRoot, "assets", "field-notes.mp4");
  if (!existsSync(src)) return { ok: false, message: `The sample video is missing (${src}). Reinstall Vibe Edit.` };
  const dir = path.join(paths.home, "samples", "setup-check");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "field-notes.mp4");
  await fs.copyFile(src, file, fs.constants.COPYFILE_EXCL).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
  const ctx: W.Ctx = { paths, store: opts.store ?? new ProjectStore(paths), library: new Library(paths) };
  let pct = 0;
  let transcriber: string | undefined;
  let stopWatch = () => undefined as void;
  const model = speechModelCache();
  if (model && !model.complete) {
    const size = model.approxMb ? ` (about ${sizeText(model.approxMb)})` : "";
    onLine?.(`Speech model: the first cut downloads it once${size}. On a slow connection this can take 10 minutes or more.`);
    stopWatch = watchDownload(model, (label) => onLine?.(label, { pct, label }));
  }
  const job: JobContext = {
    signal: signal ?? new AbortController().signal,
    job: { id: "setup-sample", status: "running", logs: [] } as unknown as JobContext["job"],
    log: (line) => {
      const m = /^Transcriber: ([\w-]+)/.exec(line);
      if (m) transcriber = m[1];
      onLine?.(line);
    },
    progress: (p, label) => {
      pct = p;
      onLine?.(label ?? "", { pct: p, label: label ?? "" });
    },
  };
  try {
    // Reuse the Setup check project only while nothing in it is waiting: an unrendered edit or a locked
    // cut belongs to the user, so a rerun makes a fresh Setup check project instead of overwriting it.
    const existing = (await ctx.store.list()).find((p) => p.name === SAMPLE_PROJECT_NAME
      && path.resolve(p.sourceVideoPath) === file && !p.cutsPending && !p.cutLocked);
    const created = existing ?? (await ctx.store.create({
      name: SAMPLE_PROJECT_NAME, sourceVideoPath: file, config: { cutLevel: "balanced", micProfile: "off", colorGrade: "off" },
    }));
    await W.firstCut(ctx, created.id, job);
    const p = await ctx.store.get(created.id);
    const version = p?.versions.find((v) => v.id === p.activeVersionId);
    if (!p || !version) throw new Error("the first cut finished without a version");
    const cuts = p.cutRanges.filter((r) => !r.kept).length;
    const speech = Boolean(transcriber && transcriber !== "acoustic");
    return {
      ok: true, projectId: p.id, versionId: version.id, outputPath: version.videoPath, transcriber,
      inputSec: p.sourceDurationSec, outputSec: version.durationSec, cuts,
      message: `Sample project "${SAMPLE_PROJECT_NAME}" (${p.id}) has a first cut: ${version.id}, ${version.durationSec.toFixed(1)} s, ${cuts} cut${cuts === 1 ? "" : "s"}, transcriber ${transcriber ?? "unknown"}.${speech ? "" : " No speech model ran, so this cut used sound only."} Open it in the Studio or with vibe_get_project.`,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, message: `The sample cut failed: ${((err as Error).message.split("\n").pop() ?? "").slice(0, 300)}. Run vibe-edit doctor for the fix.` };
  } finally {
    stopWatch();
  }
}

export interface FullSetupResult {
  /** True only when the engine is ready and every client, skill folder and the sample worked. */
  ok: boolean;
  /** The doctor's verdict on the editing engine alone. */
  engineReady: boolean;
  installs: InstallResult | null;
  adopted: string[];
  launcher: LauncherResult | null;
  connect: ConnectManyResult | null;
  skills: SkillsInstallResult | null;
  sample: SampleCheck | null;
  summary: SetupSummary;
  message: string;
}

export interface SetupReporter {
  progress(pct: number, label: string): void;
  log(line: string): void;
}

/**
 * The whole setup, confirmed: free core installs, then every AI app found here, then skills, then a first cut on
 * the sample, then the doctor. Each part reports through one progress number from 0 to 100. A cancel stops before
 * the next part, file or skill and throws SetupCancelled naming the changes that finished.
 */
export async function runFullSetup(paths: Paths, opts: FullSetupOptions, rep: SetupReporter, signal?: AbortSignal): Promise<FullSetupResult> {
  const out: FullSetupResult = {
    ok: true, engineReady: false, installs: null, adopted: [], launcher: null, connect: null, skills: null, sample: null, summary: { ready: false }, message: "",
  };
  const completed: string[] = [];
  const stop = () => checkCancelled(signal, completed);
  const failures: string[] = [];
  const span = (from: number, to: number) => (line: string, p?: { pct: number; label: string }) => {
    if (p) rep.progress(Math.round(from + ((to - from) * p.pct) / 100), p.label);
    else rep.log(line);
  };
  if (opts.installs !== false) {
    rep.progress(1, "Checking tools");
    out.installs = await runEngine<InstallResult>(enginePaths(paths).paths, "setup_tools",
      installArgs("recommended", opts.method ?? "auto", true, opts.rebuild), span(1, 70), {}, signal);
    out.adopted = adoptInstalled(paths, "setup");
    for (const n of out.adopted) rep.log(n);
    completed.push("the free core installs");
    if (!out.installs.ok) {
      out.ok = false;
      if (out.installs.needsUser && out.installs.userCommand) for (const l of out.installs.userCommand.split("\n")) rep.log(`RUN YOURSELF ${l}`);
    }
  }
  const part = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof SetupCancelled) throw new SetupCancelled([...completed, ...err.completed]);
      throw err;
    }
  };
  if (opts.clients !== false) {
    rep.progress(72, "Connecting AI apps");
    stop();
    const conn = await part(() => connectClients("detected", paths, { skills: false, env: opts.env, signal }));
    if ("results" in conn) {
      out.connect = conn;
      out.launcher = conn.launcher ?? null;
      completed.push(...launcherChange(conn.launcher));
      for (const r of Object.values(conn.results)) {
        if (!r.ok) failures.push(`${r.name ?? r.client} was not connected: ${r.message}`);
        else if (r.changed) completed.push(`${r.name ?? r.client}: ${r.configPath}`);
      }
    }
  }
  if (opts.skills !== false) {
    rep.progress(80, "Installing skills");
    stop();
    out.skills = await part(() => installClientSkills(paths, { target: "detected", set: opts.skillSet ?? "core", env: opts.env, signal }));
    if (!out.skills.ok) failures.push(`Skills: ${out.skills.message}`);
    else completed.push(`skills in ${out.skills.paths.join(", ")}`);
  }
  if (opts.sample !== false && out.ok) {
    rep.progress(84, "First cut on the sample");
    stop();
    out.sample = await sampleCheck(paths, span(84, 97), signal);
    stop();
    if (!out.sample.ok) out.ok = false;
  }
  stop();
  rep.progress(98, "Checking the result");
  const report = await setupReport(paths);
  out.summary = report.summary;
  const soundOnly = out.sample?.ok && out.sample.transcriber === "acoustic" && speechModelCache() !== null;
  out.engineReady = Boolean(report.summary.ready && !soundOnly);
  if (!out.engineReady || failures.length) out.ok = false;
  const fixLater = failures.length ? ` ${failures.join(" ")}` : "";
  const next = report.summary.nextFix;
  const fix = out.installs?.userCommand?.split("\n")[0] ?? next?.command ?? next?.url
    ?? (soundOnly ? "vibe-edit sample" : failures.length ? "vibe-edit setup-mcp" : out.sample && !out.sample.ok ? "vibe-edit sample" : "vibe-edit doctor");
  const issue = !report.summary.ready ? `Not ready yet: ${next?.message ?? "Check the required tools."}`
    : soundOnly ? "The sample used sound only. Check your connection and retry the speech model download."
    : failures.length ? "The editing engine is ready, but setup did not finish for every AI app."
    : out.sample && !out.sample.ok ? "The sample cut did not finish." : "Core setup did not finish.";
  out.message = out.ok ? "Vibe Edit is ready. Open your AI app and ask it to edit a video."
    : `${issue}${fixLater}\nFix: ${fix}`;
  rep.progress(100, out.ok ? "Ready" : "Finished with a fix to do");
  return out;
}

/** The one-command setup as a background job, for the app and MCP. */
export async function fullSetupJob(paths: Paths, opts: FullSetupOptions, job: JobContext): Promise<void> {
  let res: FullSetupResult;
  try {
    res = await runFullSetup(paths, opts, { progress: (p, l) => job.progress(p, l), log: (l) => job.log(l) }, job.signal);
  } catch (err) {
    if (err instanceof SetupCancelled) {
      // The job log is closed once the job is cancelled, so the report goes straight into the job.
      job.job.result = { ok: false, cancelled: true, completed: err.completed, message: err.message };
      job.job.logs.push(err.message);
    }
    throw err;
  }
  job.job.result = res;
  job.log(res.message);
  if (res.installs && !res.installs.ok) throw new Error(res.installs.message);
}

/** Where the pinned toolchain lives and what it holds, for the doctor. */
export function toolchainInfo(): { file: string; ffmpeg?: string; ffprobe?: string } {
  const tc = readToolchain();
  return { file: toolchainPath(), ...(tc?.ffmpeg ? { ffmpeg: tc.ffmpeg } : {}), ...(tc?.ffprobe ? { ffprobe: tc.ffprobe } : {}) };
}

// ------------------------------------------------------------------------------------- starters

export async function scaffoldStarter(paths: Paths, template: StarterTemplate, outDir?: string): Promise<Record<string, unknown>> {
  return (await W.scaffoldTool(paths, template, outDir)) as Record<string, unknown>;
}

interface PlateResult {
  ok: boolean;
  template: string;
  outputPath: string;
  durationSec: number;
  alpha: boolean;
  [key: string]: unknown;
}

/** Render a starter's 3 second plate; with a project id, copy it into that project's exports. */
export async function renderStarter(ctx: W.Ctx, dir: string, projectId: string | undefined, job: JobContext): Promise<void> {
  const res = await runEngine<PlateResult>(ctx.paths, "setup_tools", ["render-starter", path.resolve(dir)],
    W.engineLogger(job, 0, projectId ? 90 : 100), {}, job.signal);
  let importedPath: string | undefined;
  if (projectId) {
    const name = `starter-${res.template}-${path.basename(res.outputPath)}`;
    importedPath = await W.exportPath(ctx, projectId, name);
    await fs.copyFile(res.outputPath, importedPath);
    job.log(`IMPORTED ${importedPath}`);
  }
  job.job.result = { ...res, ...(importedPath ? { importedPath, projectId } : {}) };
  job.log(`OUTPUT ${res.outputPath}`);
  job.progress(100, "Plate ready");
}
