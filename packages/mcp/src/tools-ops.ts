import { openUrl } from "@vibe-edit/server/live";
import { z } from "zod";
import type { ToolDef } from "./tools.js";

const enc = encodeURIComponent;

export const OPS_TOOLS: ToolDef[] = [
  {
    name: "vibe_open_studio",
    description:
      "Open the Vibe Edit Studio in the user's browser, optionally on one project, so they can watch your edits arrive live and review them. " +
      "Starts the local server for the shared library if none is running. Returns the Studio URL; pass launch=false to get the URL without opening a browser.",
    inputSchema: {
      projectId: z.string().min(1).optional().describe("Project to show, from vibe_list_projects"),
      launch: z.boolean().default(true).describe("Open the browser (default true)"),
    },
    annotations: { title: "Open Studio", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (api, a) => {
      const projectId = a.projectId ? String(a.projectId) : undefined;
      if (projectId) await api.request("GET", `/api/projects/${enc(projectId)}`);
      const conn = api.connection ? await api.connection({ live: true }) : null;
      if (!conn?.url) throw new Error("No Studio server is reachable from this client. Run `vibe-edit` to start Studio.");
      const url = `${conn.url}/${projectId ? `?project=${enc(projectId)}` : ""}`;
      const opened = a.launch === false ? false : openUrl(url);
      return {
        url,
        opened,
        home: conn.home,
        next: opened ? "Studio is open. Project changes made through these tools appear there within a second or two." : "Share this URL with the user or open it in a browser.",
      };
    },
  },
  {
    name: "vibe_diagnostics",
    description:
      "Write a problem report zip when something fails or the user wants to report a bug: Vibe Edit version, OS, tool versions (FFmpeg, Python, Whisper backends), " +
      "setup check, and recent job logs and errors. No media, transcripts or project names; the home folder is shown as ~. Saved under <home>/diagnostics/ unless outPath is given.",
    inputSchema: {
      outPath: z.string().min(1).optional().describe("Absolute path ending in .zip (optional)"),
    },
    annotations: { title: "Collect diagnostics", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (api, a) => api.request("POST", "/api/diagnostics", a.outPath ? { outPath: a.outPath } : {}),
  },
];
