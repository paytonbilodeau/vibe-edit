import type { JobStatus } from "@vibe-edit/shared";
import { z } from "zod";
import type { ToolAnnotations, ToolDef } from "./tools.js";

/** Setup lane MCP tools: doctor, installs, starters, AI client connections and skills. */

const enc = encodeURIComponent;
const read = (title: string): ToolAnnotations => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const write = (title: string, idempotent = false, openWorld = false): ToolAnnotations => ({
  title, readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: openWorld,
});
const compact = (obj: Record<string, unknown>) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
const SETUP_JOB_HINT = "Started in the background. Check it with vibe_setup_check { jobId }; do not wait in a loop.";
const setupJob = (job: JobStatus) => ({ job: { id: job.id, kind: job.kind, status: job.status }, next: SETUP_JOB_HINT });

/** Same ids the server accepts (setup-clients.ts). */
export const CLIENT_TARGETS = [
  "claude", "claude-desktop", "codex", "antigravity", "gemini", "cursor", "opencode", "grok", "vscode", "windsurf", "zed",
] as const;
const SKILL_TARGETS = ["claude", "agents", "codex", "cursor", "opencode", "antigravity", "gemini", "grok", "vscode", "windsurf"] as const;
const TEMPLATES = ["html", "threejs", "blender", "hyperframes", "remotion"] as const;

interface Row {
  id: string;
  name: string;
  group: string;
  status: string;
  version: string | null;
  unlocks: string;
  action: string;
  detail: string;
  install?: { commandLines?: string[]; downloadUrl?: string } | null;
}

interface Report {
  tools: Row[];
  groups: Array<{ id: string; title: string; tools: string[] }>;
  encoders: Array<{ id: string; name: string; usable: boolean; compiled: string[] }>;
  clients: Array<{ id: string; name: string; detected: boolean; configured: boolean; current: boolean; stale?: boolean; problem?: string; configPath: string }>;
  summary: { ready?: boolean; nextFix?: { message: string; command?: string } | null } & Record<string, unknown>;
  recommended: unknown;
  platform: unknown;
  repair?: string | null;
  warning?: string;
  error?: string;
}

/** A short report an agent can read in one pass: status, version, what it unlocks and the fix. */
function brief(r: Report) {
  return {
    platform: r.platform,
    summary: r.summary,
    recommended: r.recommended,
    ...(r.error ? { error: r.error } : {}),
    groups: r.groups.map((g) => ({
      title: g.title,
      tools: g.tools.map((id) => {
        const t = r.tools.find((x) => x.id === id);
        if (!t) return { id };
        const fix = t.status === "ok" || t.status === "not_applicable" ? undefined
          : t.install?.commandLines?.[0] ?? (t.install?.downloadUrl ? `download ${t.install.downloadUrl}` : undefined);
        return compact({ id: t.id, name: t.name, status: t.status, version: t.version ?? undefined, unlocks: t.unlocks,
          detail: t.status === "ok" ? undefined : t.detail || undefined, fix });
      }),
    })),
    encoders: r.encoders.map((e) => ({ id: e.id, name: e.name, usable: e.usable, compiled: e.compiled })),
    clients: r.clients.filter((c) => c.detected || c.configured).map((c) => compact({
      id: c.id, name: c.name, configured: c.configured, current: c.current, problem: c.stale ? c.problem : undefined,
    })),
    ...(r.repair ? { repair: "Some AI app entries will not start. Fix them with vibe_connect_agent { repair: true }." } : {}),
    ...(r.warning ? { warning: r.warning } : {}),
    next: r.summary.ready
      ? "Ready. Connect more AI apps with vibe_connect_agent."
      : `${r.summary.nextFix?.message ?? "Not ready."} Set up everything with vibe_setup_install { toolId: "setup" } (dry run first, then confirm: true after the user agrees), or fix one row with vibe_setup_install { toolId }.`,
  };
}

