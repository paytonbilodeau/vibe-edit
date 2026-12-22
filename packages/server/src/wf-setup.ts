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
  setupClients, setupTarget, launcherStatus, launcherChange, listClients, setupPrompt,
  type ClientEnv, type ClientStatus, type ConnectManyResult, type LauncherStatus, type SkillsInstallResult,
} from "./setup-clients.js";
import { checkCancelled, SetupCancelled, type SkillSet } from "./skills-install.js";
import { ProjectStore, sha256File } from "./store.js";
import { isSetupSample, renderSetupSample, verifiesSpeech } from "./setup-sample.js";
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
  /** Prerequisites for cuts without words. A doctor check does not run a sample. */
  basicReady?: boolean;
  basicVerified?: boolean;
  speechVerified?: boolean;
  /** A selected backend was detected. Its weights may still be missing or unreadable. */
  speechInstalled?: boolean;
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
  /** Preview stale entries before making a scoped repair. */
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

/** FFmpeg without caption filters can still make sound-based cuts. */
function basicPrerequisites(r: EngineReport): boolean {
  if (r.summary.ready || r.summary.state === "sound_only") return true;
  return Boolean(r.summary.requiredMissing?.length === 1 && r.summary.requiredMissing[0] === "ffmpeg"
    && r.tools.some((t) => t.id === "ffmpeg" && t.status === "outdated"));
}

