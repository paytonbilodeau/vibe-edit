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
  clients: Array<{ id: string; name: string; detected: boolean; configured: boolean; current: boolean; configPath: string }>;
  summary: unknown;
  recommended: unknown;
  platform: unknown;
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
    clients: r.clients.filter((c) => c.detected || c.configured).map((c) => ({ id: c.id, name: c.name, configured: c.configured, current: c.current })),
    next: "Fix a row with vibe_setup_install { toolId } (dry run), then again with confirm: true after the user agrees. Connect AI apps with vibe_connect_agent.",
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
      "Install or repair one tool, or `recommended` for the core set. Without confirm this is a dry run that returns the exact commands for this computer (Homebrew, winget, apt, pip or npm) and changes nothing. Show those to the user; with confirm: true it runs them as a job and verifies the result. If the result says needsUser (a sudo or password prompt), give the user the command instead of retrying. Blender, DaVinci Resolve and CUDA return the official download link unless method is package_manager.",
    inputSchema: {
      toolId: z.string().regex(/^[\w-]+$/).describe("Tool id from vibe_setup_check, or recommended"),
      confirm: z.boolean().optional().describe("Run the commands. Only after the user agreed to the dry run."),
      method: z.enum(["auto", "package_manager", "pip", "npm", "node_tools", "download"]).optional(),
    },
    annotations: write("Install editing tool", false, true),
    handler: async (api, a) => {
      const res = await api.request<{ job?: JobStatus } & Record<string, unknown>>(
        "POST", `/api/setup/tools/${enc(String(a.toolId))}/install`, compact({ confirm: a.confirm, method: a.method }));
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
      "Add the Vibe Edit MCP server to an AI client's config in its documented format (Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Grok Build, VS Code, Windsurf, Zed), or to all / detected clients, and install the bundled skills where the client has a skills folder. Idempotent; backs up the file before any change and keeps every other server. Use dryRun to preview.",
    inputSchema: {
      target: z.enum([...CLIENT_TARGETS, "all", "detected"]),
      dryRun: z.boolean().optional(),
      skills: z.boolean().optional().describe("Install bundled skills too (default true)"),
    },
    annotations: write("Connect AI client", true),
    handler: async (api, a) =>
      api.request("POST", `/api/setup/agents/${enc(String(a.target))}/connect-mcp`, compact({ dryRun: a.dryRun, skills: a.skills })),
  },
  {
    name: "vibe_install_skills",
    description: "Install the bundled Vibe Edit skills into a client's skills folder (Claude, ~/.agents, Codex, Cursor, OpenCode, Antigravity, Gemini, Grok, VS Code, Windsurf) or all of them.",
    inputSchema: { target: z.enum([...SKILL_TARGETS, "all"]) },
    annotations: write("Install skills", true),
    handler: async (api, a) => api.request("POST", `/api/setup/skills/${enc(String(a.target))}/install`, {}),
  },
];