export const SETUP_TOOLS: ToolDef[] = [
  {
    name: "vibe_setup_check",
    description:
      "Check the local editing stack: FFmpeg, Python and the managed environment, Node, hardware encoders, speech (MLX Whisper, faster-whisper, WhisperX, Silero VAD, DeepFilterNet, Demucs), motion and 3D (HyperFrames, Remotion, Three.js, Playwright, Chrome, Blender), framing and sources (OpenCV, MediaPipe, Pillow, ImageMagick, yt-dlp, DaVinci Resolve) and AI clients. Each row has status, version, what it unlocks and the fix command. Pass toolId to re-check one tool, jobId to read a setup job, detail: true for the full report.",
    inputSchema: {
      toolId: z.string().regex(/^[\w-]+$/).optional(),
      jobId: z.string().optional(),
      detail: z.boolean().optional().describe("Return the full report (install plans, folders, setup prompt)."),
    },
    annotations: read("Check editing stack"),
    handler: async (api, a) => {
      if (a.jobId) {
        const { job } = await api.request<{ job: JobStatus }>("GET", `/api/jobs/${enc(String(a.jobId))}`);
        return { job: { ...job, logs: job.logs.slice(-30) } };
      }
      if (a.toolId) return api.request("GET", `/api/setup/tools/${enc(String(a.toolId))}`);
      const report = await api.request<Report>("GET", "/api/setup/tools");
      return a.detail ? report : brief(report);
    },
  },
  {
    name: "vibe_setup_install",
    description:
      "Install or repair one tool, `recommended` for the free core set (FFmpeg with captions, Node, the managed Python, the speech model, OpenCV for face framing), or `setup` for everything at once (core set, connect every AI app found here, core skills, and a real first cut on the "Setup check" sample project). Without confirm this is a dry run that returns the exact commands for this computer (Homebrew, winget, apt, pip or npm) and changes nothing. Show those to the user; with confirm: true it runs them as one background job and verifies the result. It never installs into the user's own Python virtual environment. rebuild: true recreates the managed Python environment. If the result says needsUser (a sudo or password prompt), give the user the command instead of retrying. Blender, DaVinci Resolve and CUDA return the official download link unless method is package_manager.",
    inputSchema: {
      toolId: z.string().regex(/^[\w-]+$/).describe("Tool id from vibe_setup_check, recommended, or setup"),
      confirm: z.boolean().optional().describe("Run the commands. Only after the user agreed to the dry run."),
      method: z.enum(["auto", "package_manager", "pip", "npm", "node_tools", "download"]).optional(),
      rebuild: z.boolean().optional().describe("Recreate the managed Python environment from scratch"),
      sample: z.boolean().optional().describe("For setup: make the Setup check sample project and run a first cut on it at the end (default true)"),
    },
    annotations: write("Install editing tool", false, true),
    handler: async (api, a) => {
      if (a.toolId === "setup") {
        const res = await api.request<{ job?: JobStatus } & Record<string, unknown>>(
          "POST", "/api/setup/run", compact({ confirm: a.confirm, method: a.method, rebuild: a.rebuild, sample: a.sample }));
        return res.job ? setupJob(res.job) : res;
      }
      const res = await api.request<{ job?: JobStatus } & Record<string, unknown>>(
        "POST", `/api/setup/tools/${enc(String(a.toolId))}/install`, compact({ confirm: a.confirm, method: a.method, rebuild: a.rebuild }));
      return res.job ? setupJob(res.job) : res;
    },
  },
  {
    name: "vibe_scaffold_starter",
    description:
      "Create a runnable starter for HTML motion graphics, Three.js, Blender Python, HyperFrames or Remotion. Each renders a 3 second test plate with one command; render it with vibe_render_starter { dir }.",
    inputSchema: {
      template: z.enum(TEMPLATES),
      outDir: z.string().optional(),
    },
    annotations: write("Scaffold starter"),
    handler: async (api, a) => {
      const res = await api.request<{ outDir: string } & Record<string, unknown>>("POST", "/api/setup/scaffold", compact({ template: a.template, outDir: a.outDir }));
      return { ...res, next: `Render the test plate with vibe_render_starter { dir: "${res.outDir}" }.` };
    },
  },
  {
    name: "vibe_render_starter",
    description:
      "Render a scaffolded starter's 3 second test plate (ProRes 4444 with alpha) and check it with ffprobe. With projectId the plate is copied into that project's exports, ready as overlayPath for vibe_compose_pip. The Remotion starter installs its packages on first render.",
    inputSchema: {
      dir: z.string().min(1).describe("Starter folder from vibe_scaffold_starter"),
      projectId: z.string().optional(),
    },
    annotations: write("Render starter plate", false, true),
    handler: async (api, a) => {
      const { job } = await api.request<{ job: JobStatus }>("POST", "/api/setup/starters/render", compact({ dir: a.dir, projectId: a.projectId }));
      return setupJob(job);
    },
  },
  {
    name: "vibe_connect_agent",
    description:
      "Add the Vibe Edit MCP server to an AI client's config in the location its documentation gives (Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Grok Build, VS Code, Devin Desktop formerly Windsurf, Zed), or to all / detected clients, and install the core skills where the client has a skills folder. Every entry runs the Vibe Edit launcher, so it keeps working after Node updates. repair: true rewrites every existing vibe-edit entry that no longer starts (for example one that names a Node binary an upgrade removed); with a target it repairs only that client. Idempotent; backs up the file before any change and keeps every other server. Use dryRun to preview. The result includes a generic entry for any other MCP client.",
    inputSchema: {
      target: z.enum([...CLIENT_TARGETS, "all", "detected"]).optional().describe("Default detected"),
      dryRun: z.boolean().optional(),
      repair: z.boolean().optional().describe("Fix existing entries instead of adding new ones"),
      skills: z.boolean().optional().describe("Install skills too (default true)"),
      skillSet: z.enum(["core", "all"]).optional().describe("core: the six skills for a full edit (default). all: every skill."),
    },
    annotations: write("Connect AI client", true),
    handler: async (api, a) => {
      if (a.repair) return api.request("POST", "/api/setup/clients/repair", compact({ dryRun: a.dryRun, target: a.target }));
      return api.request("POST", `/api/setup/agents/${enc(String(a.target ?? "detected"))}/connect-mcp`,
        compact({ dryRun: a.dryRun, skills: a.skills, skillSet: a.skillSet }));
    },
  },
  {
    name: "vibe_install_skills",
    description: "Install the Vibe Edit skills. By default the core set (the main vibe-edit skill plus dialogue pass, audio cleanup, captions, feedback and final review) goes into every AI app found here that has a skills folder, plus ~/.agents/skills. skills: all installs every skill. target picks one client or agents (~/.agents/skills). A copy someone edited is saved to the Vibe Edit backups folder before it is replaced. Use dryRun to preview.",
    inputSchema: {
      target: z.enum([...SKILL_TARGETS, "all", "detected"]).optional().describe("Default detected. all keeps its older meaning: every skill into every AI found here."),
      skills: z.enum(["core", "all"]).optional(),
      dryRun: z.boolean().optional(),
    },
    annotations: write("Install skills", true),
    handler: async (api, a) => api.request("POST", `/api/setup/skills/${enc(String(a.target ?? "detected"))}/install`, compact({ skills: a.skills, dryRun: a.dryRun })),
  },
];