export async function setupReport(paths: Paths, client = "all", env?: Partial<ClientEnv>): Promise<SetupReport> {
  const [clients, launcher] = await Promise.all([listClients(paths, env, client), launcherStatus(paths, env?.platform)]);
  const stale = clients.filter((c) => c.stale);
  const extra = {
    computeTips: COMPUTE_TIPS, clients, launcher, setupPrompt: setupPrompt(paths), python: paths.python,
    repair: stale.length ? `vibe-edit setup-mcp --repair${stale.length === 1 ? ` --client ${stale[0].id}` : ""} --dry-run` : null,
  };
  const run = async (p: Paths) => {
    const r = await runEngine<EngineReport>(p, "setup_tools", ["check"]);
    // The check may have saved the verified FFmpeg; use it in this process too.
    if (r.pinned?.ok) pinMediaTools(process.env);
    const summary = { ...r.summary, basicReady: basicPrerequisites(r), speechInstalled: Boolean(r.summary.speechReady),
      basicVerified: false, speechVerified: false };
    return { ...r, summary, categories: r.groups, ...extra, python: p.python,
      aiPrompts: { ...r.aiPrompts, full_stack: extra.setupPrompt } };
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
        return { ...report, warning, summary: { ...report.summary, ready: false, basicReady: false, state: "not_ready" as const,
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
        ready: false, basicReady: false, basicVerified: false, speechInstalled: false, speechVerified: false,
        state: "not_ready", requiredMissing: ["python-env"], ok: 0, missing: 1, needsAttention: ["python-env"],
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
  /** Omitted means CLI only. Multiple clients require "detected" or "all". */
  client?: string;
  /** A sound-based cut needs no speech, vision or private Python packages. */
  basic?: boolean;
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
  mode: "basic" | "full";
  client: string;
  installs: InstallResult;
  clients: Array<{ id: string; name: string; configPath: string; current: boolean; ok: boolean; message: string; legacyUpdated?: string[] }>;
  skills: { set: SkillSet; names: string[]; dirs: string[]; results: SkillsInstallResult["results"] };
  sample: boolean;
  speechModel: SpeechModelCache | null;
  launcher: string;
  launcherChange: boolean;
}

/** Basic cuts can use a working FFmpeg without the optional caption filters. */
async function setupInstall(paths: Paths, opts: FullSetupOptions, confirm: boolean,
  onLine?: Parameters<typeof runEngine>[3], signal?: AbortSignal): Promise<InstallResult> {
  const toolId = opts.basic ? "ffmpeg" : "recommended";
  const skip = (message: string) => ({ toolId, ok: true, dryRun: !confirm, skipped: true, message });
  if (opts.installs === false) return skip("Skipped.");
  const method = opts.method ?? "auto";
  if (opts.basic && !opts.rebuild && method === "auto") {
    const [ffmpeg, ffprobe] = await Promise.all(["ffmpeg", "ffprobe"].map((id) => checkTool(paths, id)));
    if (["ok", "outdated"].includes(ffmpeg.status) && ffprobe.status === "ok") {
      return skip("FFmpeg and FFprobe are available for basic edits.");
    }
  }
  return runEngine<InstallResult>(enginePaths(paths).paths, "setup_tools",
    installArgs(toolId, method, confirm, opts.rebuild), onLine, {}, signal);
}

/** Preview the same scoped config and skill operations as the confirmed run. */
export async function fullSetupPlan(paths: Paths, opts: FullSetupOptions = {}): Promise<FullSetupPlan> {
  const client = setupTarget(opts.client, opts.clients);
  const [installs, { connect, skills }, launcher] = await Promise.all([
    setupInstall(paths, opts, false),
    setupClients(client, paths, { ...opts, dryRun: true }),
    launcherStatus(paths, opts.env?.platform),
  ]);
  return {
    mode: opts.basic ? "basic" : "full", client, installs,
    clients: Object.values(connect?.results ?? {}).map((r) => ({
      id: r.client, name: r.name ?? r.client, configPath: r.configPath ?? "",
      current: r.ok && !r.changed && !connect?.launcher?.changed, ok: r.ok, message: r.message, legacyUpdated: r.legacyUpdated,
    })),
    skills: { set: opts.skillSet ?? "core", names: skills?.results[0]?.skills ?? [], dirs: skills?.paths ?? [], results: skills?.results ?? [] },
    sample: opts.sample !== false,
    speechModel: !opts.basic && opts.sample !== false ? speechModelCache() : null,
    launcher: launcher.path,
    launcherChange: Boolean(connect?.launcher?.changed),
  };
}

export interface SampleCheck {
  ok: boolean;
  /** The project and rendered file can be read back without MCP. */
  basicVerified?: boolean;
  speechVerified?: boolean;
  speechFix?: string;
  words?: number;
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

function cacheEntries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    // A missing, protected or concurrently moved cache cannot prove the weights are present.
    return [];
  }
}

/**
 * The speech model the first cut will download, or null when no download is expected (sound-only runs).
 * Mirrors the engine: MLX Whisper large-v3-turbo on Apple Silicon, faster-whisper small elsewhere, and the
 * Hugging Face cache rules (HF_HUB_CACHE, HF_HOME, XDG_CACHE_HOME, then ~/.cache/huggingface).
 */
export function speechModelCache(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  arch: string = process.arch, home: string = os.homedir()): SpeechModelCache | null {
  if (["command", "whisper-cli", "none", "acoustic", "off"].includes((env.VIBE_EDIT_TRANSCRIBER ?? "auto").toLowerCase())) return null;
  const backend = (env.VIBE_EDIT_TRANSCRIBER ?? "auto").toLowerCase();
  const mlx = backend === "mlx-whisper" || (backend === "auto" && platform === "darwin" && arch === "arm64");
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
  const partial = cacheEntries(blobs).some((f) => f.endsWith(".incomplete"));
  const snaps = path.join(dir, "snapshots");
  const complete = !partial && cacheEntries(snaps).some((d) => {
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
  let total = 0;
  for (const f of cacheEntries(blobs)) {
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

/** Save a real cut. Only a fresh, nonempty transcript proves speech works. */
export async function sampleCheck(paths: Paths, onLine?: (line: string, p?: { pct: number; label: string }) => void, signal?: AbortSignal,
  opts: { store?: ProjectStore; basic?: boolean } = {}): Promise<SampleCheck> {
  const basic = opts.basic ?? ["none", "off", "acoustic"].includes((process.env.VIBE_EDIT_TRANSCRIBER ?? "").toLowerCase());
  const filename = basic ? "field-notes.mp4" : "setup-speech.mp4";
  const src = path.join(paths.repoRoot, "assets", filename);
  if (!existsSync(src)) return { ok: false, message: `The sample video is missing (${src}). Reinstall Vibe Edit.` };
  const dir = path.join(paths.home, "samples", "setup-check");
  let pct = 0;
  let stopWatch = () => undefined as void;
  try {
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, filename);
    await fs.copyFile(src, file, fs.constants.COPYFILE_EXCL).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    if (!(await fs.lstat(file)).isFile() || await sha256File(file) !== await sha256File(src)) {
      throw new Error(`The local sample at ${file} differs from the bundled clip. Move it aside before retrying`);
    }
    const ctx: W.Ctx = { paths, store: opts.store ?? new ProjectStore(paths), library: new Library(paths) };
    const existing = (await ctx.store.list()).find((p) => p.name === SAMPLE_PROJECT_NAME && isSetupSample(p, file));
    const p = existing ?? await ctx.store.create({
      name: SAMPLE_PROJECT_NAME, sourceVideoPath: file, config: { cutLevel: "balanced", micProfile: "off", colorGrade: "off" },
    });
    const model = basic ? null : speechModelCache();
    if (model && !model.complete) {
      const size = model.approxMb ? ` (about ${sizeText(model.approxMb)})` : "";
      onLine?.(`Speech model: the first transcript may download weights${size}. Interrupted downloads can resume on retry.`);
      stopWatch = watchDownload(model, (label) => onLine?.(label, { pct, label }));
    }
    const { result, version } = await renderSetupSample(ctx, p, basic, (line, progress) => {
      if (progress) pct = progress.pct;
      onLine?.(line, progress);
    }, signal);
    const cuts = result.cutRanges.filter((r) => !r.kept).length;
    const words = result.words.length;
    const transcriber = result.transcriber;
    const speechVerified = !basic && verifiesSpeech(result);
    const speechFix = !speechVerified && result.transcriberReason?.includes("metadata_errors")
      ? "vibe-edit setup faster-whisper --rebuild --confirm" : undefined;
    const detail = speechVerified ? `Verified speech from ${words} words.` : basic ? "Speech skipped."
      : speechFix ? "The installed PyAV version is incompatible with faster-whisper."
      : transcriber === "acoustic" ? "Speech recognition fell back to sound only."
      : "The fresh transcript did not match the spoken sample.";
    return {
      ok: basic || speechVerified, basicVerified: true, projectId: p.id, versionId: version.id,
      outputPath: version.videoPath, transcriber, words, speechVerified, speechFix,
      inputSec: p.sourceDurationSec, outputSec: version.durationSec, cuts,
      message: `Sample project "${SAMPLE_PROJECT_NAME}" (${p.id}) has a first cut: ${version.id}, ${version.durationSec.toFixed(1)} s, ${cuts} cut${cuts === 1 ? "" : "s"}, transcriber ${transcriber}. ${detail}`,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, message: `The sample cut failed: ${((err as Error).message.split("\n").pop() ?? "").slice(0, 300)}. Run vibe-edit doctor for the fix.` };
  } finally {
    stopWatch();
  }
}

export interface FullSetupResult {
  mode: "basic" | "full";
  client: string;
  basicReady: boolean;
  basicVerified: boolean;
  speechVerified: boolean;
  /** True only for the requested mode and requested steps. */
  ok: boolean;
  /** Full prerequisites and, when requested, a successful speech sample. */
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

/** Install only the requested layer, configure explicitly named clients and verify a sample. */
export async function runFullSetup(paths: Paths, opts: FullSetupOptions, rep: SetupReporter, signal?: AbortSignal): Promise<FullSetupResult> {
  const client = setupTarget(opts.client, opts.clients);
  const mode = opts.basic ? "basic" : "full";
  const out: FullSetupResult = {
    mode, client, ok: false, engineReady: false, basicReady: false, basicVerified: false, speechVerified: false,
    installs: null, adopted: [], launcher: null, connect: null, skills: null, sample: null, summary: { ready: false }, message: "",
  };
  const completed: string[] = [];
  const stop = () => checkCancelled(signal, completed);
  const failures: string[] = [];
  const span = (from: number, to: number) => (line: string, p?: { pct: number; label: string }) => {
    if (p) rep.progress(Math.round(from + ((to - from) * p.pct) / 100), p.label);
    else rep.log(line);
  };
  stop();
  if (opts.installs !== false) {
    rep.progress(1, "Checking tools");
    stop();
    try {
      out.installs = await setupInstall(paths, opts, true, span(1, 70), signal);
    } catch (err) {
      stop();
      out.installs = { ok: false, toolId: opts.basic ? "ffmpeg" : "recommended", dryRun: false, message: (err as Error).message };
    }
    out.adopted = adoptInstalled(paths, opts.basic ? "ffmpeg" : "setup");
    for (const n of out.adopted) rep.log(n);
    if (out.installs.ok && !out.installs.skipped) completed.push("the free core installs");
    if (!out.installs.ok) {
      failures.push(out.installs.message);
      if (out.installs.needsUser && out.installs.userCommand) for (const l of out.installs.userCommand.split("\n")) rep.log(`RUN YOURSELF ${l}`);
    }
  }
  if (client !== "cli") {
    rep.progress(72, "Configuring requested AI clients and skills");
    stop();
    try {
      const { connect, skills } = await setupClients(client, paths, { ...opts, signal });
      out.connect = connect;
      out.skills = skills;
      out.launcher = connect?.launcher ?? null;
      completed.push(...launcherChange(out.launcher));
      for (const r of Object.values(connect?.results ?? {})) {
        if (!r.ok) failures.push(`${r.name ?? r.client}: ${r.message}`);
        if (r.changed) completed.push(`${r.name ?? r.client}: ${r.configPath}`);
        if (r.skills?.changed) completed.push(`skills in ${r.skills.dir}`);
      }
    } catch (err) {
      if (err instanceof SetupCancelled) throw new SetupCancelled([...completed, ...err.completed]);
      failures.push(`Could not configure ${client}: ${(err as Error).message}`);
    }
  }
  stop();
  rep.progress(80, "Checking the editing tools");
  stop();
  const report = await setupReport(paths, client, opts.env);
  out.basicReady = Boolean(report.summary.basicReady);
  if (opts.sample !== false && out.basicReady) {
    rep.progress(84, "First cut on the sample");
    stop();
    out.sample = await sampleCheck(paths, span(84, 99), signal, { basic: opts.basic || !report.summary.speechReady });
    if (!out.sample.basicVerified) failures.push(out.sample.message);
    else completed.push(`sample ${out.sample.projectId} ${out.sample.versionId}`);
  }
  stop();
  out.basicVerified = Boolean(out.sample?.basicVerified);
  out.speechVerified = Boolean(out.sample?.speechVerified);
  const checked = opts.sample !== false;
  out.engineReady = report.summary.ready && (!checked || out.speechVerified);
  out.summary = { ...report.summary, basicVerified: out.basicVerified, speechVerified: out.speechVerified };
  const next = report.summary.nextFix;
  const retry = ["vibe-edit setup --confirm", opts.basic && "--basic", client !== "cli" && `--client ${client}`,
    opts.method && opts.method !== "auto" && `--method ${opts.method}`,
    opts.skills === false && "--no-skills", opts.skillSet === "all" && "--all-skills",
    !checked && "--skip-sample", opts.installs === false && "--skip-installs"].filter(Boolean).join(" ");
  if (!out.basicReady || (!opts.basic && !report.summary.ready)) {
    failures.push(next?.message ?? "The required tools are unavailable.");
  } else if (checked && !out.basicVerified) {
    Object.assign(out.summary, { ready: false, state: "not_ready",
      nextFix: { id: "sample", message: out.sample?.message ?? "Sample unavailable.", command: retry } });
  } else if (!opts.basic && checked && !out.speechVerified) {
    const message = out.sample?.speechFix ? "Repair the incompatible faster-whisper dependencies, then repeat speech setup."
      : out.sample?.transcriber === "acoustic" ? "Speech fell back to sound only. Check the model cache and network access, then retry to resume."
      : "The transcript did not match the sample. Check the speech backend and retry.";
    failures.push(message);
    Object.assign(out.summary, { ready: false, speechReady: false, state: "sound_only",
      nextFix: { id: "speech", message, command: out.sample?.speechFix ?? retry } });
  }
  out.ok = failures.length === 0 && (opts.basic ? out.basicReady && (!checked || out.basicVerified) : out.engineReady);
  const status = out.speechVerified ? "Sample cut and speech verified."
    : out.basicVerified ? "Basic sample cut verified. Speech was not verified."
    : !checked ? "Sample skipped in this step." : "Sample cut not verified.";
  const reload = Object.values(out.connect?.results ?? {}).filter((r) => r.ok && r.changed)
    .map((r) => r.restart).filter(Boolean).join(" ");
  const clientOnly = Object.values(out.connect?.results ?? {}).some(r => !r.ok) &&
    (opts.basic ? out.basicReady && (!checked || out.basicVerified) : out.engineReady);
  const fix = clientOnly ? "Keep your client settings. Use the launcher directly: vibe-edit tool vibe_status '{}' --json"
    : out.installs?.userCommand ?? out.sample?.speechFix
    ?? (!out.basicReady || (!opts.basic && !report.summary.ready && opts.installs === false) ? next?.command ?? next?.url : undefined)
    ?? retry;
  out.message = [status, ...failures, reload, out.basicVerified && !out.speechVerified && opts.basic
    ? "For words and captions, run vibe-edit setup --confirm." : "",
    out.basicVerified ? "The CLI works without an MCP restart." : ""].filter(Boolean).join(" ");
  if (!out.ok) out.message += `\nFix: ${fix}`;
  rep.progress(100, out.ok ? "Requested setup complete" : "Finished with a fix to do");
  return out;
}

/** Run the same setup as a background job for the API and MCP. */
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
  if (!res.ok) throw new Error(res.message);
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
