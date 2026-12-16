import { promises as fs } from "node:fs";
import path from "node:path";
import type { ToolCategory } from "@vibe-edit/shared";
import { runEngine } from "./engine.js";
import type { JobContext } from "./jobs.js";
import type { Paths } from "./paths.js";
import { managedPython } from "./python-env.js";
import { listClients, setupPrompt, type ClientStatus } from "./setup-clients.js";
import * as W from "./workflows.js";

/** Setup workflows: the doctor report, tool installs, starters and their test plates. */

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

export interface SetupReport {
  platform: Record<string, unknown>;
  tools: SetupToolRow[];
  groups: ToolCategory[];
  categories: ToolCategory[];
  encoders: unknown[];
  folders: Record<string, unknown>;
  recommended: { ids: string[]; missing: string[] };
  summary: Record<string, unknown>;
  aiPrompts: Record<string, string>;
  computeTips: typeof COMPUTE_TIPS;
  clients: ClientStatus[];
  setupPrompt: string;
  python: string;
  error?: string;
}

type EngineReport = Omit<SetupReport, "categories" | "computeTips" | "clients" | "setupPrompt" | "python" | "groups"> & {
  groups: ToolCategory[];
};

export async function setupReport(paths: Paths): Promise<SetupReport> {
  const clients = await listClients(paths);
  const extra = { computeTips: COMPUTE_TIPS, clients, setupPrompt: setupPrompt(paths), python: paths.python };
  try {
    const r = await runEngine<EngineReport>(paths, "setup_tools", ["check"]);
    return { ...r, categories: r.groups, ...extra };
  } catch (err) {
    // Python itself is missing or broken: the engine cannot report, so say exactly that.
    const msg = (err as Error).message;
    return {
      platform: { os: process.platform, arch: process.arch },
      tools: [], groups: [], categories: [], encoders: [], folders: {},
      recommended: { ids: ["python3"], missing: ["python3"] },
      summary: { ready: false, requiredMissing: ["python3"], ok: 0, missing: 1, needsAttention: 1 },
      aiPrompts: {},
      ...extra,
      error: `Could not run the engine with ${paths.python}: ${msg}. Install Python 3.10 or newer from https://www.python.org/downloads/ and run the doctor again.`,
    };
  }
}

export async function checkTool(paths: Paths, toolId: string): Promise<SetupToolRow> {
  return runEngine<SetupToolRow>(paths, "setup_tools", ["check", "--tool", toolId]);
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

/** Dry run: the exact commands that would run on this computer. Nothing is installed. */
export async function installPlan(paths: Paths, toolId: string, method = "auto"): Promise<InstallResult> {
  return runEngine<InstallResult>(paths, "setup_tools", ["install", toolId, "--method", method]);
}

/** Confirmed install as a job: streams installer output, verifies afterwards. */
export async function installTool(paths: Paths, toolId: string, method: string, job: JobContext): Promise<void> {
  job.progress(2, `Preparing ${toolId}`);
  const res = await runEngine<InstallResult>(paths, "setup_tools", ["install", toolId, "--confirm", "--method", method],
    W.engineLogger(job, 0, 100), {}, job.signal);
  job.job.result = res;
  if (res.needsUser && res.userCommand) {
    for (const line of res.userCommand.split("\n")) job.log(`RUN YOURSELF ${line}`);
    throw new Error(`${res.message} Run this in a terminal, then press Verify:\n${res.userCommand}`);
  }
  if (!res.ok) throw new Error(res.message);
  // A freshly made managed environment becomes the engine's interpreter (unless one is pinned).
  if (!process.env.VIBE_EDIT_PYTHON && (toolId === "python-env" || toolId === "recommended")) {
    const py = managedPython();
    if (py && py !== paths.python) {
      paths.python = py;
      // The engine verified itself from the old interpreter; the switch above makes a restart unnecessary.
      res.message = "Installed. Vibe Edit now runs the engine in this environment.";
      job.job.result = res;
      job.log(`Engine now uses ${py}`);
    }
  }
  job.log(res.message);
  job.progress(100, "Installed and verified");
}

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
